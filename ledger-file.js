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
const CLEAR_LOCK_OPTION_KEYS = new Set(['staleAfterMs', 'force', 'clearRecoveryLock'])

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
  reverify: new Set(['type', 'id', 'inputs', 'approved', 'label']),
  declare: new Set(['type', 'nodes', 'label']),
  rewire: new Set(['type', 'id', 'inputs', 'groups', 'label']),
  coverage: new Set(['type', 'complete', 'evidence', 'observed', 'preserveConfirmedAbsences', 'label']),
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
    approved,
    groups,
    nodes,
    complete,
    evidence,
    observed,
    preserveConfirmedAbsences,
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
    if (approved !== undefined) {
      if (!Array.isArray(approved)) throw new Error('invalid event')
      event.approved = cloneJson(approved, 'invalid event')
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
    if (observed !== undefined) {
      if (!Array.isArray(observed)) throw new Error('invalid event')
      event.observed = cloneJson(observed, 'invalid event')
    }
    if (preserveConfirmedAbsences !== undefined) {
      if (typeof preserveConfirmedAbsences !== 'boolean') throw new Error('invalid event')
      if (preserveConfirmedAbsences) event.preserveConfirmedAbsences = true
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

function mapPathError(err, notFoundMessage) {
  if (err && err.code === 'ENOENT') throw new Error(notFoundMessage)
  if (err && (err.code === 'ENOTDIR' || err.code === 'ELOOP' || err.code === 'EISDIR')) {
    throw new Error('invalid path')
  }
  throw new Error('ledger io error')
}

function isInitTempName(baseName, entryName) {
  const prefix = `${baseName}.init.`
  if (!entryName.startsWith(prefix)) return false
  const hex = entryName.slice(prefix.length)
  return hex.length === 24 && /^[0-9a-f]{24}$/.test(hex)
}

function findUnfinishedCreateTempPath(canonicalPath, stat) {
  if (!stat.isFile() || stat.nlink !== 2) return null
  const dir = path.dirname(canonicalPath)
  const base = path.basename(canonicalPath)
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return null
  }
  for (const name of entries) {
    if (!isInitTempName(base, name)) continue
    const candidate = path.join(dir, name)
    try {
      const lst = fs.lstatSync(candidate)
      if (lst.isFile() && lst.dev === stat.dev && lst.ino === stat.ino) {
        return candidate
      }
    } catch {
      // Entry vanished concurrently; continue.
    }
  }
  return null
}

function assertSingleLinkRegularFile(stat) {
  if (!stat.isFile() || (typeof stat.nlink === 'number' && stat.nlink > 1)) {
    throw new Error('invalid path')
  }
}

// Allow nlink === 1, or nlink === 2 solely when the second link is an
// unfinished createLedgerFile temp file (`<basename>.init.<24-hex>`) sharing
// the exact same (dev, ino), or when a concurrent createLedgerFile just
// unlinked its temp file between stat and directory scan. Refuse every other
// hard link (`nlink > 1`) with `invalid path`.
function assertValidLedgerLinks(canonicalPath, stat, fd) {
  if (!stat.isFile()) throw new Error('invalid path')
  if (typeof stat.nlink !== 'number' || stat.nlink <= 1) return null
  if (stat.nlink === 2) {
    const initTemp = findUnfinishedCreateTempPath(canonicalPath, stat)
    if (initTemp !== null) return initTemp
    try {
      const refreshed = fd !== undefined ? fs.fstatSync(fd) : fs.statSync(canonicalPath)
      if (refreshed.isFile() && typeof refreshed.nlink === 'number' && refreshed.nlink <= 1) {
        return null
      }
    } catch {
      // Fall through to invalid path.
    }
  }
  throw new Error('invalid path')
}

function cleanupUnfinishedCreateLink(canonicalPath, fd, lock) {
  let stat
  try {
    stat = fs.fstatSync(fd)
  } catch {
    throw new Error('ledger io error')
  }
  const initTemp = assertValidLedgerLinks(canonicalPath, stat, fd)
  if (initTemp !== null) {
    if (!verifyLockHeld(lock)) {
      throw new Error('ledger locked')
    }
    try {
      fs.unlinkSync(initTemp)
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
    }
    fsyncDirBestEffort(path.dirname(canonicalPath))
  }
  let afterStat
  try {
    afterStat = fs.fstatSync(fd)
  } catch {
    throw new Error('ledger io error')
  }
  assertSingleLinkRegularFile(afterStat)
}

function cleanupOrphanInitTemps(canonicalPath) {
  const dir = path.dirname(canonicalPath)
  const base = path.basename(canonicalPath)
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!isInitTempName(base, name)) continue
    const candidate = path.join(dir, name)
    try {
      const lst = fs.lstatSync(candidate)
      if (lst.isFile() && lst.nlink === 1) {
        fs.unlinkSync(candidate)
      }
    } catch {
      // Best-effort cleanup of orphan init temps from an earlier crashed create.
    }
  }
}

function canonicalizeExistingPath(filePath) {
  const resolved = validateFilePath(filePath)
  try {
    return fs.realpathSync(resolved)
  } catch (err) {
    mapPathError(err, 'ledger file not found')
  }
}

function canonicalizeCreatePath(filePath) {
  const resolved = validateFilePath(filePath)
  try {
    fs.lstatSync(resolved)
    throw new Error('ledger file exists')
  } catch (err) {
    if (err instanceof Error && err.message === 'ledger file exists') throw err
    if (!err || err.code !== 'ENOENT') {
      mapPathError(err, 'ledger io error')
    }
  }
  let realParent
  try {
    realParent = fs.realpathSync(path.dirname(resolved))
  } catch (err) {
    mapPathError(err, 'ledger io error')
  }
  const canonical = path.join(realParent, path.basename(resolved))
  try {
    fs.lstatSync(canonical)
    throw new Error('ledger file exists')
  } catch (err) {
    if (err instanceof Error && err.message === 'ledger file exists') throw err
    if (!err || err.code !== 'ENOENT') {
      mapPathError(err, 'ledger io error')
    }
  }
  return canonical
}

function canonicalizeLockTargetPath(filePath) {
  const resolved = validateFilePath(filePath)
  try {
    const real = fs.realpathSync(resolved)
    const stat = fs.statSync(real)
    assertValidLedgerLinks(real, stat)
    return real
  } catch (err) {
    if (err instanceof Error && err.message === 'invalid path') throw err
    if (!err || err.code !== 'ENOENT') {
      mapPathError(err, 'ledger io error')
    }
  }
  // Target file does not exist (e.g. create crashed before link, or dangling symlink).
  // Follow any dangling symlink chain safely, then canonicalize the parent directory.
  let current = resolved
  for (let hops = 0; hops < 40; hops++) {
    let lst
    try {
      lst = fs.lstatSync(current)
    } catch (err) {
      if (err && err.code === 'ENOENT') break
      mapPathError(err, 'ledger io error')
    }
    if (!lst.isSymbolicLink()) break
    let linkTarget
    try {
      linkTarget = fs.readlinkSync(current)
    } catch (err) {
      mapPathError(err, 'ledger io error')
    }
    current = path.resolve(path.dirname(current), linkTarget)
    if (hops === 39) throw new Error('invalid path')
  }
  try {
    const realParent = fs.realpathSync(path.dirname(current))
    return path.join(realParent, path.basename(current))
  } catch (err) {
    if (err && err.code === 'ENOENT') return current
    mapPathError(err, 'ledger io error')
  }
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

function readAllFromFd(fd, canonicalPath) {
  const stat = fs.fstatSync(fd)
  assertValidLedgerLinks(canonicalPath, stat, fd)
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
  let fd
  let stat
  let raw
  try {
    fd = fs.openSync(lockFile, 'r')
    stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error('ledger io error')
    raw = fs.readFileSync(fd, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        locked: false,
        lockStale: null,
        pid: null,
        reason: 'notLocked',
        token: null,
        dev: null,
        ino: null,
      }
    }
    throw new Error('ledger io error')
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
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
        dev: stat.dev,
        ino: stat.ino,
      }
    }
    return {
      locked: true,
      lockStale: false,
      pid: parsed.pid,
      reason: 'active',
      token: parsed.token,
      dev: stat.dev,
      ino: stat.ino,
    }
  }

  const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
  if (ageMs >= staleAfterMs) {
    return {
      locked: true,
      lockStale: true,
      pid: null,
      reason: 'expired',
      token: null,
      dev: stat.dev,
      ino: stat.ino,
    }
  }
  return {
    locked: true,
    lockStale: false,
    pid: null,
    reason: 'active',
    token: null,
    dev: stat.dev,
    ino: stat.ino,
  }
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
      const stat = fs.fstatSync(fd)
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
      return { lockFile, token, dev: stat.dev, ino: stat.ino }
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

function verifyLockHeld(lock) {
  if (!lock) return false
  let fd
  try {
    fd = fs.openSync(lock.lockFile, 'r')
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.dev !== lock.dev || stat.ino !== lock.ino) return false
    const raw = fs.readFileSync(fd, 'utf8')
    const parsed = JSON.parse(raw)
    return isRecord(parsed) && parsed.token === lock.token
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function releaseLockFile(lock) {
  if (!lock) return
  if (!verifyLockHeld(lock)) return
  try {
    fs.unlinkSync(lock.lockFile)
  } catch {
    // Lock already gone or replaced by an operator force-clear.
  }
}

function restoreClaimedLock(claimPath, lockFile) {
  try {
    fs.linkSync(claimPath, lockFile)
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      try {
        if (!fs.existsSync(lockFile)) fs.renameSync(claimPath, lockFile)
      } catch {
        // Best-effort restore on non-POSIX filesystems.
      }
    }
  }
  try {
    fs.unlinkSync(claimPath)
  } catch {
    // ignore
  }
}

// Atomically move an inspected lock to a unique claim name, re-verify that what
// was moved is the exact inspected lock (same dev/ino/token and still stale),
// unlink it if matched, or restore it untouched if another process replaced it
// in the meantime.
function safeRemoveInspectedLock(lockFile, expectedInfo, staleAfterMs) {
  const claimPath = `${lockFile}.reclaim.${process.pid}.${crypto.randomBytes(12).toString('hex')}`
  try {
    fs.renameSync(lockFile, claimPath)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { removed: false, notFound: true, raced: false }
    throw new Error('ledger io error')
  }

  let movedInfo
  try {
    movedInfo = inspectLockFile(claimPath, staleAfterMs)
  } catch {
    restoreClaimedLock(claimPath, lockFile)
    throw new Error('ledger io error')
  }

  const sameInode =
    movedInfo.locked &&
    movedInfo.dev === expectedInfo.dev &&
    movedInfo.ino === expectedInfo.ino

  let matches = false
  if (sameInode) {
    if (expectedInfo.token !== null) {
      matches = movedInfo.token === expectedInfo.token && movedInfo.lockStale === true
    } else {
      matches = movedInfo.token === null && movedInfo.lockStale === true
    }
  }

  if (!matches) {
    restoreClaimedLock(claimPath, lockFile)
    return { removed: false, notFound: false, raced: true }
  }

  try {
    fs.unlinkSync(claimPath)
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
  }
  return { removed: true, notFound: false, raced: false }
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

function hasControlByte(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] < 0x20) return true
  }
  return false
}

function isValidUtf8Prefix(buf) {
  const len = buf.length
  if (len === 0) return true
  let tailStart = len
  let cont = 0
  while (cont < 3 && tailStart > 0 && (buf[tailStart - 1] & 0xc0) === 0x80) {
    tailStart--
    cont++
  }
  let splitPos = len
  if (tailStart > 0) {
    const lead = buf[tailStart - 1]
    if (lead >= 0x80) {
      let needed = 0
      if (lead >= 0xc2 && lead <= 0xdf) needed = 2
      else if (lead >= 0xe0 && lead <= 0xef) needed = 3
      else if (lead >= 0xf0 && lead <= 0xf4) needed = 4
      else return false
      const have = len - (tailStart - 1)
      if (have > needed) return false
      if (have < needed) {
        if (have >= 2) {
          const b2 = buf[tailStart]
          if (lead === 0xe0 && b2 < 0xa0) return false
          if (lead === 0xed && b2 >= 0xa0) return false
          if (lead === 0xf0 && b2 < 0x90) return false
          if (lead === 0xf4 && b2 > 0x8f) return false
        }
        splitPos = tailStart - 1
      }
    } else if (cont > 0) {
      return false
    }
  } else if (cont > 0) {
    return false
  }
  try {
    utf8Decoder.decode(buf.subarray(0, splitPos))
    return true
  } catch {
    return false
  }
}

// Search leftover bytes after `startOffset` for any later complete, checksum-valid
// frame (magic, version, sequence > expectedSequence, valid header checksum, valid
// full-frame SHA-256). JSON payload text cannot forge this because JSON escapes
// control/NUL bytes present in `VERSION_BUF`.
function containsLaterCompleteFrame(buf, startOffset, expectedSequence) {
  const minFrameLen = HEADER_SIZE + 1 + TRAILER_SIZE
  const lastPossible = buf.length - minFrameLen
  const expectedSeqBig = BigInt(expectedSequence)
  const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER)
  let pos = startOffset + 1
  while (pos <= lastPossible) {
    const found = buf.indexOf(MAGIC, pos)
    if (found === -1 || found > lastPossible) return false
    pos = found + 1
    if (!prefixMatches(buf, found + 4, VERSION_BUF, 4)) continue
    const seqBig = buf.readBigUInt64BE(found + 8)
    if (seqBig <= expectedSeqBig || seqBig > maxSafeBig) continue
    const pLen = buf.readUInt32BE(found + 16)
    if (pLen === 0 || pLen > MAX_RECORD_BYTES) continue
    const fLen = HEADER_SIZE + pLen + TRAILER_SIZE
    if (found + fLen > buf.length) continue
    const expectedHdrHash = sha256(buf.subarray(found, found + 20)).subarray(0, 4)
    if (!prefixMatches(buf, found + 20, expectedHdrHash, 4)) continue
    const actualFrameHash = sha256(buf.subarray(found, found + HEADER_SIZE + pLen))
    const storedFrameHash = buf.subarray(found + HEADER_SIZE + pLen, found + fLen)
    if (crypto.timingSafeEqual(actualFrameHash, storedFrameHash)) {
      return true
    }
  }
  return false
}

// Parse and verify all records in `buf`. Never mutates `buf` or disk.
// When `cachedPrefix` is provided and `sha256(buf[0..cachedPrefix.validBytes])`
// matches `cachedPrefix.prefixSha256`, the verified prefix is reused directly
// and only newly appended bytes (if any) are scanned and replayed. Any single
// bit flip or truncation in the prefix falls back to a full scan from byte 0.
function scanBuffer(buf, cachedPrefix = null) {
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
  let priorLedger = null
  let records = []
  const commitEvents = []
  let commitIndex = new Map()
  let reusedPrefix = false

  if (
    cachedPrefix !== null &&
    totalBytes >= cachedPrefix.validBytes &&
    sha256Hex(buf.subarray(0, cachedPrefix.validBytes)) === cachedPrefix.prefixSha256
  ) {
    if (totalBytes === cachedPrefix.validBytes) {
      return cachedPrefix
    }
    offset = cachedPrefix.validBytes
    expectedSequence = cachedPrefix.sequence + 1
    expectedPreviousHash = cachedPrefix.headHash
    currentRevision = cachedPrefix.revision
    baseLedger = cachedPrefix.baseLedger
    priorLedger = cachedPrefix.ledger
    records = cachedPrefix.records.slice()
    commitIndex = new Map(cachedPrefix.commitIndex)
    reusedPrefix = true
  }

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
      if (containsLaterCompleteFrame(buf, offset, expectedSequence)) {
        return corruptAt('checksumMismatch', offset)
      }
      const partialPayloadLen = Math.min(remaining - HEADER_SIZE, payloadLength)
      if (partialPayloadLen > 0) {
        const partialPayload = buf.subarray(
          offset + HEADER_SIZE,
          offset + HEADER_SIZE + partialPayloadLen,
        )
        const expectedPrefix = Buffer.from(
          `{"format":"${LEDGER_FILE_FORMAT}","kind":"commit","sequence":${expectedSequence},"previousHash":"${expectedPreviousHash}","commitId":`,
          'utf8',
        )
        const checkPrefixLen = Math.min(partialPayloadLen, expectedPrefix.length)
        if (!prefixMatches(partialPayload, 0, expectedPrefix, checkPrefixLen)) {
          return corruptAt('invalidPayload', offset)
        }
        if (hasControlByte(partialPayload) || !isValidUtf8Prefix(partialPayload)) {
          return corruptAt('invalidPayload', offset)
        }
      }
      if (remaining >= HEADER_SIZE + payloadLength) {
        let partialBody
        try {
          const text = utf8Decoder.decode(
            buf.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + payloadLength),
          )
          partialBody = JSON.parse(text)
        } catch {
          return corruptAt('invalidPayload', offset)
        }
        if (
          !isRecord(partialBody) ||
          partialBody.format !== LEDGER_FILE_FORMAT ||
          partialBody.kind !== 'commit' ||
          partialBody.sequence !== expectedSequence ||
          partialBody.previousHash !== expectedPreviousHash ||
          !validateAllowedKeys(partialBody, COMMIT_RECORD_KEYS)
        ) {
          return corruptAt('invalidPayload', offset)
        }
        const trailerBytes = remaining - HEADER_SIZE - payloadLength
        if (trailerBytes > 0) {
          const expectedTrailer = sha256(buf.subarray(offset, offset + HEADER_SIZE + payloadLength))
          if (!prefixMatches(buf, offset + HEADER_SIZE + payloadLength, expectedTrailer, trailerBytes)) {
            return corruptAt('checksumMismatch', offset)
          }
        }
      }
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

  // Replay all newly scanned intact commit events in one O(delta) pass.
  const startRecordIdx = reusedPrefix ? cachedPrefix.records.length : 1
  let ledger = reusedPrefix ? priorLedger : baseLedger
  if (commitEvents.length > 0) {
    try {
      ledger = appendHistory(ledger, commitEvents)
    } catch {
      // Locate the exact first record that fails to replay.
      let probe = reusedPrefix ? priorLedger : baseLedger
      for (let i = startRecordIdx; i < records.length; i++) {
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
    prefixSha256: sha256Hex(buf.subarray(0, validBytes)),
    records,
    commitIndex,
    ledger,
    baseLedger,
  }
}

function readAndScanPath(resolvedPath, cached = null) {
  let fd
  try {
    fd = fs.openSync(resolvedPath, 'r')
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
    if (err && err.code === 'EISDIR') throw new Error('invalid path')
    throw new Error('ledger io error')
  }
  try {
    const buf = readAllFromFd(fd, resolvedPath)
    const st = fs.fstatSync(fd)
    const prefix = cached !== null && cached.dev === st.dev && cached.ino === st.ino ? cached.scan : null
    const scan = scanBuffer(buf, prefix)
    return { scan, dev: st.dev, ino: st.ino }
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

function createHandle(canonicalPath, defaultLockTimeoutMs, initialCache = null) {
  let cached = initialCache

  function refreshFromPath(targetPath) {
    const res = readAndScanPath(targetPath, cached)
    if (res.scan.status === 'ok') {
      cached = { dev: res.dev, ino: res.ino, scan: res.scan }
    } else {
      cached = null
    }
    return requireHealthyScan(res.scan)
  }

  return Object.freeze({
    async load() {
      const targetPath = canonicalizeExistingPath(canonicalPath)
      const scan = refreshFromPath(targetPath)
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

      const targetPath = canonicalizeExistingPath(canonicalPath)
      const lock = await acquireLockFile(lockPathOf(targetPath), lockTimeoutMs, 'ledger locked')
      let fd
      try {
        if (canonicalizeExistingPath(targetPath) !== targetPath) {
          throw new Error('invalid path')
        }
        try {
          fd = fs.openSync(targetPath, 'r+')
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
          if (err && err.code === 'EISDIR') throw new Error('invalid path')
          throw new Error('ledger io error')
        }
        let buf
        let st
        try {
          buf = readAllFromFd(fd, targetPath)
          st = fs.fstatSync(fd)
        } catch (err) {
          if (err instanceof Error && err.message === 'invalid path') throw err
          throw new Error('ledger io error')
        }
        const prefix = cached !== null && cached.dev === st.dev && cached.ino === st.ino ? cached.scan : null
        const rawScan = scanBuffer(buf, prefix)
        if (rawScan.status === 'ok') {
          cached = { dev: st.dev, ino: st.ino, scan: rawScan }
        } else {
          cached = null
        }
        const scan = requireHealthyScan(rawScan)

        // Idempotency check BEFORE expectedSequence, so a retry after a timeout
        // following a write succeeds even if later commits landed. Always fsync
        // the ledger descriptor before acknowledging so a retry after a crash or
        // failed fsync never acknowledges unsynced bytes.
        if (commitId !== null) {
          const existing = scan.commitIndex.get(commitId)
          if (existing !== undefined) {
            if (existing.contentHash !== contentHash) {
              throw new Error('commit conflict')
            }
            if (expectedSequence !== undefined && expectedSequence > scan.sequence) {
              throw new Error('sequence conflict')
            }
            try {
              fs.fsyncSync(fd)
            } catch {
              throw new Error('ledger io error')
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

        // Re-verify lock ownership, finish any unfinished-create temp unlink,
        // and enforce strict nlink === 1 immediately before writing.
        if (!verifyLockHeld(lock)) {
          throw new Error('ledger locked')
        }
        cleanupUnfinishedCreateLink(targetPath, fd, lock)

        // Write -> fsync -> unlock -> acknowledge.
        try {
          writeAllSync(fd, encoded.frame, scan.validBytes)
          fs.fsyncSync(fd)
        } catch {
          cached = null
          throw new Error('ledger io error')
        }

        // Update handle-local verified state after durable fsync.
        const nextValidBytes = scan.validBytes + encoded.frame.length
        const nextPrefixSha256 = crypto
          .createHash('sha256')
          .update(buf)
          .update(encoded.frame)
          .digest('hex')
        const nextRecordInfo = {
          sequence: nextSequence,
          kind: 'commit',
          offset: scan.validBytes,
          byteLength: encoded.frame.length,
          payloadLength: encoded.frame.length - HEADER_SIZE - TRAILER_SIZE,
          checksum: encoded.hash,
          previousHash: scan.headHash,
          commitId,
          contentHash,
          fromRevision,
          toRevision,
          events: normalizedEvents,
        }
        const nextRecords = scan.records.slice()
        nextRecords.push(nextRecordInfo)
        const nextCommitIndex = new Map(scan.commitIndex)
        if (commitId !== null) nextCommitIndex.set(commitId, nextRecordInfo)
        cached = {
          dev: st.dev,
          ino: st.ino,
          scan: {
            status: 'ok',
            recordCount: nextRecords.length,
            sequence: nextSequence,
            revision: toRevision,
            validBytes: nextValidBytes,
            totalBytes: nextValidBytes,
            droppedBytes: 0,
            droppedOffset: null,
            headHash: encoded.hash,
            prefixSha256: nextPrefixSha256,
            records: nextRecords,
            commitIndex: nextCommitIndex,
            ledger: nextLedger,
            baseLedger: scan.baseLedger,
          },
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
      const targetPath = canonicalizeExistingPath(canonicalPath)
      const scan = refreshFromPath(targetPath)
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
      const targetPath = canonicalizeExistingPath(canonicalPath)
      const scan = refreshFromPath(targetPath)
      return Object.freeze(scan.records.map(toPublicRecordInfo))
    },

    async verify() {
      const targetPath = canonicalizeExistingPath(canonicalPath)
      // Always perform a full cold scan from byte 0 on explicit `verify()`.
      const { scan: rawScan } = readAndScanPath(targetPath, null)
      const scan = requireHealthyScan(rawScan)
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
        // Cross-check incremental per-commit replay, batch prefix replay, and the
        // full-file ledger's as-recorded reconstruction at each prefix head.
        const prefixEvents = []
        for (let i = 1; i <= seq; i++) {
          for (const ev of scan.records[i].events) prefixEvents.push(ev)
        }
        const replayed =
          prefixEvents.length === 0 ? scan.baseLedger : appendHistory(scan.baseLedger, prefixEvents)
        const headRev = scan.records[seq].toRevision
        const replayedPoint = reconstructAsOf(replayed, headRev)
        const scratchPoint = reconstructAsOf(scratchLedger, headRev)
        const asRecordedPoint = reconstructAsOf(scan.ledger, headRev, { knownAt: headRev })
        const replayedJson = JSON.stringify({
          snapshot: replayedPoint.snapshot,
          impact: replayedPoint.impact,
          appliedCorrections: replayedPoint.appliedCorrections,
        })
        const scratchJson = JSON.stringify({
          snapshot: scratchPoint.snapshot,
          impact: scratchPoint.impact,
          appliedCorrections: scratchPoint.appliedCorrections,
        })
        const asRecordedJson = JSON.stringify({
          snapshot: asRecordedPoint.snapshot,
          impact: asRecordedPoint.impact,
          appliedCorrections: asRecordedPoint.appliedCorrections,
        })
        if (replayedJson !== scratchJson || replayedJson !== asRecordedJson) {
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
  validateFilePath(filePath)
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

  const canonicalPath = canonicalizeCreatePath(filePath)
  const lock = await acquireLockFile(lockPathOf(canonicalPath), lockTimeoutMs, 'ledger locked')
  const tmpPath = `${canonicalPath}.init.${crypto.randomBytes(12).toString('hex')}`
  let fd
  let tmpCreated = false
  try {
    try {
      fs.lstatSync(canonicalPath)
      throw new Error('ledger file exists')
    } catch (err) {
      if (err instanceof Error && err.message === 'ledger file exists') throw err
      if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
    }
    cleanupOrphanInitTemps(canonicalPath)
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
      if (!verifyLockHeld(lock)) {
        throw new Error('ledger locked')
      }
      try {
        fs.linkSync(tmpPath, canonicalPath)
      } catch (err) {
        if (err && err.code === 'EEXIST') throw new Error('ledger file exists')
        throw err
      }
      fs.unlinkSync(tmpPath)
      tmpCreated = false
      fsyncDirBestEffort(path.dirname(canonicalPath))
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message === 'ledger file exists' || err.message === 'ledger locked')
      ) {
        throw err
      }
      throw new Error('ledger io error')
    }

    return createHandle(canonicalPath, lockTimeoutMs)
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
  validateFilePath(filePath)
  let lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS
  if (options !== undefined) {
    checkOptionKeys(options, OPEN_OPTION_KEYS)
    const { lockTimeoutMs: rawLockTimeout } = options
    lockTimeoutMs = parseTimeoutMs(rawLockTimeout, DEFAULT_LOCK_TIMEOUT_MS)
  }
  const canonicalPath = canonicalizeExistingPath(filePath)
  const res = readAndScanPath(canonicalPath)
  const scan = requireHealthyScan(res.scan)
  return createHandle(canonicalPath, lockTimeoutMs, { dev: res.dev, ino: res.ino, scan })
}

export async function inspectLedgerFile(filePath) {
  const canonicalPath = canonicalizeExistingPath(filePath)
  const { scan } = readAndScanPath(canonicalPath)
  const lockInfo = inspectLockFile(lockPathOf(canonicalPath), DEFAULT_STALE_AFTER_MS)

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
  validateFilePath(filePath)
  let staleAfterMs = DEFAULT_STALE_AFTER_MS
  let force = false
  let clearRecoveryLock = false
  if (options !== undefined) {
    checkOptionKeys(options, CLEAR_LOCK_OPTION_KEYS)
    const {
      staleAfterMs: rawStale,
      force: rawForce,
      clearRecoveryLock: rawClearRecoveryLock,
    } = options
    staleAfterMs = parseTimeoutMs(rawStale, DEFAULT_STALE_AFTER_MS)
    if (rawForce !== undefined) {
      if (typeof rawForce !== 'boolean') throw new Error('invalid options')
      force = rawForce
    }
    if (rawClearRecoveryLock !== undefined) {
      if (typeof rawClearRecoveryLock !== 'boolean') throw new Error('invalid options')
      clearRecoveryLock = rawClearRecoveryLock
    }
  }

  const canonicalPath = canonicalizeLockTargetPath(filePath)
  const targetLock = lockPathOf(canonicalPath)
  const recoverLockFile = recoverLockPathOf(canonicalPath)

  // Operator emergency override: safe ONLY when no writer or cleaner is running.
  // Removes both `<realPath>.lock.recover` and `<realPath>.lock` even if the
  // recorded PID appears alive (e.g. OS PID recycling after a crash).
  if (force) {
    const targetInfo = inspectLockFile(targetLock, staleAfterMs)
    const recoverInfo = inspectLockFile(recoverLockFile, staleAfterMs)
    if (!targetInfo.locked && !recoverInfo.locked) {
      return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
    }
    if (recoverInfo.locked) {
      try {
        fs.unlinkSync(recoverLockFile)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
      }
    }
    if (targetInfo.locked) {
      try {
        fs.unlinkSync(targetLock)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw new Error('ledger io error')
      }
    }
    return deepFreeze({
      cleared: true,
      reason: 'forced',
      pid: targetInfo.locked ? targetInfo.pid : recoverInfo.pid,
    })
  }

  // Explicit operator step for a leftover `<realPath>.lock.recover` from a
  // crashed cleaner. Never runs automatically so concurrent cleaners remain
  // mutually exclusive; refuses if the recovery lock PID appears alive.
  let clearedRecoverInfo = null
  if (clearRecoveryLock) {
    const recoverInfo = inspectLockFile(recoverLockFile, staleAfterMs)
    if (recoverInfo.locked) {
      if (recoverInfo.lockStale !== true) {
        throw new Error('lock active')
      }
      const removedRecover = safeRemoveInspectedLock(recoverLockFile, recoverInfo, staleAfterMs)
      if (removedRecover.raced) {
        throw new Error('lock active')
      }
      if (removedRecover.removed) {
        clearedRecoverInfo = recoverInfo
      }
    }
  }

  const initial = inspectLockFile(targetLock, staleAfterMs)
  if (!initial.locked) {
    if (clearedRecoverInfo !== null) {
      return deepFreeze({
        cleared: true,
        reason: clearedRecoverInfo.reason,
        pid: clearedRecoverInfo.pid,
      })
    }
    return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
  }

  // Never reclaim `<realPath>.lock.recover` automatically. Acquiring it with
  // O_CREAT | O_EXCL serializes all cleaners so an inspected stale writer lock
  // cannot be replaced by a live writer under a concurrent cleaner.
  const recoverLock = await acquireLockFile(recoverLockFile, RECOVER_LOCK_TIMEOUT_MS, 'ledger locked')
  try {
    const info = inspectLockFile(targetLock, staleAfterMs)
    if (!info.locked) {
      if (clearedRecoverInfo !== null) {
        return deepFreeze({
          cleared: true,
          reason: clearedRecoverInfo.reason,
          pid: clearedRecoverInfo.pid,
        })
      }
      return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
    }
    if (info.lockStale !== true) {
      throw new Error('lock active')
    }
    if (!verifyLockHeld(recoverLock)) {
      throw new Error('ledger locked')
    }
    const removal = safeRemoveInspectedLock(targetLock, info, staleAfterMs)
    if (removal.notFound) {
      if (clearedRecoverInfo !== null) {
        return deepFreeze({
          cleared: true,
          reason: clearedRecoverInfo.reason,
          pid: clearedRecoverInfo.pid,
        })
      }
      return deepFreeze({ cleared: false, reason: 'notLocked', pid: null })
    }
    if (removal.raced) {
      throw new Error('lock active')
    }
    return deepFreeze({ cleared: true, reason: info.reason, pid: info.pid })
  } finally {
    releaseLockFile(recoverLock)
  }
}

export async function recoverLedgerFile(filePath, options) {
  validateFilePath(filePath)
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

  const canonicalPath = canonicalizeExistingPath(filePath)

  if (mode === 'ignore') {
    const { scan } = readAndScanPath(canonicalPath)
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
    const cleared = await clearStaleLedgerLock(canonicalPath, { staleAfterMs })
    staleLockCleared = cleared.cleared
  }

  const lock = await acquireLockFile(lockPathOf(canonicalPath), lockTimeoutMs, 'ledger locked')
  let fd
  try {
    if (canonicalizeExistingPath(canonicalPath) !== canonicalPath) {
      throw new Error('invalid path')
    }
    try {
      fd = fs.openSync(canonicalPath, 'r+')
    } catch (err) {
      if (err && err.code === 'ENOENT') throw new Error('ledger file not found')
      if (err && err.code === 'EISDIR') throw new Error('invalid path')
      throw new Error('ledger io error')
    }
    let buf
    try {
      buf = readAllFromFd(fd, canonicalPath)
    } catch (err) {
      if (err instanceof Error && err.message === 'invalid path') throw err
      throw new Error('ledger io error')
    }
    const scan = scanBuffer(buf)
    if (scan.status === 'corrupt') throw new Error('corrupt ledger file')

    if (scan.status === 'tornTail') {
      if (!verifyLockHeld(lock)) {
        throw new Error('ledger locked')
      }
      cleanupUnfinishedCreateLink(canonicalPath, fd, lock)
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

    cleanupUnfinishedCreateLink(canonicalPath, fd, lock)
    try {
      fs.fsyncSync(fd)
    } catch {
      throw new Error('ledger io error')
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
