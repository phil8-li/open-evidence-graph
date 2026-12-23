// EG-15: Local append-only ledger file adapter.
//
// Optional Node-only entry point (`open-evidence-graph/ledger-file`). The core
// package (`open-evidence-graph`) stays pure, synchronous, and browser-safe.
//
// On-disk frame format (`open-evidence-graph/ledger-file@1`):
//   bytes 0..3     ASCII magic "EGLF"
//   bytes 4..7     uint32be format version (1)
//   bytes 8..15    uint64be monotonic sequence number (0 = baseline, 1..N = commits)
//   bytes 16..19   uint32be UTF-8 JSON payload byte length (1..MAX_RECORD_BYTES)
//   bytes 20..23   first 4 bytes of SHA-256(bytes 0..19) (header checksum)
//   bytes 24..24+L UTF-8 JSON record body (carries sequence, previousHash, kind, payload)
//   bytes 24+L..+32 SHA-256(bytes 0..24+L-1) (record checksum and hash for next record)
//
// Write order: validate -> acquire exclusive lock -> re-verify -> write -> fsync -> unlock -> ack.
// Recovery rules:
//   - A torn final commit record (cut at any byte offset 1..frameLen-1) is refused
//     by `openLedgerFile` and `load`/`append` (`torn ledger tail`), and ignored or
//     truncated only by an explicit `recoverLedgerFile` call.
//   - Corruption anywhere else (including baseline record 0, checksum mismatch on
//     a complete record, hash chain break, sequence mismatch, invalid replay, or
//     trailing non-frame bytes) refuses both open and recovery (`corrupt ledger file`)
//     and never modifies the file.
//
// Trust boundary: error messages are fixed strings and never contain caller paths,
// commit IDs, scopes, node IDs, versions, option keys, or OS error details.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  appendHistory,
  createHistoryLedger,
  reconstructAsOf,
  verifyHistoryLedger,
} from './index.js'
import { isBudgetInteger, isNonEmptyCode, isRecord, readArray } from './src/validation.js'

export const LEDGER_FILE_FORMAT = 'open-evidence-graph/ledger-file@1'

const LOCK_FORMAT = 'open-evidence-graph/ledger-lock@1'
const HISTORY_FORMAT = 'open-evidence-graph/history@2'
const MAGIC = Buffer.from('EGLF', 'ascii')
const VERSION_BUF = Buffer.from([0x00, 0x00, 0x00, 0x01])
const HEADER_SIZE = 24
const TRAILER_SIZE = 32
const GENESIS_PREVIOUS_HASH = '0'.repeat(64)
const MAX_RECORD_BYTES = 64 * 1024 * 1024
const MAX_JSON_DEPTH = 32
const OWNER_ONLY_MODE = 0o600
const DEFAULT_LOCK_TIMEOUT_MS = 5000
const DEFAULT_STALE_AFTER_MS = 30000
const RECOVER_LOCK_TIMEOUT_MS = 2000

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const SHAPES = new Set(['standard', 'versioned', 'alternatives'])
const CREATE_OPTION_KEYS = new Set(['checkpointInterval', 'shape', 'lockTimeoutMs'])
const OPEN_OPTION_KEYS = new Set(['lockTimeoutMs'])
const APPEND_OPTION_KEYS = new Set(['expectedSequence', 'commitId', 'lockTimeoutMs'])
const RECOVER_OPTION_KEYS = new Set(['mode', 'breakStaleLock', 'staleAfterMs', 'lockTimeoutMs'])
const CLEAR_LOCK_OPTION_KEYS = new Set(['staleAfterMs', 'force'])

const BASELINE_RECORD_KEYS = new Set([
  'format',
  'kind',
  'sequence',
  'previousHash',
  'ledgerFormat',
  'checkpointInterval',
  'shape',
  'baseline',
])
const COMMIT_RECORD_KEYS = new Set([
  'format',
  'kind',
  'sequence',
  'previousHash',
  'commitId',
  'contentHash',
  'fromRevision',
  'toRevision',
  'events',
])
const EVENT_KEYS = {
  change: new Set(['type', 'changes', 'label']),
  reverify: new Set(['type', 'id', 'inputs', 'label']),
  declare: new Set(['type', 'nodes', 'label']),
  rewire: new Set(['type', 'id', 'inputs', 'groups', 'label']),
  coverage: new Set(['type', 'complete', 'evidence', 'label']),
  correction: new Set(['type', 'corrects', 'replacement', 'reason', 'label']),
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest()
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function encodeUint64BE(value) {
  const buf = Buffer.allocUnsafe(8)
  buf.writeBigUInt64BE(BigInt(value), 0)
  return buf
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function cloneJson(value, message, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new Error(message)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(message)
    return value
  }
  if (Array.isArray(value)) {
    const { length } = value
    const out = []
    for (let i = 0; i < length; i++) out.push(cloneJson(value[i], message, depth + 1))
    return out
  }
  if (isRecord(value)) {
    const out = {}
    for (const key of Object.keys(value)) {
      const v = value[key]
      if (v === undefined) continue
      Object.defineProperty(out, key, {
        value: cloneJson(v, message, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  throw new Error(message)
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    let out = '['
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ','
      out += canonicalJson(value[i])
    }
    return out + ']'
  }
  const keys = Object.keys(value).sort()
  let out = '{'
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) out += ','
    out += `${JSON.stringify(keys[i])}:${canonicalJson(value[keys[i]])}`
  }
  return out + '}'
}

function hashCanonicalEvents(events) {
  return sha256Hex(canonicalJson(events))
}

function isOptionalLabel(value) {
  return value === undefined || value === null || isNonEmptyCode(value)
}

// Structural normalization matching `src/history.js` so `contentHash` is
// computed before checking `commitId`, even after the ledger head has moved on.
function normalizeEventInput(input, allowCorrection) {
  if (!isRecord(input)) throw new Error('invalid event')
  const {
    type,
    label,
    changes,
    id,
    inputs,
    groups,
    nodes,
    complete,
    evidence,
    corrects,
    replacement: rawReplacement,
    reason,
  } = input
  const allowed = typeof type === 'string' ? EVENT_KEYS[type] : undefined
  if (allowed === undefined || !Object.prototype.hasOwnProperty.call(EVENT_KEYS, type)) {
    throw new Error('invalid event')
  }
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error('invalid event')
  }
  if (!isOptionalLabel(label)) throw new Error('invalid event')
  const event = { type }
  if (type === 'change') {
    if (!Array.isArray(changes)) throw new Error('invalid event')
    event.changes = cloneJson(changes, 'invalid event')
  } else if (type === 'reverify') {
    if (!isNonEmptyCode(id)) throw new Error('invalid event')
    event.id = id
    if (inputs !== undefined) {
      if (!Array.isArray(inputs)) throw new Error('invalid event')
      event.inputs = cloneJson(inputs, 'invalid event')
    }
  } else if (type === 'declare') {
    if (!Array.isArray(nodes)) throw new Error('invalid event')
    event.nodes = cloneJson(nodes, 'invalid event')
  } else if (type === 'rewire') {
    if (!isNonEmptyCode(id)) throw new Error('invalid event')
    event.id = id
    if (inputs !== undefined) event.inputs = cloneJson(inputs, 'invalid event')
    if (groups !== undefined) event.groups = cloneJson(groups, 'invalid event')
  } else if (type === 'coverage') {
    if (typeof complete !== 'boolean') throw new Error('invalid event')
    event.complete = complete
    if (evidence !== undefined) {
      if (!Array.isArray(evidence)) throw new Error('invalid event')
      event.evidence = cloneJson(evidence, 'invalid event')
    }
  } else {
    if (!allowCorrection || !isBudgetInteger(corrects) || corrects < 1) {
      throw new Error('invalid correction')
    }
    if (!isOptionalLabel(reason)) throw new Error('invalid correction')
    event.corrects = corrects
    if (rawReplacement === null) {
      event.replacement = null
    } else if (rawReplacement === undefined) {
      throw new Error('invalid correction')
    } else {
      let replacement
      try {
        replacement = normalizeEventInput(rawReplacement, false)
      } catch {
        throw new Error('invalid correction')
      }
      event.replacement = replacement
    }
    if (reason !== undefined && reason !== null) event.reason = reason
  }
  if (label !== undefined && label !== null) event.label = label
  return event
}

function validateFilePath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new Error('invalid path')
  }
  return path.resolve(filePath)
}

function checkOptionKeys(options, allowedKeys) {
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!allowedKeys.has(key)) throw new Error('invalid options')
  }
}

function parseTimeoutMs(value, fallback) {
  if (value === undefined) return fallback
  if (!isBudgetInteger(value)) throw new Error('invalid options')
  return value
}

function lockPathOf(resolvedPath) {
  return `${resolvedPath}.lock`
}

function recoverLockPathOf(resolvedPath) {
  return `${resolvedPath}.lock.recover`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeAllSync(fd, buf, position) {
  let written = 0
  while (written < buf.length) {
    const n =
      position === undefined
        ? fs.writeSync(fd, buf, written, buf.length - written)
        : fs.writeSync(fd, buf, written, buf.length - written, position + written)
    if (n <= 0) throw new Error('ledger io error')
    written += n
  }
}

function readAllFromFd(fd) {
  const stat = fs.fstatSync(fd)
  if (!stat.isFile()) throw new Error('invalid path')
  const total = stat.size
  const buf = Buffer.allocUnsafe(total)
  let offset = 0
  while (offset < total) {
    const n = fs.readSync(fd, buf, offset, total - offset, offset)
    if (n === 0) break
    offset += n
  }
  return offset === total ? buf : buf.subarray(0, offset)
}

function fsyncDirBestEffort(dirPath) {
  let fd
  try {
    fd = fs.openSync(dirPath, 'r')
    fs.fsyncSync(fd)
  } catch {
    // Some platforms/filesystems do not support fsync on directory descriptors.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close error on best-effort directory sync.
      }
    }
  }
}

function chmodOwnerOnly(fd) {
  try {
    fs.fchmodSync(fd, OWNER_ONLY_MODE)
  } catch {
    // Platforms without POSIX chmod (e.g. Windows) ignore fchmod.
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err && err.code === 'ESRCH') return false
    if (err && err.code === 'EPERM') return true
    return true
  }
}

function inspectLockFile(lockFile, staleAfterMs) {
  let stat
  let raw
  try {
    stat = fs.statSync(lockFile)
    if (!stat.isFile()) throw new Error('ledger io error')
    raw = fs.readFileSync(lockFile, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { locked: false, lockStale: null, pid: null, reason: 'notLocked', token: null }
    }
    throw new Error('ledger io error')
  }

  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }

  if (
    isRecord(parsed) &&
    parsed.format === LOCK_FORMAT &&
    Number.isSafeInteger(parsed.pid) &&
    parsed.pid > 0 &&
    typeof parsed.token === 'string' &&
    parsed.token.length > 0
  ) {
    if (!isPidAlive(parsed.pid)) {
      return {
        locked: true,
        lockStale: true,
        pid: parsed.pid,
        reason: 'deadProcess',
        token: parsed.token,
      }
    }
    return {
      locked: true,
      lockStale: false,
      pid: parsed.pid,
      reason: 'active',
      token: parsed.token,
    }
  }

  const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
  if (ageMs >= staleAfterMs) {
    return { locked: true, lockStale: true, pid: null, reason: 'expired', token: null }
  }
  return { locked: true, lockStale: false, pid: null, reason: 'active', token: null }
}

async function acquireLockFile(lockFile, timeoutMs, busyError) {
  const token = crypto.randomBytes(16).toString('hex')
  const deadline = Date.now() + timeoutMs
  let delayMs = 5
  while (true) {
    let fd
    try {
      fd = fs.openSync(lockFile, 'wx', OWNER_ONLY_MODE)
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (Date.now() >= deadline) throw new Error(busyError)
        const jitter = Math.floor(Math.random() * 5)
        await sleep(Math.min(delayMs + jitter, Math.max(1, deadline - Date.now())))
        delayMs = Math.min(delayMs * 2, 25)
        continue
      }
      throw new Error('ledger io error')
    }

    try {
      const meta = Buffer.from(
        JSON.stringify({
          format: LOCK_FORMAT,
          pid: process.pid,
          token,
          createdAt: Date.now(),
        }),
        'utf8',
      )
      writeAllSync(fd, meta, 0)
      chmodOwnerOnly(fd)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      return { lockFile, token }
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(lockFile)
      } catch {
        // ignore
      }
      throw new Error('ledger io error')
    }
  }
}

function releaseLockFile(lock) {
  if (!lock) return
  try {
    const raw = fs.readFileSync(lock.lockFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (isRecord(parsed) && parsed.token === lock.token) {
      fs.unlinkSync(lock.lockFile)
    }
  } catch {
    // Lock already gone or replaced by an operator force-clear.
  }
}

function encodeRecordFrame(sequence, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  if (payload.length === 0 || payload.length > MAX_RECORD_BYTES) {
    throw new Error('invalid event')
  }
  const frame = Buffer.allocUnsafe(HEADER_SIZE + payload.length + TRAILER_SIZE)
  MAGIC.copy(frame, 0)
  VERSION_BUF.copy(frame, 4)
  encodeUint64BE(sequence).copy(frame, 8)
  frame.writeUInt32BE(payload.length, 16)
  const headerHash = sha256(frame.subarray(0, 20))
  headerHash.copy(frame, 20, 0, 4)
  payload.copy(frame, HEADER_SIZE)
  const trailerHash = sha256(frame.subarray(0, HEADER_SIZE + payload.length))
  trailerHash.copy(frame, HEADER_SIZE + payload.length)
  return {
    frame,
    payloadLength: payload.length,
    hash: trailerHash.toString('hex'),
  }
}

function prefixMatches(buf, offset, expected, count) {
  for (let i = 0; i < count; i++) {
    if (buf[offset + i] !== expected[i]) return false
  }
  return true
}

function validateAllowedKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false
  }
  return true
}

// Parse and verify all records in `buf`. Never mutates `buf` or disk.
function scanBuffer(buf) {
  const totalBytes = buf.length
  if (totalBytes === 0) {
    return {
      status: 'corrupt',
      reason: 'emptyFile',
      corruptOffset: 0,
      recordCount: 0,
      sequence: null,
      revision: null,
      validBytes: 0,
      totalBytes: 0,
      headHash: null,
      records: [],
      commitIndex: new Map(),
      ledger: null,
    }
  }

  let offset = 0
  let expectedSequence = 0
  let expectedPreviousHash = GENESIS_PREVIOUS_HASH
  let currentRevision = 0
  let baseLedger = null
  const records = []
  const commitEvents = []
  const commitIndex = new Map()

  const corruptAt = (reason, corruptOffset) => ({
    status: 'corrupt',
    reason,
    corruptOffset,
    recordCount: records.length,
    sequence: records.length > 0 ? expectedSequence - 1 : null,
    revision: records.length > 0 ? currentRevision : null,
    validBytes: offset,
    totalBytes,
    headHash: records.length > 0 ? expectedPreviousHash : null,
    records,
    commitIndex,
    ledger: null,
  })

  let tornAtOffset = null

  while (offset < totalBytes) {
    const remaining = totalBytes - offset

    // 1. Magic (0..3)
    const magicBytes = Math.min(4, remaining)
    if (!prefixMatches(buf, offset, MAGIC, magicBytes)) {
      return corruptAt('invalidHeader', offset)
    }
    if (remaining < 4) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }

    // 2. Version (4..7)
    const versionBytes = Math.min(4, remaining - 4)
    if (!prefixMatches(buf, offset + 4, VERSION_BUF, versionBytes)) {
      return corruptAt('invalidHeader', offset)
    }
    if (remaining < 8) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }

    // 3. Monotonic sequence (8..15)
    const expectedSeqBuf = encodeUint64BE(expectedSequence)
    const seqBytes = Math.min(8, remaining - 8)
    if (!prefixMatches(buf, offset + 8, expectedSeqBuf, seqBytes)) {
      return corruptAt('sequenceMismatch', offset)
    }
    if (remaining < 16) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }

    // 4. Payload length (16..19)
    if (remaining < 20) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }
    const payloadLength = buf.readUInt32BE(offset + 16)
    if (payloadLength === 0 || payloadLength > MAX_RECORD_BYTES) {
      return corruptAt('invalidHeader', offset)
    }

    // 5. Header checksum (20..23)
    const expectedHeaderHash = sha256(buf.subarray(offset, offset + 20)).subarray(0, 4)
    const headerHashBytes = Math.min(4, remaining - 20)
    if (!prefixMatches(buf, offset + 20, expectedHeaderHash, headerHashBytes)) {
      return corruptAt('checksumMismatch', offset)
    }
    if (remaining < HEADER_SIZE) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }

    // 6. Frame completeness check
    const frameLength = HEADER_SIZE + payloadLength + TRAILER_SIZE
    if (remaining < frameLength) {
      if (expectedSequence === 0) return corruptAt('tornBaseline', offset)
      tornAtOffset = offset
      break
    }

    // 7. Full-frame SHA-256 checksum verification
    const actualHash = sha256(buf.subarray(offset, offset + HEADER_SIZE + payloadLength))
    const storedHash = buf.subarray(offset + HEADER_SIZE + payloadLength, offset + frameLength)
    if (!crypto.timingSafeEqual(actualHash, storedHash)) {
      return corruptAt('checksumMismatch', offset)
    }
    const hashHex = actualHash.toString('hex')

    // 8. UTF-8 + JSON parse
    let body
    try {
      const text = utf8Decoder.decode(buf.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + payloadLength))
      body = JSON.parse(text)
    } catch {
      return corruptAt('invalidPayload', offset)
    }

    if (!isRecord(body)) return corruptAt('invalidPayload', offset)
    if (body.format !== LEDGER_FILE_FORMAT) return corruptAt('invalidPayload', offset)
    if (body.sequence !== expectedSequence) return corruptAt('sequenceMismatch', offset)
    if (body.previousHash !== expectedPreviousHash) return corruptAt('hashChainMismatch', offset)

    if (expectedSequence === 0) {
      if (!validateAllowedKeys(body, BASELINE_RECORD_KEYS)) return corruptAt('invalidPayload', offset)
      if (
        body.kind !== 'baseline' ||
        body.ledgerFormat !== HISTORY_FORMAT ||
        !isBudgetInteger(body.checkpointInterval) ||
        body.checkpointInterval < 1 ||
        !SHAPES.has(body.shape) ||
        !isRecord(body.baseline)
      ) {
        return corruptAt('invalidPayload', offset)
      }
      try {
        baseLedger = createHistoryLedger(body.baseline, {
          checkpointInterval: body.checkpointInterval,
          shape: body.shape,
        })
      } catch {
        return corruptAt('invalidReplay', offset)
      }
      if (baseLedger.shape !== body.shape || baseLedger.checkpointInterval !== body.checkpointInterval) {
        return corruptAt('invalidPayload', offset)
      }
      records.push({
        sequence: 0,
        kind: 'baseline',
        offset,
        byteLength: frameLength,
        payloadLength,
        checksum: hashHex,
        previousHash: expectedPreviousHash,
        commitId: null,
        contentHash: null,
        fromRevision: 0,
        toRevision: 0,
        events: null,
      })
    } else {
      if (!validateAllowedKeys(body, COMMIT_RECORD_KEYS)) return corruptAt('invalidPayload', offset)
      if (body.kind !== 'commit') return corruptAt('invalidPayload', offset)
      if (body.commitId !== null && !isNonEmptyCode(body.commitId)) {
        return corruptAt('invalidPayload', offset)
      }
      if (body.commitId !== null && commitIndex.has(body.commitId)) {
        return corruptAt('invalidPayload', offset)
      }
      if (!Array.isArray(body.events) || body.events.length === 0) {
        return corruptAt('invalidPayload', offset)
      }
      let normalized
      try {
        normalized = readArray(body.events).map((e) => normalizeEventInput(e, true))
      } catch {
        return corruptAt('invalidPayload', offset)
      }
      if (typeof body.contentHash !== 'string' || body.contentHash !== hashCanonicalEvents(normalized)) {
        return corruptAt('checksumMismatch', offset)
      }
      const fromRevision = currentRevision + 1
      const toRevision = fromRevision + normalized.length - 1
      if (body.fromRevision !== fromRevision || body.toRevision !== toRevision) {
        return corruptAt('invalidPayload', offset)
      }
      const recordInfo = {
        sequence: expectedSequence,
        kind: 'commit',
        offset,
        byteLength: frameLength,
        payloadLength,
        checksum: hashHex,
        previousHash: expectedPreviousHash,
        commitId: body.commitId,
        contentHash: body.contentHash,
        fromRevision,
        toRevision,
        events: normalized,
      }
      records.push(recordInfo)
      if (body.commitId !== null) commitIndex.set(body.commitId, recordInfo)
      for (const ev of normalized) commitEvents.push(ev)
      currentRevision = toRevision
    }

    expectedPreviousHash = hashHex
    expectedSequence++
    offset += frameLength
  }

  // Replay all intact commit events onto baseLedger in one O(N) pass.
  let ledger = baseLedger
  if (commitEvents.length > 0) {
    try {
      ledger = appendHistory(baseLedger, commitEvents)
    } catch {
      // Locate the exact first record that fails to replay.
      let probe = baseLedger
      for (let i = 1; i < records.length; i++) {
        try {
          probe = appendHistory(probe, records[i].events)
        } catch {
          return corruptAt('invalidReplay', records[i].offset)
        }
      }
      return corruptAt('invalidReplay', records[records.length - 1].offset)
    }
  }

  const headSequence = expectedSequence - 1
  const validBytes = offset
  if (tornAtOffset !== null) {
    return {
      status: 'tornTail',
      recordCount: records.length,
      sequence: headSequence,
      revision: currentRevision,
      validBytes,
      totalBytes,
      droppedBytes: totalBytes - validBytes,
      droppedOffset: validBytes,
      headHash: expectedPreviousHash,
      records,
      commitIndex,
      ledger,
      baseLedger,
    }
  }

  return {
    status: 'ok',
    recordCount: records.length,
    sequence: headSequence,
    revision: currentRevision,
    validBytes,
    totalBytes,
    droppedBytes: 0,
    droppedOffset: null,
    headHash: expectedPreviousHash,
    records,
    commitIndex,
    ledger,
    baseLedger,
  }
}

function readAndScanPath(resolvedPath) {
  let fd
  try {
    fd = fs.openSync(resolvedPath, 'r')
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
    if (err && err.code === 'EISDIR') throw new Error('invalid path')
    throw new Error('ledger io error')
  }
  try {
    const buf = readAllFromFd(fd)
    return scanBuffer(buf)
  } catch (err) {
    if (err instanceof Error && err.message === 'invalid path') throw err
    throw new Error('ledger io error')
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // ignore
    }
  }
}

function requireHealthyScan(scan) {
  if (scan.status === 'tornTail') throw new Error('torn ledger tail')
  if (scan.status === 'corrupt') throw new Error('corrupt ledger file')
  return scan
}

function toPublicRecordInfo(rec) {
  return deepFreeze({
    sequence: rec.sequence,
    kind: rec.kind,
    offset: rec.offset,
    byteLength: rec.byteLength,
    payloadLength: rec.payloadLength,
    checksum: rec.checksum,
    previousHash: rec.previousHash,
    commitId: rec.commitId,
    fromRevision: rec.fromRevision,
    toRevision: rec.toRevision,
  })
}

function toFileState(scan, sequence, revision, recordCount, byteLength, headHash, ledger) {
  return deepFreeze({
    format: LEDGER_FILE_FORMAT,
    sequence,
    revision,
    recordCount,
    byteLength,
    headHash,
    ledger,
  })
}

function createHandle(resolvedPath, defaultLockTimeoutMs) {
  return Object.freeze({
    async load() {
      const scan = requireHealthyScan(readAndScanPath(resolvedPath))
      return toFileState(
        scan,
        scan.sequence,
        scan.revision,
        scan.recordCount,
        scan.validBytes,
        scan.headHash,
        scan.ledger,
      )
    },

    async append(events, options) {
      let expectedSequence
      let commitId = null
      let lockTimeoutMs = defaultLockTimeoutMs
      if (options !== undefined) {
        checkOptionKeys(options, APPEND_OPTION_KEYS)
        const {
          expectedSequence: rawExpected,
          commitId: rawCommitId,
          lockTimeoutMs: rawLockTimeout,
        } = options
        if (rawExpected !== undefined) {
          if (!isBudgetInteger(rawExpected)) throw new Error('invalid options')
          expectedSequence = rawExpected
        }
        if (rawCommitId !== undefined) {
          if (!isNonEmptyCode(rawCommitId)) throw new Error('invalid options')
          commitId = rawCommitId
        }
        lockTimeoutMs = parseTimeoutMs(rawLockTimeout, defaultLockTimeoutMs)
      }

      if (!Array.isArray(events)) throw new Error('invalid event')
      const rawEvents = readArray(events)
      if (rawEvents.length === 0) throw new Error('invalid event')
      const normalizedEvents = rawEvents.map((e) => normalizeEventInput(e, true))
      const contentHash = hashCanonicalEvents(normalizedEvents)

      const lock = await acquireLockFile(lockPathOf(resolvedPath), lockTimeoutMs, 'ledger locked')
      let fd
      try {
        try {
          fd = fs.openSync(resolvedPath, 'r+')
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
          if (err && err.code === 'EISDIR') throw new Error('invalid path')
          throw new Error('ledger io error')
        }
        let buf
        try {
          buf = readAllFromFd(fd)
        } catch (err) {
          if (err instanceof Error && err.message === 'invalid path') throw err
          throw new Error('ledger io error')
        }
        const scan = requireHealthyScan(scanBuffer(buf))

        // Idempotency check BEFORE expectedSequence, so a retry after a timeout
        // following a successful fsync succeeds even if later commits landed.
        if (commitId !== null) {
          const existing = scan.commitIndex.get(commitId)
          if (existing !== undefined) {
            if (existing.contentHash !== contentHash) {
              throw new Error('commit conflict')
            }
            if (expectedSequence !== undefined && expectedSequence > scan.sequence) {
              throw new Error('sequence conflict')
            }
            return deepFreeze({
              committed: false,
              duplicate: true,
              sequence: existing.sequence,
              headSequence: scan.sequence,
              fromRevision: existing.fromRevision,
              toRevision: existing.toRevision,
              headRevision: scan.revision,
              hash: existing.checksum,
              previousHash: existing.previousHash,
              byteLength: existing.byteLength,
              commitId: existing.commitId,
              ledger: scan.ledger,
            })
          }
        }

        if (expectedSequence !== undefined && expectedSequence !== scan.sequence) {
          throw new Error('sequence conflict')
        }

        // Validate events against current ledger state before writing any byte.
        const nextLedger = appendHistory(scan.ledger, normalizedEvents)
        const nextSequence = scan.sequence + 1
        const fromRevision = scan.revision + 1
        const toRevision = fromRevision + normalizedEvents.length - 1

        const body = {
          format: LEDGER_FILE_FORMAT,
          kind: 'commit',
          sequence: nextSequence,
          previousHash: scan.headHash,
          commitId,
          contentHash,
          fromRevision,
          toRevision,
          events: normalizedEvents,
        }
        const encoded = encodeRecordFrame(nextSequence, body)

        // Write -> fsync -> unlock -> acknowledge.
        try {
          writeAllSync(fd, encoded.frame, scan.validBytes)
          fs.fsyncSync(fd)
        } catch {
          throw new Error('ledger io error')
        }

        return deepFreeze({
          committed: true,
          duplicate: false,
          sequence: nextSequence,
          headSequence: nextSequence,
          fromRevision,
          toRevision,
          headRevision: toRevision,
          hash: encoded.hash,
          previousHash: scan.headHash,
          byteLength: encoded.frame.length,
          commitId,
          ledger: nextLedger,
        })
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd)
          } catch {
            // ignore
          }
        }
        releaseLockFile(lock)
      }
    },

    async replayPrefix(maxSequence) {
      if (!isBudgetInteger(maxSequence)) throw new Error('invalid sequence')
      const scan = requireHealthyScan(readAndScanPath(resolvedPath))
      if (maxSequence > scan.sequence) throw new Error('invalid sequence')

      const prefixEvents = []
      for (let i = 1; i <= maxSequence; i++) {
        for (const ev of scan.records[i].events) prefixEvents.push(ev)
      }
      const ledger =
        prefixEvents.length === 0 ? scan.baseLedger : appendHistory(scan.baseLedger, prefixEvents)
      const tail = scan.records[maxSequence]
      return toFileState(
        scan,
        maxSequence,
        tail.toRevision,
        maxSequence + 1,
        tail.offset + tail.byteLength,
        tail.checksum,
        ledger,
      )
    },

    async readRecords() {
      const scan = requireHealthyScan(readAndScanPath(resolvedPath))
      return Object.freeze(scan.records.map(toPublicRecordInfo))
    },

    async verify() {
      const scan = requireHealthyScan(readAndScanPath(resolvedPath))
      let scratchLedger = createHistoryLedger(scan.baseLedger.baseline, {
        checkpointInterval: scan.baseLedger.checkpointInterval,
        shape: scan.baseLedger.shape,
      })
      let prefixesChecked = 0
      let viewsChecked = 0

      for (let seq = 0; seq <= scan.sequence; seq++) {
        if (seq > 0) {
          scratchLedger = appendHistory(scratchLedger, scan.records[seq].events)
        }
        // Replay prefix 0..seq directly from the file's record list and compare
        // both state and impact at the prefix head against from-scratch recomputation.
        const prefixEvents = []
        for (let i = 1; i <= seq; i++) {
          for (const ev of scan.records[i].events) prefixEvents.push(ev)
        }
        const replayed =
          prefixEvents.length === 0 ? scan.baseLedger : appendHistory(scan.baseLedger, prefixEvents)
        const headRev = scan.records[seq].toRevision
        const replayedPoint = reconstructAsOf(replayed, headRev)
        const scratchPoint = reconstructAsOf(scratchLedger, headRev)
        if (JSON.stringify(replayedPoint) !== JSON.stringify(scratchPoint)) {
          throw new Error('corrupt ledger file')
        }
        prefixesChecked++
      }

      const historyCheck = verifyHistoryLedger(scan.ledger)
      if (!historyCheck.ok) throw new Error('corrupt ledger file')
      viewsChecked = historyCheck.checked

      return deepFreeze({
        ok: true,
        recordCount: scan.recordCount,
        headSequence: scan.sequence,
        headRevision: scan.revision,
        headHash: scan.headHash,
        prefixesChecked,
        viewsChecked,
      })
    },
  })
}

export async function createLedgerFile(filePath, baseline, options) {
  const resolvedPath = validateFilePath(filePath)
  let checkpointInterval
  let shape
  let lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
  if (options !== undefined) {
    checkOptionKeys(options, CREATE_OPTION_KEYS)
    const {
      checkpointInterval: rawInterval,
      shape: rawShape,
      lockTimeoutMs: rawLockTimeout,
    } = options
    checkpointInterval = rawInterval
    shape = rawShape
    lockTimeoutMs = parseTimeoutMs(rawLockTimeout, DEFAULT_LOCK_TIMEOUT_MS)
  }

  const ledgerOptions = {}
  if (checkpointInterval !== undefined) ledgerOptions.checkpointInterval = checkpointInterval
  if (shape !== undefined) ledgerOptions.shape = shape
  const baseLedger = createHistoryLedger(
    baseline,
    Object.keys(ledgerOptions).length > 0 ? ledgerOptions : undefined,
  )

  const lock = await acquireLockFile(lockPathOf(resolvedPath), lockTimeoutMs, 'ledger locked')
  const tmpPath = `${resolvedPath}.init.${crypto.randomBytes(12).toString('hex')}`
  let fd
  let tmpCreated = false
  try {
    if (fs.existsSync(resolvedPath)) {
      throw new Error('ledger file exists')
    }
    const body = {
      format: LEDGER_FILE_FORMAT,
      kind: 'baseline',
      sequence: 0,
      previousHash: GENESIS_PREVIOUS_HASH,
      ledgerFormat: baseLedger.format,
      checkpointInterval: baseLedger.checkpointInterval,
      shape: baseLedger.shape,
      baseline: baseLedger.baseline,
    }
    const encoded = encodeRecordFrame(0, body)

    try {
      fd = fs.openSync(tmpPath, 'wx', OWNER_ONLY_MODE)
      tmpCreated = true
      writeAllSync(fd, encoded.frame, 0)
      chmodOwnerOnly(fd)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      try {
        fs.linkSync(tmpPath, resolvedPath)
      } catch (err) {
        if (err && err.code === 'EEXIST') throw new Error('ledger file exists')
        throw err
      }
      fs.unlinkSync(tmpPath)
      tmpCreated = false
      fsyncDirBestEffort(path.dirname(resolvedPath))
    } catch (err) {
      if (err instanceof Error && err.message === 'ledger file exists') throw err
      throw new Error('ledger io error')
    }

    return createHandle(resolvedPath, lockTimeoutMs)
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // ignore
      }
    }
    releaseLockFile(lock)
  }
}

export async function openLedgerFile(filePath, options) {
  const resolvedPath = validateFilePath(filePath)
  let lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
  if (options !== undefined) {
    checkOptionKeys(options, OPEN_OPTION_KEYS)
    const { lockTimeoutMs: rawLockTimeout } = options
    lockTimeoutMs = parseTimeoutMs(rawLockTimeout, DEFAULT_LOCK_TIMEOUT_MS)
  }
  requireHealthyScan(readAndScanPath(resolvedPath))
  return createHandle(resolvedPath, lockTimeoutMs)
}

export async function inspectLedgerFile(filePath) {
  const resolvedPath = validateFilePath(filePath)
  const scan = readAndScanPath(resolvedPath)
  const lockInfo = inspectLockFile(lockPathOf(resolvedPath), DEFAULT_STALE_AFTER_MS)

  if (scan.status === 'ok') {
    return deepFreeze({
      status: 'ok',
      format: LEDGER_FILE_FORMAT,
      recordCount: scan.recordCount,
      sequence: scan.sequence,
      revision: scan.revision,
      validBytes: scan.validBytes,
      totalBytes: scan.totalBytes,
      droppedBytes: 0,
      headHash: scan.headHash,
      locked: lockInfo.locked,
      lockStale: lockInfo.lockStale,
    })
  }
  if (scan.status === 'tornTail') {
    return deepFreeze({
      status: 'tornTail',
      format: LEDGER_FILE_FORMAT,
      recordCount: scan.recordCount,
      sequence: scan.sequence,
      revision: scan.revision,
      validBytes: scan.validBytes,
      totalBytes: scan.totalBytes,
      droppedBytes: scan.droppedBytes,
      droppedOffset: scan.droppedOffset,
      headHash: scan.headHash,
      locked: lockInfo.locked,
      lockStale: lockInfo.lockStale,
    })
  }
  return deepFreeze({
    status: 'corrupt',
    format: null,
    recordCount: scan.recordCount,
    sequence: scan.sequence,
    revision: scan.revision,
    validBytes: scan.validBytes,
    totalBytes: scan.totalBytes,
    droppedBytes: 0,
    corruptOffset: scan.corruptOffset,
    reason: scan.reason,
    headHash: scan.headHash,
    locked: lockInfo.locked,
    lockStale: lockInfo.lockStale,
  })
}

export async function clearStaleLedgerLock(filePath, options) {
  const resolvedPath = validateFilePath(filePath)
  let staleAfterMs = DEFAULT_STALE_AFTER_MS
  let force = false
  if (options !== undefined) {
    checkOptionKeys(options, CLEAR_LOCK_OPTION_KEYS)
    const { staleAfterMs: rawStale, force: rawForce } = options
    staleAfterMs = parseTimeoutMs(rawStale, DEFAULT_STALE_AFTER_MS)
    if (rawForce !== undefined) {
      if (typeof rawForce !== 'boolean') throw new Error('invalid options')
      force = rawForce
    }
  }

  const targetLock = lockPathOf(resolvedPath)
  const initial = inspectLockFile(targetLock, staleAfterMs)
  if (!initial.locked) {
    return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
  }

  // Reclaim a dead recovery lock if one was left behind by a crashed cleaner.
  const recoverLockFile = recoverLockPathOf(resolvedPath)
  const recoverInfo = inspectLockFile(recoverLockFile, staleAfterMs)
  if (recoverInfo.locked && recoverInfo.lockStale === true) {
    try {
      fs.unlinkSync(recoverLockFile)
    } catch {
      // ignore race
    }
  }

  const recoverLock = await acquireLockFile(recoverLockFile, RECOVER_LOCK_TIMEOUT_MS, 'ledger locked')
  try {
    const info = inspectLockFile(targetLock, staleAfterMs)
    if (!info.locked) {
      return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
    }
    if (force) {
      try {
        fs.unlinkSync(targetLock)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
      }
      return deepFreeze({ cleared: true, reason: 'forced', pid: info.pid })
    }
    if (info.lockStale !== true) {
      throw new Error('lock active')
    }
    try {
      fs.unlinkSync(targetLock)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
    }
    return deepFreeze({ cleared: true, reason: info.reason, pid: info.pid })
  } finally {
    releaseLockFile(recoverLock)
  }
}

export async function recoverLedgerFile(filePath, options) {
  const resolvedPath = validateFilePath(filePath)
  let mode = 'truncate'
  let breakStaleLock = false
  let staleAfterMs = DEFAULT_STALE_AFTER_MS
  let lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
  if (options !== undefined) {
    checkOptionKeys(options, RECOVER_OPTION_KEYS)
    const {
      mode: rawMode,
      breakStaleLock: rawBreak,
      staleAfterMs: rawStale,
      lockTimeoutMs: rawTimeout,
    } = options
    if (rawMode !== undefined) {
      if (rawMode !== 'truncate' && rawMode !== 'ignore') throw new Error('invalid options')
      mode = rawMode
    }
    if (rawBreak !== undefined) {
      if (typeof rawBreak !== 'boolean') throw new Error('invalid options')
      breakStaleLock = rawBreak
    }
    staleAfterMs = parseTimeoutMs(rawStale, DEFAULT_STALE_AFTER_MS)
    lockTimeoutMs = parseTimeoutMs(rawTimeout, DEFAULT_LOCK_TIMEOUT_MS)
  }

  if (mode === 'ignore') {
    const scan = readAndScanPath(resolvedPath)
    if (scan.status === 'corrupt') throw new Error('corrupt ledger file')
    return deepFreeze({
      recovered: scan.status === 'tornTail',
      mode: 'ignore',
      sequence: scan.sequence,
      revision: scan.revision,
      validBytes: scan.validBytes,
      droppedBytes: scan.droppedBytes,
      droppedOffset: scan.droppedOffset,
      headHash: scan.headHash,
      staleLockCleared: false,
      ledger: scan.ledger,
    })
  }

  let staleLockCleared = false
  if (breakStaleLock) {
    const cleared = await clearStaleLedgerLock(resolvedPath, { staleAfterMs })
    staleLockCleared = cleared.cleared
  }

  const lock = await acquireLockFile(lockPathOf(resolvedPath), lockTimeoutMs, 'ledger locked')
  let fd
  try {
    try {
      fd = fs.openSync(resolvedPath, 'r+')
    } catch (err) {
      if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
      if (err && err.code === 'EISDIR') throw new Error('invalid path')
      throw new Error('ledger io error')
    }
    let buf
    try {
      buf = readAllFromFd(fd)
    } catch (err) {
      if (err instanceof Error && err.message === 'invalid path') throw err
      throw new Error('ledger io error')
    }
    const scan = scanBuffer(buf)
    if (scan.status === 'corrupt') throw new Error('corrupt ledger file')

    if (scan.status === 'tornTail') {
      try {
        fs.ftruncateSync(fd, scan.validBytes)
        fs.fsyncSync(fd)
      } catch {
        throw new Error('ledger io error')
      }
      return deepFreeze({
        recovered: true,
        mode: 'truncate',
        sequence: scan.sequence,
        revision: scan.revision,
        validBytes: scan.validBytes,
        droppedBytes: scan.droppedBytes,
        droppedOffset: scan.droppedOffset,
        headHash: scan.headHash,
        staleLockCleared,
        ledger: scan.ledger,
      })
    }

    return deepFreeze({
      recovered: false,
      mode: 'truncate',
      sequence: scan.sequence,
      revision: scan.revision,
      validBytes: scan.validBytes,
      droppedBytes: 0,
      droppedOffset: null,
      headHash: scan.headHash,
      staleLockCleared,
      ledger: scan.ledger,
    })
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
    releaseLockFile(lock)
  }
}
