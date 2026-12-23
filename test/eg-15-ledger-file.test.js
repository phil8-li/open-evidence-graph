import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  appendHistory,
  createHistoryLedger,
  reconstructAsOf,
  verifyHistoryLedger,
} from '../index.js'
import {
  LEDGER_FILE_FORMAT,
  clearStaleLedgerLock,
  createLedgerFile,
  inspectLedgerFile,
  openLedgerFile,
  recoverLedgerFile,
} from '../ledger-file.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LEDGER_MODULE_URL = pathToFileURL(path.join(ROOT_DIR, 'ledger-file.js')).href

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-15-test-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function makeVersionedLab() {
  return {
    scope: 'lab',
    complete: true,
    nodes: [
      { scope: 'lab', id: 'data', version: '1', inputs: [] },
      { scope: 'lab', id: 'plot', version: '1', inputs: [{ id: 'data', consumedVersion: '1' }] },
      { scope: 'lab', id: 'report', version: '1', inputs: [{ id: 'plot', consumedVersion: '1' }] },
    ],
  }
}

function makeAlternativesLab() {
  return {
    scope: 'lab',
    complete: true,
    nodes: [
      { scope: 'lab', id: 'primary', version: '1', groups: [] },
      { scope: 'lab', id: 'mirror', version: '1', groups: [] },
      {
        scope: 'lab',
        id: 'dash',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'primary', consumedVersion: '1' },
              { id: 'mirror', consumedVersion: '1' },
            ],
          },
        ],
      },
    ],
  }
}

function makeStandardLab() {
  return {
    scope: 'lab',
    complete: true,
    nodes: [
      { scope: 'lab', id: 'data', version: '1', inputs: [] },
      { scope: 'lab', id: 'plot', version: '1', inputs: ['data'] },
      { scope: 'lab', id: 'report', version: '1', inputs: ['plot'] },
    ],
  }
}

function spawnInlineNode(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr })
    })
  })
}

// Re-encode a raw frame matching ledger-file.js's binary framing so tests can
// construct checksum-valid tampered records (bad hash chain, bad sequence, etc.).
function buildRawFrame(sequence, bodyObj) {
  const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8')
  const frame = Buffer.allocUnsafe(24 + payload.length + 32)
  Buffer.from('EGLF', 'ascii').copy(frame, 0)
  Buffer.from([0, 0, 0, 1]).copy(frame, 4)
  frame.writeBigUInt64BE(BigInt(sequence), 8)
  frame.writeUInt32BE(payload.length, 16)
  crypto.createHash('sha256').update(frame.subarray(0, 20)).digest().copy(frame, 20, 0, 4)
  payload.copy(frame, 24)
  const trailer = crypto
    .createHash('sha256')
    .update(frame.subarray(0, 24 + payload.length))
    .digest()
  trailer.copy(frame, 24 + payload.length)
  return { frame, hash: trailer.toString('hex') }
}

// Deterministic PRNG (Mulberry32) for seeded random replay equivalence tests.
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('EG-15: core entry point and src/ stay browser-safe with zero node:* imports; in-memory ledger stays usable alone', () => {
  const filesToCheck = [path.join(ROOT_DIR, 'index.js')]
  for (const name of fs.readdirSync(path.join(ROOT_DIR, 'src'))) {
    if (name.endsWith('.js')) filesToCheck.push(path.join(ROOT_DIR, 'src', name))
  }
  for (const file of filesToCheck) {
    const text = fs.readFileSync(file, 'utf8')
    assert.equal(/\bfrom\s+['"]node:/.test(text), false, `${file} must not import node:*`)
    assert.equal(/\bimport\s*\(\s*['"]node:/.test(text), false, `${file} must not dynamic-import node:*`)
  }
  // In-memory ledger remains completely independent and synchronous.
  const base = createHistoryLedger(makeVersionedLab())
  const next = appendHistory(base, [
    { type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] },
  ])
  assert.deepEqual(reconstructAsOf(next, 1).impact.affected, ['plot', 'report'])
  assert.equal(verifyHistoryLedger(next).ok, true)
})

test('EG-15: append-only framing has monotonic sequences, byte lengths, checksums, previousHash chain, owner-only permissions, and write->fsync->ack order', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'ledger.eglf')
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    // Owner-only permissions on POSIX.
    if (process.platform !== 'win32') {
      const mode = fs.statSync(filePath).mode & 0o777
      assert.equal(mode, 0o600)
    }

    // Creating again at the same path refuses with fixed error.
    await assert.rejects(() => createLedgerFile(filePath, makeVersionedLab()), {
      message: 'ledger file exists',
    })

    // Verify write -> fsync -> acknowledge order by observing fs calls on append.
    const calls = []
    const origWriteSync = fs.writeSync
    const origFsyncSync = fs.fsyncSync
    fs.writeSync = function (...args) {
      calls.push({ op: 'write', fd: args[0], len: args[2] })
      return origWriteSync.apply(this, args)
    }
    fs.fsyncSync = function (...args) {
      calls.push({ op: 'fsync', fd: args[0] })
      return origFsyncSync.apply(this, args)
    }
    let commit1
    try {
      commit1 = await handle.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
        { expectedSequence: 0, commitId: 'c-1' },
      )
      calls.push({ op: 'ack' })
    } finally {
      fs.writeSync = origWriteSync
      fs.fsyncSync = origFsyncSync
    }

    // Find ledger record write (the larger write, after lock metadata write) and
    // verify fsync happened on the exact same fd AFTER write and BEFORE ack.
    const ackIndex = calls.findIndex((c) => c.op === 'ack')
    const writes = calls.filter((c) => c.op === 'write')
    assert.ok(writes.length >= 2, 'expected lock write and ledger record write')
    const recordWrite = writes[writes.length - 1]
    const recordWriteIdx = calls.lastIndexOf(recordWrite)
    const recordFsyncIdx = calls.findIndex(
      (c, idx) => idx > recordWriteIdx && c.op === 'fsync' && c.fd === recordWrite.fd,
    )
    assert.ok(recordFsyncIdx > recordWriteIdx, 'fsync must follow write')
    assert.ok(recordFsyncIdx < ackIndex, 'fsync must precede acknowledge')

    const commit2 = await handle.append(
      [
        { type: 'reverify', id: 'plot' },
        { type: 'reverify', id: 'report' },
      ],
      { expectedSequence: 1, commitId: 'c-2' },
    )

    assert.equal(commit1.committed, true)
    assert.equal(commit1.duplicate, false)
    assert.equal(commit1.sequence, 1)
    assert.equal(commit1.fromRevision, 1)
    assert.equal(commit1.toRevision, 1)
    assert.equal(commit2.sequence, 2)
    assert.equal(commit2.fromRevision, 2)
    assert.equal(commit2.toRevision, 3)

    const records = await handle.readRecords()
    assert.equal(records.length, 3)
    assert.equal(records[0].sequence, 0)
    assert.equal(records[0].kind, 'baseline')
    assert.equal(records[0].previousHash, '0'.repeat(64))
    assert.equal(records[0].offset, 0)
    assert.equal(records[0].byteLength, 24 + records[0].payloadLength + 32)

    assert.equal(records[1].sequence, 1)
    assert.equal(records[1].kind, 'commit')
    assert.equal(records[1].previousHash, records[0].checksum)
    assert.equal(records[1].checksum, commit1.hash)
    assert.equal(records[1].offset, records[0].byteLength)
    assert.equal(records[1].commitId, 'c-1')

    assert.equal(records[2].sequence, 2)
    assert.equal(records[2].kind, 'commit')
    assert.equal(records[2].previousHash, records[1].checksum)
    assert.equal(records[2].checksum, commit2.hash)
    assert.equal(records[2].offset, records[0].byteLength + records[1].byteLength)
    assert.equal(records[2].commitId, 'c-2')

    const totalSize = fs.statSync(filePath).size
    assert.equal(records[2].offset + records[2].byteLength, totalSize)

    const inspected = await inspectLedgerFile(filePath)
    assert.equal(inspected.status, 'ok')
    assert.equal(inspected.format, LEDGER_FILE_FORMAT)
    assert.equal(inspected.recordCount, 3)
    assert.equal(inspected.sequence, 2)
    assert.equal(inspected.revision, 3)
    assert.equal(inspected.validBytes, totalSize)
    assert.equal(inspected.droppedBytes, 0)
    assert.equal(inspected.locked, false)

    const verified = await handle.verify()
    assert.equal(verified.ok, true)
    assert.equal(verified.prefixesChecked, 3)
  })
})

test('EG-15: torn final record cut at EVERY byte offset (1..frameLen-1) is detected, refused by open/load/append, ignored or truncated only by explicit recovery', async () => {
  await withTempDir(async (dir) => {
    const cleanPath = path.join(dir, 'clean.eglf')
    const handle = await createLedgerFile(cleanPath, makeVersionedLab())
    const c1 = await handle.append(
      [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
      { expectedSequence: 0, commitId: 'c1' },
    )
    const c2 = await handle.append([{ type: 'reverify', id: 'plot' }], {
      expectedSequence: 1,
      commitId: 'c2',
    })
    const records = await handle.readRecords()
    const fullBytes = fs.readFileSync(cleanPath)
    const record2Offset = records[2].offset
    const record2Len = records[2].byteLength
    assert.equal(record2Offset + record2Len, fullBytes.length)

    // Cut the final commit record at EVERY single byte offset 1 .. record2Len - 1.
    const tornPath = path.join(dir, 'torn.eglf')
    for (let cut = 1; cut < record2Len; cut++) {
      const sliced = fullBytes.subarray(0, record2Offset + cut)
      fs.writeFileSync(tornPath, sliced, { mode: 0o600 })

      // 1. openLedgerFile refuses silently dropping data.
      await assert.rejects(() => openLedgerFile(tornPath), { message: 'torn ledger tail' })

      // 2. inspectLedgerFile reports exact tornTail metadata.
      const info = await inspectLedgerFile(tornPath)
      assert.equal(info.status, 'tornTail', `cut=${cut} must be detected as tornTail`)
      assert.equal(info.sequence, 1)
      assert.equal(info.revision, 1)
      assert.equal(info.validBytes, record2Offset)
      assert.equal(info.droppedBytes, cut)
      assert.equal(info.droppedOffset, record2Offset)
      assert.equal(info.headHash, c1.hash)

      // 3. Explicit ignore mode does NOT modify disk and returns intact prefix.
      if (cut <= 30 || cut >= record2Len - 36 || cut % 17 === 0) {
        const ignored = await recoverLedgerFile(tornPath, { mode: 'ignore' })
        assert.equal(ignored.recovered, true)
        assert.equal(ignored.mode, 'ignore')
        assert.equal(ignored.sequence, 1)
        assert.equal(ignored.revision, 1)
        assert.equal(ignored.validBytes, record2Offset)
        assert.equal(ignored.droppedBytes, cut)
        assert.equal(ignored.droppedOffset, record2Offset)
        assert.equal(ignored.ledger.events.length, 1)
        // Disk bytes remain unchanged after ignore mode.
        assert.equal(fs.statSync(tornPath).size, record2Offset + cut)
        await assert.rejects(() => openLedgerFile(tornPath), { message: 'torn ledger tail' })
      }

      // 4. Explicit truncate mode truncates back to validBytes and fsyncs.
      const truncated = await recoverLedgerFile(tornPath, { mode: 'truncate' })
      assert.equal(truncated.recovered, true)
      assert.equal(truncated.mode, 'truncate')
      assert.equal(truncated.sequence, 1)
      assert.equal(truncated.revision, 1)
      assert.equal(truncated.validBytes, record2Offset)
      assert.equal(truncated.droppedBytes, cut)
      assert.equal(truncated.droppedOffset, record2Offset)
      assert.equal(truncated.headHash, c1.hash)
      assert.equal(fs.statSync(tornPath).size, record2Offset)

      // After truncate, open and further append succeed.
      if (cut === 1 || cut === 23 || cut === 24 || cut === record2Len - 1) {
        const reopened = await openLedgerFile(tornPath)
        const state = await reopened.load()
        assert.equal(state.sequence, 1)
        assert.equal(state.headHash, c1.hash)
        const reappended = await reopened.append([{ type: 'reverify', id: 'plot' }], {
          expectedSequence: 1,
          commitId: 'c2',
        })
        assert.equal(reappended.sequence, 2)
        assert.equal(reappended.hash, c2.hash)
      }
    }

    // Recovery on an already-clean file is a no-op with recovered: false.
    const noop = await recoverLedgerFile(cleanPath)
    assert.equal(noop.recovered, false)
    assert.equal(noop.droppedBytes, 0)
    assert.equal(noop.droppedOffset, null)
    assert.equal(noop.sequence, 2)
  })
})

test('EG-15: corruption at every byte offset of an intact record, earlier records, baseline, hash chain, sequence, payload, replay, and trailing garbage refuse open AND recovery without modifying the file', async () => {
  await withTempDir(async (dir) => {
    const cleanPath = path.join(dir, 'clean.eglf')
    const handle = await createLedgerFile(cleanPath, makeVersionedLab())
    await handle.append(
      [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
      { expectedSequence: 0, commitId: 'c1' },
    )
    await handle.append([{ type: 'reverify', id: 'plot' }], {
      expectedSequence: 1,
      commitId: 'c2',
    })
    const records = await handle.readRecords()
    const fullBytes = fs.readFileSync(cleanPath)
    const testPath = path.join(dir, 'corrupt.eglf')

    async function assertCorruptUntouched(bytes, label) {
      fs.writeFileSync(testPath, bytes, { mode: 0o600 })
      const info = await inspectLedgerFile(testPath)
      assert.equal(info.status, 'corrupt', `${label}: inspect must report corrupt`)
      await assert.rejects(() => openLedgerFile(testPath), { message: 'corrupt ledger file' })
      await assert.rejects(() => recoverLedgerFile(testPath, { mode: 'ignore' }), {
        message: 'corrupt ledger file',
      })
      await assert.rejects(() => recoverLedgerFile(testPath, { mode: 'truncate' }), {
        message: 'corrupt ledger file',
      })
      // Recovery must NEVER modify a corrupt file.
      assert.deepEqual(fs.readFileSync(testPath), bytes, `${label}: corrupt file must stay untouched`)
    }

    // 1. Empty file.
    await assertCorruptUntouched(Buffer.alloc(0), 'empty file')

    // 2. Torn baseline record 0 (every offset in header + sample across body/trailer).
    const r0Len = records[0].byteLength
    for (let cut = 1; cut < r0Len; cut++) {
      if (cut <= 32 || cut >= r0Len - 36 || cut % 19 === 0) {
        await assertCorruptUntouched(fullBytes.subarray(0, cut), `torn baseline cut=${cut}`)
      }
    }

    // 3. Single bit flip at EVERY byte offset of the intact final commit record (record 2).
    const r2Start = records[2].offset
    const r2Len = records[2].byteLength
    for (let i = 0; i < r2Len; i++) {
      const flipped = Buffer.from(fullBytes)
      flipped[r2Start + i] ^= 0x01
      await assertCorruptUntouched(flipped, `final record bit flip offset=${i}`)
    }

    // 4. Corruption in earlier records (record 0 and record 1 while record 2 exists).
    for (const pos of [0, 10, 22, 40, records[0].byteLength - 1, records[1].offset + 25, records[1].offset + records[1].byteLength - 1]) {
      const flipped = Buffer.from(fullBytes)
      flipped[pos] ^= 0x80
      await assertCorruptUntouched(flipped, `earlier record bit flip pos=${pos}`)
    }

    // 5. Trailing non-frame garbage appended after an intact record.
    await assertCorruptUntouched(
      Buffer.concat([fullBytes, Buffer.from('garbage!', 'utf8')]),
      'trailing non-frame garbage',
    )
    await assertCorruptUntouched(
      Buffer.concat([fullBytes, Buffer.from('X', 'utf8')]),
      'single trailing garbage byte',
    )

    // 6. Valid checksums, broken previousHash chain.
    const r0Bytes = fullBytes.subarray(0, records[0].byteLength)
    const badChainBody = {
      format: LEDGER_FILE_FORMAT,
      kind: 'commit',
      sequence: 1,
      previousHash: 'f'.repeat(64),
      commitId: 'c1',
      contentHash: crypto
        .createHash('sha256')
        .update(JSON.stringify([{ changes: [{ from: '1', id: 'data', scope: 'lab', to: '2' }], type: 'change' }]))
        .digest('hex'),
      fromRevision: 1,
      toRevision: 1,
      events: [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
    }
    await assertCorruptUntouched(
      Buffer.concat([r0Bytes, buildRawFrame(1, badChainBody).frame]),
      'broken previousHash chain',
    )

    // 7. Valid checksums, sequence gap (0 -> 2).
    const gapBody = { ...badChainBody, sequence: 2, previousHash: records[0].checksum }
    await assertCorruptUntouched(
      Buffer.concat([r0Bytes, buildRawFrame(2, gapBody).frame]),
      'sequence gap 0->2',
    )

    // 8. Valid checksums, duplicate commitId on disk.
    const r0AndR1 = fullBytes.subarray(0, records[0].byteLength + records[1].byteLength)
    const dupCommitEvent = [{ type: 'reverify', id: 'plot' }]
    const dupCommitBody = {
      format: LEDGER_FILE_FORMAT,
      kind: 'commit',
      sequence: 2,
      previousHash: records[1].checksum,
      commitId: 'c1', // already used in record 1
      contentHash: crypto.createHash('sha256').update(JSON.stringify([{ id: 'plot', type: 'reverify' }])).digest('hex'),
      fromRevision: 2,
      toRevision: 2,
      events: dupCommitEvent,
    }
    await assertCorruptUntouched(
      Buffer.concat([r0AndR1, buildRawFrame(2, dupCommitBody).frame]),
      'duplicate commitId on disk',
    )

    // 9. Valid checksums, invalid event replay (stale version on disk).
    const badReplayEvent = [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '999', to: '1000' }] }]
    const badReplayBody = {
      format: LEDGER_FILE_FORMAT,
      kind: 'commit',
      sequence: 1,
      previousHash: records[0].checksum,
      commitId: 'bad-replay',
      contentHash: crypto
        .createHash('sha256')
        .update(JSON.stringify([{ changes: [{ from: '999', id: 'data', scope: 'lab', to: '1000' }], type: 'change' }]))
        .digest('hex'),
      fromRevision: 1,
      toRevision: 1,
      events: badReplayEvent,
    }
    await assertCorruptUntouched(
      Buffer.concat([r0Bytes, buildRawFrame(1, badReplayBody).frame]),
      'invalid replay on disk',
    )

    // 10. Valid checksums, invalid JSON payload.
    const badJsonPayload = Buffer.from('{not json', 'utf8')
    const badJsonFrame = Buffer.allocUnsafe(24 + badJsonPayload.length + 32)
    Buffer.from('EGLF', 'ascii').copy(badJsonFrame, 0)
    Buffer.from([0, 0, 0, 1]).copy(badJsonFrame, 4)
    badJsonFrame.writeBigUInt64BE(1n, 8)
    badJsonFrame.writeUInt32BE(badJsonPayload.length, 16)
    crypto.createHash('sha256').update(badJsonFrame.subarray(0, 20)).digest().copy(badJsonFrame, 20, 0, 4)
    badJsonPayload.copy(badJsonFrame, 24)
    crypto
      .createHash('sha256')
      .update(badJsonFrame.subarray(0, 24 + badJsonPayload.length))
      .digest()
      .copy(badJsonFrame, 24 + badJsonPayload.length)
    await assertCorruptUntouched(Buffer.concat([r0Bytes, badJsonFrame]), 'invalid JSON with valid checksum')
  })
})

test('EG-15: optimistic concurrency (expectedSequence) and duplicate commit idempotency', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'idempotent.eglf')
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    const ev1 = [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }]
    const first = await handle.append(ev1, { expectedSequence: 0, commitId: 'commit-A' })
    assert.equal(first.committed, true)
    assert.equal(first.duplicate, false)
    assert.equal(first.sequence, 1)
    const sizeAfterFirst = fs.statSync(filePath).size

    // Retry with identical content, original expectedSequence=0, and reordered keys -> idempotent!
    const ev1Reordered = [{ changes: [{ to: '2', from: '1', id: 'data', scope: 'lab' }], type: 'change' }]
    const retry1 = await handle.append(ev1Reordered, { expectedSequence: 0, commitId: 'commit-A' })
    assert.equal(retry1.committed, false)
    assert.equal(retry1.duplicate, true)
    assert.equal(retry1.sequence, 1)
    assert.equal(retry1.headSequence, 1)
    assert.equal(retry1.hash, first.hash)
    assert.equal(fs.statSync(filePath).size, sizeAfterFirst)

    // Advance with a second commit.
    const second = await handle.append([{ type: 'reverify', id: 'plot' }], {
      expectedSequence: 1,
      commitId: 'commit-B',
    })
    assert.equal(second.committed, true)
    assert.equal(second.sequence, 2)
    const sizeAfterSecond = fs.statSync(filePath).size

    // Retrying commit-A AFTER commit-B already landed is STILL idempotent!
    const retryLate = await handle.append(ev1, { expectedSequence: 0, commitId: 'commit-A' })
    assert.equal(retryLate.committed, false)
    assert.equal(retryLate.duplicate, true)
    assert.equal(retryLate.sequence, 1)
    assert.equal(retryLate.headSequence, 2)
    assert.equal(retryLate.headRevision, 2)
    assert.equal(retryLate.hash, first.hash)
    assert.equal(fs.statSync(filePath).size, sizeAfterSecond)

    // Same commitId with DIFFERENT content is ALWAYS a commit conflict.
    await assert.rejects(
      () =>
        handle.append(
          [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '3' }] }],
          { expectedSequence: 0, commitId: 'commit-A' },
        ),
      { message: 'commit conflict' },
    )
    await assert.rejects(
      () => handle.append([{ type: 'reverify', id: 'report' }], { commitId: 'commit-B' }),
      { message: 'commit conflict' },
    )
    assert.equal(fs.statSync(filePath).size, sizeAfterSecond)

    // Stale expectedSequence with a new commitId fails with sequence conflict.
    await assert.rejects(
      () =>
        handle.append([{ type: 'reverify', id: 'report' }], {
          expectedSequence: 1,
          commitId: 'commit-C',
        }),
      { message: 'sequence conflict' },
    )

    // Reload and retry at current sequence succeeds.
    const current = await handle.load()
    const third = await handle.append([{ type: 'reverify', id: 'report' }], {
      expectedSequence: current.sequence,
      commitId: 'commit-C',
    })
    assert.equal(third.committed, true)
    assert.equal(third.sequence, 3)
  })
})

test('EG-15 concurrency: two real child processes racing at the same expectedSequence — exactly one wins, the other gets sequence conflict and recovers cleanly', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'race.eglf')
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    const workerScript = `
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, expectedSeqStr, writerId, targetVer] = process.argv.slice(1)
      const expectedSequence = Number(expectedSeqStr)
      const h = await openLedgerFile(filePath, { lockTimeoutMs: 5000 })
      const ev = [{ type: 'declare', nodes: [{ scope: 'lab', id: 'extra_' + writerId + '_' + expectedSequence, version: targetVer, inputs: [] }] }]
      try {
        const res = await h.append(ev, { expectedSequence, commitId: 'race-' + expectedSequence + '-' + writerId })
        console.log(JSON.stringify({ outcome: 'won', sequence: res.sequence, writerId }))
      } catch (err) {
        if (err.message === 'sequence conflict') {
          const fresh = await h.load()
          const retry = await h.append(ev, { expectedSequence: fresh.sequence, commitId: 'race-' + expectedSequence + '-' + writerId })
          console.log(JSON.stringify({ outcome: 'conflict-recovered', firstAttempt: expectedSequence, recoveredAt: retry.sequence, writerId }))
        } else {
          console.log(JSON.stringify({ outcome: 'error', message: err.message, writerId }))
          process.exitCode = 1
        }
      }
    `

    const rounds = 6
    for (let round = 0; round < rounds; round++) {
      const state = await handle.load()
      const expectedSeq = state.sequence
      const [p1, p2] = await Promise.all([
        spawnInlineNode(workerScript, [filePath, String(expectedSeq), 'A', `v${round}a`]),
        spawnInlineNode(workerScript, [filePath, String(expectedSeq), 'B', `v${round}b`]),
      ])
      assert.equal(p1.code, 0, `round ${round} p1 stderr: ${p1.stderr}`)
      assert.equal(p2.code, 0, `round ${round} p2 stderr: ${p2.stderr}`)
      const r1 = JSON.parse(p1.stdout.trim())
      const r2 = JSON.parse(p2.stdout.trim())
      const outcomes = [r1.outcome, r2.outcome].sort()
      assert.deepEqual(
        outcomes,
        ['conflict-recovered', 'won'],
        `round ${round}: exactly one must win and one recover from sequence conflict`,
      )
      const seqs = [
        r1.outcome === 'won' ? r1.sequence : r1.recoveredAt,
        r2.outcome === 'won' ? r2.sequence : r2.recoveredAt,
      ].sort((a, b) => a - b)
      assert.deepEqual(seqs, [expectedSeq + 1, expectedSeq + 2])
    }

    const finalState = await handle.load()
    assert.equal(finalState.sequence, rounds * 2)
    assert.equal(finalState.revision, rounds * 2)
    assert.equal((await handle.verify()).ok, true)
  })
})

test('EG-15 concurrency: two real child processes appending concurrently without expectedSequence serialize cleanly', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'concurrent.eglf')
    await createLedgerFile(filePath, makeVersionedLab())

    const workerScript = `
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, writerId] = process.argv.slice(1)
      const h = await openLedgerFile(filePath, { lockTimeoutMs: 5000 })
      const seqs = []
      for (let i = 0; i < 5; i++) {
        const res = await h.append(
          [{ type: 'declare', nodes: [{ scope: 'lab', id: writerId + '_' + i, version: '1', inputs: [] }] }],
          { commitId: writerId + '-c-' + i },
        )
        seqs.push(res.sequence)
      }
      console.log(JSON.stringify({ writerId, seqs }))
    `

    const [p1, p2] = await Promise.all([
      spawnInlineNode(workerScript, [filePath, 'W1']),
      spawnInlineNode(workerScript, [filePath, 'W2']),
    ])
    assert.equal(p1.code, 0, p1.stderr)
    assert.equal(p2.code, 0, p2.stderr)
    const allSeqs = [...JSON.parse(p1.stdout).seqs, ...JSON.parse(p2.stdout).seqs].sort((a, b) => a - b)
    assert.deepEqual(allSeqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

    const reopened = await openLedgerFile(filePath)
    const verification = await reopened.verify()
    assert.equal(verification.ok, true)
    assert.equal(verification.headSequence, 10)
    assert.equal(verification.prefixesChecked, 11)
  })
})

test('EG-15 stale lock: killed process leaves stale lock; next writer refuses with ledger locked; clearStaleLedgerLock refuses active lock and clears dead process, expired, and forced locks safely', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'locked.eglf')
    const lockPath = `${filePath}.lock`
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    // 1. Real child process acquires lock, signals readiness, and gets SIGKILLed.
    const holderScript = `
      import fs from 'node:fs'
      const [lockPath] = process.argv.slice(1)
      fs.writeFileSync(lockPath, JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: process.pid,
        token: 'dead-holder-token',
        createdAt: Date.now(),
      }), { flag: 'wx', mode: 0o600 })
      console.log('LOCKED:' + process.pid)
      setInterval(() => {}, 1000)
    `
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript, lockPath], {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const holderPid = await new Promise((resolve, reject) => {
      let buf = ''
      holder.stdout.on('data', (d) => {
        buf += d.toString('utf8')
        const m = /^LOCKED:(\d+)/m.exec(buf)
        if (m) resolve(Number(m[1]))
      })
      holder.on('error', reject)
    })

    // While holder is ALIVE:
    const activeInfo = await inspectLedgerFile(filePath)
    assert.equal(activeInfo.locked, true)
    assert.equal(activeInfo.lockStale, false)
    await assert.rejects(
      () =>
        handle.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
          expectedSequence: 0,
          lockTimeoutMs: 60,
        }),
      { message: 'ledger locked' },
    )
    await assert.rejects(() => clearStaleLedgerLock(filePath), { message: 'lock active' })

    // SIGKILL the holder process -> stale lock remains.
    holder.kill('SIGKILL')
    await new Promise((resolve) => holder.on('close', resolve))
    assert.equal(fs.existsSync(lockPath), true)

    const staleInfo = await inspectLedgerFile(filePath)
    assert.equal(staleInfo.locked, true)
    assert.equal(staleInfo.lockStale, true)

    // Normal append still refuses rather than silently stealing the lock.
    await assert.rejects(
      () =>
        handle.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
          expectedSequence: 0,
          lockTimeoutMs: 60,
        }),
      { message: 'ledger locked' },
    )

    // Explicit clearStaleLedgerLock clears the dead process's lock.
    const cleared = await clearStaleLedgerLock(filePath)
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.reason, 'deadProcess')
    assert.equal(cleared.pid, holderPid)
    assert.equal(fs.existsSync(lockPath), false)

    // Calling clearStaleLedgerLock when not locked is a clean no-op.
    const notLocked = await clearStaleLedgerLock(filePath)
    assert.equal(notLocked.cleared, false)
    assert.equal(notLocked.reason, 'notLocked')

    // Append now succeeds!
    const committed = await handle.append(
      [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
      { expectedSequence: 0, commitId: 'after-clear' },
    )
    assert.equal(committed.sequence, 1)

    // 2. Empty (0-byte) lock file left if process died right after O_EXCL:
    //    active within staleAfterMs, cleared as 'expired' once older.
    fs.writeFileSync(lockPath, '', { mode: 0o600 })
    await assert.rejects(() => clearStaleLedgerLock(filePath, { staleAfterMs: 60000 }), {
      message: 'lock active',
    })
    const expired = await clearStaleLedgerLock(filePath, { staleAfterMs: 0 })
    assert.equal(expired.cleared, true)
    assert.equal(expired.reason, 'expired')

    // 3. Force mode clears even an active lock (explicit operator override).
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: process.pid,
        token: 'self-lock',
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    )
    await assert.rejects(() => clearStaleLedgerLock(filePath), { message: 'lock active' })
    const forced = await clearStaleLedgerLock(filePath, { force: true })
    assert.equal(forced.cleared, true)
    assert.equal(forced.reason, 'forced')
    assert.equal(forced.pid, process.pid)
  })
})

test('EG-15 crash & restart: real child process SIGKILLed at every write step recovers cleanly across restart with idempotent retry', async () => {
  await withTempDir(async (dir) => {
    const steps = [
      'after-lock-open',
      'after-lock-write',
      'mid-record-write',
      'after-record-write-before-fsync',
      'after-record-fsync-before-unlock',
      'after-unlock-before-ack',
    ]

    const crashWorker = `
      import fs from 'node:fs'
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}

      const [filePath, step, commitId] = process.argv.slice(1)
      const lockPath = filePath + '.lock'
      const origOpen = fs.openSync
      const origWrite = fs.writeSync
      const origFsync = fs.fsyncSync
      const origUnlink = fs.unlinkSync

      let lockFd = null
      let ledgerFd = null
      let armed = false

      const h = await openLedgerFile(filePath)
      armed = true

      fs.openSync = function (p, flags, mode) {
        const fd = origOpen.apply(this, arguments)
        if (armed && p === lockPath && flags === 'wx') {
          lockFd = fd
          if (step === 'after-lock-open') process.kill(process.pid, 'SIGKILL')
        } else if (armed && p === filePath && flags === 'r+') {
          ledgerFd = fd
        }
        return fd
      }

      fs.writeSync = function (fd, buf, offset, length, position) {
        if (armed && fd === lockFd && step === 'after-lock-write') {
          const n = origWrite.apply(this, arguments)
          process.kill(process.pid, 'SIGKILL')
          return n
        }
        if (armed && fd === ledgerFd && step === 'mid-record-write') {
          // Write exactly half the record frame, then die immediately before fsync.
          const half = Math.max(1, Math.floor(length / 2))
          origWrite.call(this, fd, buf, offset, half, position)
          process.kill(process.pid, 'SIGKILL')
        }
        if (armed && fd === ledgerFd && step === 'after-record-write-before-fsync') {
          const n = origWrite.apply(this, arguments)
          process.kill(process.pid, 'SIGKILL')
          return n
        }
        return origWrite.apply(this, arguments)
      }

      fs.fsyncSync = function (fd) {
        const res = origFsync.apply(this, arguments)
        if (armed && fd === ledgerFd && step === 'after-record-fsync-before-unlock') {
          process.kill(process.pid, 'SIGKILL')
        }
        return res
      }

      fs.unlinkSync = function (p) {
        const res = origUnlink.apply(this, arguments)
        if (armed && p === lockPath && step === 'after-unlock-before-ack') {
          process.kill(process.pid, 'SIGKILL')
        }
        return res
      }

      await h.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
        { expectedSequence: 0, commitId },
      )
    `

    const restartWorker = `
      import { clearStaleLedgerLock, inspectLedgerFile, openLedgerFile, recoverLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, commitId] = process.argv.slice(1)

      let info = await inspectLedgerFile(filePath)
      let staleLockCleared = false
      let droppedBytes = 0

      if (info.status === 'tornTail') {
        const rec = await recoverLedgerFile(filePath, {
          mode: 'truncate',
          breakStaleLock: true,
          staleAfterMs: 0,
        })
        staleLockCleared = rec.staleLockCleared
        droppedBytes = rec.droppedBytes
      } else if (info.locked) {
        const cleared = await clearStaleLedgerLock(filePath, { staleAfterMs: 0 })
        staleLockCleared = cleared.cleared
      }

      const h = await openLedgerFile(filePath)
      const res = await h.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
        { expectedSequence: 0, commitId },
      )
      const verified = await h.verify()
      console.log(JSON.stringify({
        initialStatus: info.status,
        initialLocked: info.locked,
        staleLockCleared,
        droppedBytes,
        committed: res.committed,
        duplicate: res.duplicate,
        sequence: res.sequence,
        headSequence: res.headSequence,
        headRevision: res.headRevision,
        verified: verified.ok,
      }))
    `

    for (const step of steps) {
      const filePath = path.join(dir, `crash-${step}.eglf`)
      await createLedgerFile(filePath, makeVersionedLab())

      const crashed = await spawnInlineNode(crashWorker, [filePath, step, `cid-${step}`])
      assert.equal(crashed.signal, 'SIGKILL', `step=${step} must terminate via SIGKILL`)

      const restarted = await spawnInlineNode(restartWorker, [filePath, `cid-${step}`])
      assert.equal(restarted.code, 0, `step=${step} restart stderr: ${restarted.stderr}`)
      const out = JSON.parse(restarted.stdout.trim())

      assert.equal(out.verified, true, `step=${step} must verify cleanly`)
      assert.equal(out.sequence, 1, `step=${step} must end with commit at sequence 1`)
      assert.equal(out.headSequence, 1, `step=${step} must have exactly 1 commit (no duplicate)`)
      assert.equal(out.headRevision, 1, `step=${step} must have exactly 1 revision`)

      if (step === 'after-lock-open' || step === 'after-lock-write') {
        assert.equal(out.initialStatus, 'ok')
        assert.equal(out.initialLocked, true)
        assert.equal(out.staleLockCleared, true)
        assert.equal(out.committed, true)
        assert.equal(out.duplicate, false)
      } else if (step === 'mid-record-write') {
        assert.equal(out.initialStatus, 'tornTail')
        assert.equal(out.initialLocked, true)
        assert.equal(out.staleLockCleared, true)
        assert.ok(out.droppedBytes > 0)
        assert.equal(out.committed, true)
        assert.equal(out.duplicate, false)
      } else if (step === 'after-record-write-before-fsync' || step === 'after-record-fsync-before-unlock') {
        // Full frame was written; after clearing stale lock, retry is idempotent.
        assert.equal(out.initialStatus, 'ok')
        assert.equal(out.initialLocked, true)
        assert.equal(out.staleLockCleared, true)
        assert.equal(out.committed, false)
        assert.equal(out.duplicate, true)
      } else if (step === 'after-unlock-before-ack') {
        assert.equal(out.initialStatus, 'ok')
        assert.equal(out.initialLocked, false)
        assert.equal(out.committed, false)
        assert.equal(out.duplicate, true)
      }
    }
  })
})

test('EG-15 deterministic replay: every prefix 0..headSequence across 40 seeded random multi-commit ledgers matches from-scratch recomputation bit-for-bit', async () => {
  const SEED = 20261223
  const rng = mulberry32(SEED)
  const shapes = ['standard', 'versioned', 'alternatives']

  await withTempDir(async (dir) => {
    let totalPrefixesChecked = 0
    for (let trial = 0; trial < 40; trial++) {
      const shape = shapes[trial % shapes.length]
      const baseline =
        shape === 'standard'
          ? makeStandardLab()
          : shape === 'versioned'
            ? makeVersionedLab()
            : makeAlternativesLab()
      const filePath = path.join(dir, `rand-${trial}.eglf`)
      const checkpointInterval = [1, 2, 3, 5, 64][trial % 5]
      const handle = await createLedgerFile(filePath, baseline, { checkpointInterval, shape })

      // Maintain an independent in-memory scratch ledger for exact comparison.
      let scratch = createHistoryLedger(baseline, { checkpointInterval, shape })
      const expectedByPrefix = [
        {
          sequence: 0,
          revision: 0,
          pointJson: JSON.stringify(reconstructAsOf(scratch, 0)),
        },
      ]

      const versions = new Map()
      const live = new Set()
      for (const n of baseline.nodes) {
        versions.set(n.id, n.version)
        live.add(n.id)
      }
      let nextExtra = 0
      let complete = true
      const commitCount = 3 + Math.floor(rng() * 8)

      for (let c = 1; c <= commitCount; c++) {
        const batchSize = 1 + Math.floor(rng() * 2)
        const batch = []

        for (let b = 0; b < batchSize; b++) {
          const roll = rng()
          const liveIds = [...live]
          const allIds = [...versions.keys()]
          const deletedIds = allIds.filter((id) => !live.has(id))

          let candidate = null
          if (roll < 0.28 && liveIds.length > 0 && complete) {
            const id = liveIds[Math.floor(rng() * liveIds.length)]
            const from = versions.get(id)
            if (from !== null) {
              const to = `${from}.${c}`
              candidate = { type: 'change', changes: [{ scope: 'lab', id, from, to }] }
            }
          } else if (roll < 0.44 && liveIds.length > 0 && complete) {
            const id = liveIds[Math.floor(rng() * liveIds.length)]
            const from = versions.get(id)
            if (from !== null) {
              candidate = { type: 'change', changes: [{ scope: 'lab', id, kind: 'delete', from }] }
            }
          } else if (roll < 0.58 && deletedIds.length > 0) {
            const id = deletedIds[Math.floor(rng() * deletedIds.length)]
            const kind = rng() < 0.6 ? 'restore' : 'reappear'
            const to = versions.get(id) ?? '1'
            candidate = { type: 'change', changes: [{ scope: 'lab', id, kind, to }] }
          } else if (roll < 0.7 && shape !== 'standard') {
            const derived = shape === 'versioned' ? ['plot', 'report'] : ['dash']
            const id = derived[Math.floor(rng() * derived.length)]
            if (live.has(id)) candidate = { type: 'reverify', id }
          } else if (roll < 0.8) {
            const newId = `n_${nextExtra++}`
            const node =
              shape === 'alternatives'
                ? { scope: 'lab', id: newId, version: '1', groups: [] }
                : { scope: 'lab', id: newId, version: '1', inputs: [] }
            candidate = { type: 'declare', nodes: [node] }
          } else if (roll < 0.9 && liveIds.length > 0) {
            const id = liveIds[Math.floor(rng() * liveIds.length)]
            candidate =
              shape === 'alternatives'
                ? { type: 'rewire', id, groups: [] }
                : { type: 'rewire', id, inputs: [] }
          } else {
            candidate = { type: 'coverage', complete: !complete }
          }

          if (candidate === null) continue
          try {
            const probe = appendHistory(scratch, [...batch, candidate])
            // Keep candidate if it applies cleanly!
            batch.push(candidate)
            const snap = reconstructAsOf(probe, probe.events.length).snapshot
            complete = snap.complete
            live.clear()
            for (const n of snap.nodes) {
              if (n.state === 'deleted') {
                versions.set(n.id, n.deletedFromVersion ?? null)
              } else {
                live.add(n.id)
                versions.set(n.id, n.version ?? null)
              }
            }
          } catch {
            // Skip randomly generated events that don't apply to current state.
          }
        }

        if (batch.length === 0) {
          const newId = `fallback_${nextExtra++}`
          const node =
            shape === 'alternatives'
              ? { scope: 'lab', id: newId, version: '1', groups: [] }
              : { scope: 'lab', id: newId, version: '1', inputs: [] }
          batch.push({ type: 'declare', nodes: [node] })
          live.add(newId)
          versions.set(newId, '1')
        }

        scratch = appendHistory(scratch, batch)
        const commitRes = await handle.append(batch, {
          expectedSequence: c - 1,
          commitId: `t${trial}-c${c}`,
        })
        assert.equal(commitRes.sequence, c)
        expectedByPrefix.push({
          sequence: c,
          revision: scratch.events.length,
          pointJson: JSON.stringify(reconstructAsOf(scratch, scratch.events.length)),
        })
      }

      // Optionally append a valid correction at the end on half the trials.
      if (trial % 2 === 0 && scratch.events.length >= 2) {
        const lastRev = scratch.events.length
        const corrEvent = { type: 'correction', corrects: lastRev, replacement: null, reason: 'void last' }
        try {
          scratch = appendHistory(scratch, [corrEvent])
          const nextSeq = expectedByPrefix.length
          await handle.append([corrEvent], { expectedSequence: nextSeq - 1, commitId: `t${trial}-corr` })
          expectedByPrefix.push({
            sequence: nextSeq,
            revision: scratch.events.length,
            pointJson: JSON.stringify(reconstructAsOf(scratch, scratch.events.length)),
          })
        } catch {
          // Only append when correction leaves a replayable history.
        }
      }

      // Reopen fresh from disk and compare EVERY prefix 0..headSequence bit-for-bit!
      const reopened = await openLedgerFile(filePath)
      for (const expected of expectedByPrefix) {
        const prefixState = await reopened.replayPrefix(expected.sequence)
        assert.equal(prefixState.sequence, expected.sequence)
        assert.equal(prefixState.revision, expected.revision)
        const actualPointJson = JSON.stringify(reconstructAsOf(prefixState.ledger, expected.revision))
        assert.equal(actualPointJson, expected.pointJson)
        totalPrefixesChecked++
      }

      // Also verify every revision as-recorded and as-corrected at the full head.
      const fullState = await reopened.load()
      assert.equal(JSON.stringify(fullState.ledger), JSON.stringify(scratch))
      for (let r = 0; r <= scratch.events.length; r++) {
        assert.equal(
          JSON.stringify(reconstructAsOf(fullState.ledger, r)),
          JSON.stringify(reconstructAsOf(scratch, r)),
        )
        assert.equal(
          JSON.stringify(reconstructAsOf(fullState.ledger, r, { knownAt: scratch.events.length })),
          JSON.stringify(reconstructAsOf(scratch, r, { knownAt: scratch.events.length })),
        )
      }
      assert.equal((await reopened.verify()).ok, true)
    }
    assert.ok(totalPrefixesChecked >= 200, `checked ${totalPrefixesChecked} prefixes`)
  })
})

test('EG-15 restore across restart: delete, restore, reappear, rewire, reverify and EG-14 evidence survive process restart', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'lifecycle.eglf')

    const phase1 = `
      import { createLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath] = process.argv.slice(1)
      const lab = {
        scope: 'lab',
        complete: true,
        nodes: [
          { scope: 'lab', id: 'data', version: '1', inputs: [] },
          { scope: 'lab', id: 'plot', version: '1', inputs: [{ id: 'data', consumedVersion: '1' }] },
          { scope: 'lab', id: 'report', version: '1', inputs: [{ id: 'plot', consumedVersion: '1' }] },
        ],
      }
      const h = await createLedgerFile(filePath, lab)
      await h.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'plot', kind: 'delete', from: '1' }] }],
        { expectedSequence: 0, commitId: 'del-plot' },
      )
      await h.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'plot', kind: 'restore', to: '1' }] }],
        { expectedSequence: 1, commitId: 'res-plot' },
      )
    `
    const phase2 = `
      import assert from 'node:assert/strict'
      import { reconstructAsOf, validateSnapshot } from ${JSON.stringify(pathToFileURL(path.join(ROOT_DIR, 'index.js')).href)}
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath] = process.argv.slice(1)
      const h = await openLedgerFile(filePath)
      const state = await h.load()
      assert.equal(state.sequence, 2)
      const p2 = reconstructAsOf(state.ledger, 2)
      // Restored plot still depends on data (EG-14b) and report still needs re-verification (EG-09).
      assert.deepEqual(p2.snapshot.nodes[1].inputs, [{ id: 'data', consumedVersion: '1' }])
      assert.deepEqual(p2.impact.approvalInvalidated, ['report'])
      const editReach = validateSnapshot(p2.snapshot, [{ scope: 'lab', id: 'data', from: '1', to: '2' }])
      assert.deepEqual(editReach.affected.map((a) => a.id).sort(), ['data', 'plot', 'report'])

      // Re-verify report, then move to incomplete manifest with EG-14 per-node evidence.
      await h.append([{ type: 'reverify', id: 'report' }], { expectedSequence: 2, commitId: 'rev-report' })
      await h.append(
        [{ type: 'coverage', complete: false, evidence: [{ id: 'data', evidence: 'observed' }, { id: 'plot', evidence: 'observed' }] }],
        { expectedSequence: 3, commitId: 'cov-ev' },
      )
      const finalState = await h.load()
      assert.equal(finalState.sequence, 4)
      assert.equal(reconstructAsOf(finalState.ledger, 4).snapshot.nodes[0].evidence, 'observed')
      assert.equal((await h.verify()).ok, true)
    `

    const r1 = await spawnInlineNode(phase1, [filePath])
    assert.equal(r1.code, 0, r1.stderr)
    const r2 = await spawnInlineNode(phase2, [filePath])
    assert.equal(r2.code, 0, r2.stderr)
  })
})

test('EG-15 trust boundary: fixed error messages never leak caller values; read-once accessor inputs; frozen inputs and prototype-key commitIds', async () => {
  await withTempDir(async (dir) => {
    const secrets = [
      'SECRET_DIR_TOKEN',
      'SECRET_FILE_NAME',
      'SECRET_COMMIT_ID',
      'SECRET_SCOPE_XYZ',
      'SECRET_NODE_999',
      'SECRET_OPT_KEY',
      'SECRET_VERSION_777',
    ]
    const secretPath = path.join(dir, 'SECRET_DIR_TOKEN', 'SECRET_FILE_NAME.eglf')
    const assertNoLeak = async (fn, expectedMessage) => {
      await assert.rejects(fn, (err) => {
        assert.equal(err.message, expectedMessage)
        for (const s of secrets) {
          assert.equal(err.message.includes(s), false, `error leaked ${s}`)
        }
        return true
      })
    }

    await assertNoLeak(() => openLedgerFile(''), 'invalid path')
    await assertNoLeak(() => openLedgerFile('foo\0bar'), 'invalid path')
    await assertNoLeak(() => openLedgerFile(dir), 'invalid path')
    await assertNoLeak(() => openLedgerFile(secretPath), 'ledger file not found')
    await assertNoLeak(() => createLedgerFile(secretPath, makeVersionedLab()), 'ledger io error')

    const filePath = path.join(dir, 'SECRET_FILE_NAME.eglf')
    await assertNoLeak(
      () => createLedgerFile(filePath, makeVersionedLab(), { SECRET_OPT_KEY: 1 }),
      'invalid options',
    )
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    await assertNoLeak(
      () => handle.append([], { expectedSequence: 0, commitId: 'SECRET_COMMIT_ID' }),
      'invalid event',
    )
    await assertNoLeak(
      () =>
        handle.append(
          [{ type: 'change', changes: [{ scope: 'SECRET_SCOPE_XYZ', id: 'SECRET_NODE_999', from: 'SECRET_VERSION_777', to: '2' }] }],
          { expectedSequence: 0, commitId: 'SECRET_COMMIT_ID' },
        ),
      'invalid change',
    )
    await assertNoLeak(
      () =>
        handle.append(
          [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
          { expectedSequence: 99, commitId: 'SECRET_COMMIT_ID' },
        ),
      'sequence conflict',
    )
    await assertNoLeak(() => handle.replayPrefix(99), 'invalid sequence')
    await assertNoLeak(() => handle.replayPrefix(-1), 'invalid sequence')
    await assertNoLeak(() => inspectLedgerFile(secretPath), 'ledger file not found')
    await assertNoLeak(() => recoverLedgerFile(filePath, { SECRET_OPT_KEY: true }), 'invalid options')
    await assertNoLeak(() => clearStaleLedgerLock(filePath, { SECRET_OPT_KEY: true }), 'invalid options')

    // Prototype-key commitIds and frozen inputs.
    const protoIds = ['__proto__', 'constructor', 'toString', 'hasOwnProperty']
    let seq = 0
    for (const cid of protoIds) {
      const frozenEvent = Object.freeze([
        Object.freeze({
          type: 'declare',
          nodes: Object.freeze([
            Object.freeze({ scope: 'lab', id: `p_${seq}`, version: '1', inputs: Object.freeze([]) }),
          ]),
        }),
      ])
      const frozenOpts = Object.freeze({ expectedSequence: seq, commitId: cid })
      const res = await handle.append(frozenEvent, frozenOpts)
      assert.equal(res.committed, true)
      assert.equal(res.commitId, cid)
      const dup = await handle.append(frozenEvent, frozenOpts)
      assert.equal(dup.duplicate, true)
      assert.equal(dup.commitId, cid)
      await assertNoLeak(
        () =>
          handle.append(
            [{ type: 'declare', nodes: [{ scope: 'lab', id: `other_${seq}`, version: '1', inputs: [] }] }],
            { expectedSequence: seq, commitId: cid },
          ),
        'commit conflict',
      )
      seq++
    }

    // Read-once accessor-property check on options and event properties.
    let expectedReads = 0
    let commitIdReads = 0
    let typeReads = 0
    const accessorOpts = {
      get expectedSequence() {
        expectedReads++
        return expectedReads === 1 ? seq : 999
      },
      get commitId() {
        commitIdReads++
        return commitIdReads === 1 ? 'once-cid' : 'smuggled-cid'
      },
    }
    const accessorEvent = {
      get type() {
        typeReads++
        return typeReads === 1 ? 'declare' : 'bogus'
      },
      nodes: [{ scope: 'lab', id: 'once_node', version: '1', inputs: [] }],
    }
    const onceRes = await handle.append([accessorEvent], accessorOpts)
    assert.equal(onceRes.committed, true)
    assert.equal(onceRes.commitId, 'once-cid')
    assert.equal(expectedReads, 1)
    assert.equal(commitIdReads, 1)
    assert.equal(typeReads, 1)
  })
})

test('EG-15 edge cases: already-open handle refuses torn tail on every method, same-process races, lock permissions, and malformed option boundaries', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'edges.eglf')
    const lockPath = `${filePath}.lock`

    // Observe lock file permissions while held during create.
    let observedLockMode = null
    if (process.platform !== 'win32') {
      const origFsync = fs.fsyncSync
      fs.fsyncSync = function (...args) {
        if (observedLockMode === null && fs.existsSync(lockPath)) {
          observedLockMode = fs.statSync(lockPath).mode & 0o777
        }
        return origFsync.apply(this, args)
      }
      try {
        await createLedgerFile(filePath, makeVersionedLab())
      } finally {
        fs.fsyncSync = origFsync
      }
      assert.equal(observedLockMode, 0o600)
    } else {
      await createLedgerFile(filePath, makeVersionedLab())
    }

    const handle = await openLedgerFile(filePath)

    // Malformed options, array-shaped records, sparse holes, and cyclic payloads.
    const arrayOpts = Object.assign([], { lockTimeoutMs: 100 })
    await assert.rejects(() => openLedgerFile(filePath, arrayOpts), { message: 'invalid options' })
    await assert.rejects(
      () => handle.append([{ type: 'reverify', id: 'plot' }], { commitId: '   ' }),
      { message: 'invalid options' },
    )
    await assert.rejects(
      () => handle.append([{ type: 'reverify', id: 'plot' }], { expectedSequence: -1 }),
      { message: 'invalid options' },
    )
    await assert.rejects(
      () => handle.append([{ type: 'reverify', id: 'plot' }], { expectedSequence: 1.5 }),
      { message: 'invalid options' },
    )
    // Sparse array hole
    const sparse = new Array(2)
    sparse[1] = { type: 'reverify', id: 'plot' }
    await assert.rejects(() => handle.append(sparse), { message: 'invalid event' })

    // Cyclic payload must fail cleanly without stack overflow.
    const cyclic = { type: 'change', changes: [] }
    cyclic.changes.push(cyclic)
    await assert.rejects(() => handle.append([cyclic]), { message: 'invalid event' })

    // Same-process concurrent race with same commitId and same content -> 1 committed, 1 duplicate.
    const ev = [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }]
    const [rA, rB] = await Promise.all([
      handle.append(ev, { expectedSequence: 0, commitId: 'same-cid' }),
      handle.append(ev, { expectedSequence: 0, commitId: 'same-cid' }),
    ])
    assert.deepEqual([rA.committed, rB.committed].sort(), [false, true])
    assert.deepEqual([rA.duplicate, rB.duplicate].sort(), [false, true])
    assert.equal(rA.sequence, 1)
    assert.equal(rB.sequence, 1)

    // Same-process concurrent race with different commitIds at same expectedSequence -> 1 wins, 1 conflicts.
    const outcomes = await Promise.allSettled([
      handle.append([{ type: 'declare', nodes: [{ scope: 'lab', id: 'sA', version: '1', inputs: [] }] }], {
        expectedSequence: 1,
        commitId: 'sp-A',
      }),
      handle.append([{ type: 'declare', nodes: [{ scope: 'lab', id: 'sB', version: '1', inputs: [] }] }], {
        expectedSequence: 1,
        commitId: 'sp-B',
      }),
    ])
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled')
    const rejected = outcomes.filter((o) => o.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.message, 'sequence conflict')

    // Introduce a torn tail while handle is already open: EVERY handle method refuses,
    // and append writes zero bytes.
    const fullSize = fs.statSync(filePath).size
    fs.truncateSync(filePath, fullSize - 10)
    const tornSize = fs.statSync(filePath).size
    await assert.rejects(() => handle.load(), { message: 'torn ledger tail' })
    await assert.rejects(() => handle.replayPrefix(0), { message: 'torn ledger tail' })
    await assert.rejects(() => handle.readRecords(), { message: 'torn ledger tail' })
    await assert.rejects(() => handle.verify(), { message: 'torn ledger tail' })
    await assert.rejects(
      () => handle.append([{ type: 'reverify', id: 'plot' }], { expectedSequence: 1 }),
      { message: 'torn ledger tail' },
    )
    assert.equal(fs.statSync(filePath).size, tornSize)

    // Active lock blocks recoverLedgerFile even with breakStaleLock: true.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: process.pid,
        token: 'active-test',
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    )
    await assert.rejects(
      () => recoverLedgerFile(filePath, { mode: 'truncate', breakStaleLock: true }),
      { message: 'lock active' },
    )
    await assert.rejects(
      () => recoverLedgerFile(filePath, { mode: 'truncate', breakStaleLock: false, lockTimeoutMs: 50 }),
      { message: 'ledger locked' },
    )
    fs.unlinkSync(lockPath)

    // Explicit truncate recovery restores clean state, and handle works again.
    const rec = await recoverLedgerFile(filePath, { mode: 'truncate' })
    assert.equal(rec.recovered, true)
    assert.equal(rec.sequence, 1)
    assert.equal((await handle.load()).sequence, 1)
  })
})
