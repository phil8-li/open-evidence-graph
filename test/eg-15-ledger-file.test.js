import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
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
      const realFilePath = fs.realpathSync(filePath)
      const lockPath = realFilePath + '.lock'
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
        } else if (armed && p === realFilePath && flags === 'r+') {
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
      import fs from 'node:fs'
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

      const ledgerIno = fs.statSync(filePath).ino
      let ledgerFsyncsOnRetry = 0
      const origFsync = fs.fsyncSync
      fs.fsyncSync = function (fd) {
        const res = origFsync.apply(this, arguments)
        try {
          if (fs.fstatSync(fd).ino === ledgerIno) ledgerFsyncsOnRetry++
        } catch {
          // ignore
        }
        return res
      }

      const h = await openLedgerFile(filePath)
      let res
      try {
        res = await h.append(
          [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
          { expectedSequence: 0, commitId },
        )
      } finally {
        fs.fsyncSync = origFsync
      }
      const verified = await h.verify()
      console.log(JSON.stringify({
        initialStatus: info.status,
        initialLocked: info.locked,
        staleLockCleared,
        droppedBytes,
        ledgerFsyncsOnRetry,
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
      assert.ok(
        out.ledgerFsyncsOnRetry >= 1,
        `step=${step} must fsync the ledger file before acknowledging retry`,
      )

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

test('EG-15 R1-1 regression: two processes appending through symlink alias share one lock and lose zero commits; hard links are refused', async () => {
  await withTempDir(async (dir) => {
    const realFile = path.join(dir, 'ledger.eglf')
    const symlinkFile = path.join(dir, 'alias.eglf')
    const symlinkDir = path.join(dir, 'linked-dir')
    const subDir = path.join(dir, 'real-dir')
    fs.mkdirSync(subDir)
    const nestedReal = path.join(subDir, 'nested.eglf')
    fs.symlinkSync(subDir, symlinkDir)
    const nestedViaLink = path.join(symlinkDir, 'nested.eglf')

    await createLedgerFile(realFile, makeVersionedLab())
    fs.symlinkSync(realFile, symlinkFile)

    // createLedgerFile through a symlinked parent dir resolves to the canonical path
    // and refuses duplicate creation via the other path.
    await createLedgerFile(nestedViaLink, makeVersionedLab())
    await assert.rejects(() => createLedgerFile(nestedReal, makeVersionedLab()), {
      message: 'ledger file exists',
    })
    // Refuses creation on an existing symlink or dangling symlink.
    await assert.rejects(() => createLedgerFile(symlinkFile, makeVersionedLab()), {
      message: 'ledger file exists',
    })
    const dangling = path.join(dir, 'dangling.eglf')
    fs.symlinkSync(path.join(dir, 'nonexistent.eglf'), dangling)
    await assert.rejects(() => createLedgerFile(dangling, makeVersionedLab()), {
      message: 'ledger file exists',
    })

    // Two real processes append 30 commits each: one via real path, one via symlink.
    const worker = `
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, tag, countStr] = process.argv.slice(1)
      const count = Number(countStr)
      const h = await openLedgerFile(filePath, { lockTimeoutMs: 10000 })
      const acks = []
      for (let i = 0; i < count; i++) {
        const id = tag + '-' + i
        const res = await h.append(
          [{ type: 'declare', nodes: [{ scope: 'lab', id, version: '1', inputs: [] }] }],
          { commitId: id },
        )
        acks.push({ commitId: id, sequence: res.sequence, hash: res.hash })
      }
      console.log(JSON.stringify(acks))
    `
    const [w1, w2] = await Promise.all([
      spawnInlineNode(worker, [realFile, 'real', '30']),
      spawnInlineNode(worker, [symlinkFile, 'sym', '30']),
    ])
    assert.equal(w1.code, 0, w1.stderr)
    assert.equal(w2.code, 0, w2.stderr)
    const acks = [...JSON.parse(w1.stdout.trim()), ...JSON.parse(w2.stdout.trim())]
    assert.equal(acks.length, 60)
    const seqs = new Set(acks.map((a) => a.sequence))
    assert.equal(seqs.size, 60, 'every acknowledged commit must have a distinct sequence')

    const info = await inspectLedgerFile(symlinkFile)
    assert.equal(info.status, 'ok')
    assert.equal(info.sequence, 60)
    const hSym = await openLedgerFile(symlinkFile)
    const records = await hSym.readRecords()
    const recordHashes = new Set(records.map((r) => r.checksum))
    for (const ack of acks) {
      assert.equal(recordHashes.has(ack.hash), true, `acknowledged commit ${ack.commitId} missing`)
    }
    assert.equal((await hSym.verify()).ok, true)

    // clearStaleLedgerLock and recoverLedgerFile through symlink act on the canonical lock/file.
    const deadSymPid = spawnSync(process.execPath, ['-e', '0']).pid
    const canonicalReal = fs.realpathSync(realFile)
    fs.writeFileSync(
      `${canonicalReal}.lock`,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: deadSymPid,
        token: 'dead-sym',
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    )
    const inspectedViaSym = await inspectLedgerFile(symlinkFile)
    assert.equal(inspectedViaSym.locked, true)
    assert.equal(inspectedViaSym.lockStale, true)
    const clearedViaSym = await clearStaleLedgerLock(symlinkFile)
    assert.equal(clearedViaSym.cleared, true)
    assert.equal(fs.existsSync(`${canonicalReal}.lock`), false)

    // Hard link refusal: once nlink > 1, every entry point and handle method refuses with 'invalid path'.
    const hardLink = path.join(dir, 'hardlink.eglf')
    fs.linkSync(realFile, hardLink)
    const sizeBeforeHardlink = fs.statSync(realFile).size
    await assert.rejects(() => openLedgerFile(realFile), { message: 'invalid path' })
    await assert.rejects(() => openLedgerFile(hardLink), { message: 'invalid path' })
    await assert.rejects(() => inspectLedgerFile(realFile), { message: 'invalid path' })
    await assert.rejects(() => inspectLedgerFile(hardLink), { message: 'invalid path' })
    await assert.rejects(() => recoverLedgerFile(realFile, { mode: 'truncate' }), {
      message: 'invalid path',
    })
    await assert.rejects(() => recoverLedgerFile(hardLink, { mode: 'ignore' }), {
      message: 'invalid path',
    })
    await assert.rejects(() => clearStaleLedgerLock(hardLink), { message: 'invalid path' })
    await assert.rejects(() => hSym.load(), { message: 'invalid path' })
    await assert.rejects(() => hSym.readRecords(), { message: 'invalid path' })
    await assert.rejects(() => hSym.replayPrefix(0), { message: 'invalid path' })
    await assert.rejects(() => hSym.verify(), { message: 'invalid path' })
    await assert.rejects(
      () =>
        hSym.append([{ type: 'declare', nodes: [{ scope: 'lab', id: 'hl-x', version: '1', inputs: [] }] }], {
          commitId: 'hl-c',
        }),
      { message: 'invalid path' },
    )
    assert.equal(fs.statSync(realFile).size, sizeBeforeHardlink)

    // Removing the hard link restores normal operation.
    fs.unlinkSync(hardLink)
    assert.equal((await hSym.load()).sequence, 60)
  })
})

test('EG-15 R1-2 regression: duplicate commit retry always fsyncs the ledger descriptor before acknowledging', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'dup-fsync.eglf')
    const handle = await createLedgerFile(filePath, makeVersionedLab())
    const ledgerIno = fs.statSync(filePath).ino
    const ev = [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }]

    const origFsync = fs.fsyncSync
    let failCount = 2
    let successfulLedgerFsyncs = 0
    fs.fsyncSync = function (fd) {
      let isLedger = false
      try {
        isLedger = fs.fstatSync(fd).ino === ledgerIno
      } catch {
        isLedger = false
      }
      if (isLedger && failCount > 0) {
        failCount--
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      const res = origFsync.apply(this, arguments)
      if (isLedger) successfulLedgerFsyncs++
      return res
    }

    try {
      // Attempt 1: record written, fsync fails -> must reject with ledger io error.
      await assert.rejects(() => handle.append(ev, { expectedSequence: 0, commitId: 'c-sync' }), {
        message: 'ledger io error',
      })
      assert.equal(successfulLedgerFsyncs, 0)

      // Attempt 2: duplicate detected on disk, fsync STILL fails -> must still reject, never ack!
      await assert.rejects(() => handle.append(ev, { expectedSequence: 0, commitId: 'c-sync' }), {
        message: 'ledger io error',
      })
      assert.equal(successfulLedgerFsyncs, 0)

      // Attempt 3: duplicate detected, fsync succeeds -> acknowledged ONLY after successful fsync.
      const ack = await handle.append(ev, { expectedSequence: 0, commitId: 'c-sync' })
      assert.equal(ack.committed, false)
      assert.equal(ack.duplicate, true)
      assert.equal(ack.sequence, 1)
      assert.equal(successfulLedgerFsyncs, 1)
    } finally {
      fs.fsyncSync = origFsync
    }
  })
})

test('EG-15 R1-3 regression: contiguous byte loss inside earlier record N-1 is always corrupt (never tornTail) and recovery never drops intact record N', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'splice.eglf')
    const handle = await createLedgerFile(filePath, makeVersionedLab())
    await handle.append(
      [
        {
          type: 'declare',
          nodes: [{ scope: 'lab', id: 'big', version: '1', inputs: [] }],
          label: 'x'.repeat(1200),
        },
      ],
      { expectedSequence: 0, commitId: 'c1' },
    )
    await handle.append(
      [{ type: 'declare', nodes: [{ scope: 'lab', id: 'small', version: '1', inputs: [] }] }],
      { expectedSequence: 1, commitId: 'c2' },
    )
    const records = await handle.readRecords()
    const fullBytes = fs.readFileSync(filePath)
    const rec1 = records[1]
    const rec2Frame = fullBytes.subarray(records[2].offset)

    // Remove contiguous runs of EVERY length 1..rec1.byteLength from inside record 1
    // (both mid-payload and from the start of record 1's payload).
    const spliceStart = rec1.offset + 200
    const maxMidDelete = rec1.offset + rec1.byteLength - spliceStart
    for (let delLen = 1; delLen <= maxMidDelete; delLen++) {
      const damaged = Buffer.concat([
        fullBytes.subarray(0, spliceStart),
        fullBytes.subarray(spliceStart + delLen),
      ])
      fs.writeFileSync(filePath, damaged)
      const info = await inspectLedgerFile(filePath)
      assert.equal(
        info.status,
        'corrupt',
        `deleting ${delLen} bytes inside record 1 must be corrupt, got ${info.status}`,
      )
    }

    // Representative case where remaining < rec1.frameLength and intact record 2 follows:
    // recoverLedgerFile must refuse and leave the file (including intact record 2) untouched.
    const bigDelete = Math.min(maxMidDelete, rec2Frame.length + 100)
    const spliced = Buffer.concat([
      fullBytes.subarray(0, spliceStart),
      fullBytes.subarray(spliceStart + bigDelete),
    ])
    fs.writeFileSync(filePath, spliced)
    assert.equal(fs.readFileSync(filePath).includes(rec2Frame), true)
    await assert.rejects(() => openLedgerFile(filePath), { message: 'corrupt ledger file' })
    await assert.rejects(() => recoverLedgerFile(filePath, { mode: 'truncate' }), {
      message: 'corrupt ledger file',
    })
    await assert.rejects(() => recoverLedgerFile(filePath, { mode: 'ignore' }), {
      message: 'corrupt ledger file',
    })
    assert.deepEqual(fs.readFileSync(filePath), spliced)
    assert.equal(fs.readFileSync(filePath).includes(rec2Frame), true)

    // Even when record 2 is ALSO truncated after splicing record 1, raw control bytes
    // from record 2's header inside record 1's payload must report corrupt, not tornTail.
    const splicedAndTruncated = spliced.subarray(0, spliced.length - 50)
    fs.writeFileSync(filePath, splicedAndTruncated)
    assert.equal((await inspectLedgerFile(filePath)).status, 'corrupt')

    // Corrupting partial payload prefix, control byte, invalid UTF-8, or partial trailer byte
    // in a truncated final record must report corrupt, not tornTail.
    const tornInPayload = Buffer.from(fullBytes.subarray(0, records[2].offset + 80))
    tornInPayload[records[2].offset + 24] = 0x58 // 'X' instead of '{'
    fs.writeFileSync(filePath, tornInPayload)
    assert.equal((await inspectLedgerFile(filePath)).status, 'corrupt')

    // Raw control byte (valid UTF-8, after valid canonical JSON prefix, no later frame) must report corrupt.
    const tornControlByte = Buffer.from(fullBytes.subarray(0, records[2].offset + records[2].byteLength - 40))
    tornControlByte[tornControlByte.length - 1] = 0x07
    fs.writeFileSync(filePath, tornControlByte)
    assert.equal((await inspectLedgerFile(filePath)).status, 'corrupt')

    const tornBadTrailer = Buffer.from(fullBytes.subarray(0, fullBytes.length - 5))
    tornBadTrailer[tornBadTrailer.length - 1] ^= 0xff
    fs.writeFileSync(filePath, tornBadTrailer)
    assert.equal((await inspectLedgerFile(filePath)).status, 'corrupt')

    // Genuine torn tail with multi-byte UTF-8 characters cut at EVERY byte offset 1..frameLen-1
    // must still be detected as tornTail (not misclassified as corrupt).
    const utf8Path = path.join(dir, 'utf8-torn.eglf')
    const uh = await createLedgerFile(utf8Path, makeVersionedLab())
    await uh.append(
      [
        {
          type: 'declare',
          nodes: [{ scope: 'lab', id: 'u1', version: '1', inputs: [] }],
          label: '中文标题-αβγ-🔬',
        },
      ],
      { expectedSequence: 0, commitId: 'utf8-1' },
    )
    const uRecs = await uh.readRecords()
    const uFull = fs.readFileSync(utf8Path)
    const u0Len = uRecs[0].byteLength
    const u1Len = uRecs[1].byteLength
    for (let kept = 1; kept < u1Len; kept++) {
      fs.writeFileSync(utf8Path, uFull.subarray(0, u0Len + kept))
      const uInfo = await inspectLedgerFile(utf8Path)
      assert.equal(uInfo.status, 'tornTail', `UTF-8 record cut at ${kept}/${u1Len} must be tornTail`)
      assert.equal(uInfo.validBytes, u0Len)
    }

    // Zero-filled tail (EG15-R1-6 documented limit): reports corrupt; manual truncate to validBytes recovers.
    for (const zLen of [1, 24, 300]) {
      fs.writeFileSync(utf8Path, Buffer.concat([uFull, Buffer.alloc(zLen)]))
      const zInfo = await inspectLedgerFile(utf8Path)
      assert.equal(zInfo.status, 'corrupt')
      assert.equal(zInfo.reason, 'invalidHeader')
      assert.equal(zInfo.validBytes, uFull.length)
      assert.equal(zInfo.corruptOffset, uFull.length)
      await assert.rejects(() => recoverLedgerFile(utf8Path, { mode: 'truncate' }), {
        message: 'corrupt ledger file',
      })
      fs.truncateSync(utf8Path, zInfo.validBytes)
      assert.equal((await inspectLedgerFile(utf8Path)).status, 'ok')
    }
  })
})

test('EG-15 R1-4 / R2-3 regression: barrier-ordered two-cleaner race never deletes a live writer lock; append, recover, and displaced-lock restore all verify lock identity', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'cleaner-race.eglf')
    await createLedgerFile(filePath, makeVersionedLab())
    const realFile = fs.realpathSync(filePath)
    const lockPath = `${realFile}.lock`
    const recoverLockPath = `${realFile}.lock.recover`

    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid
    const writeLock = (p, pid, token) =>
      fs.writeFileSync(
        p,
        JSON.stringify({
          format: 'open-evidence-graph/ledger-lock@1',
          pid,
          token,
          createdAt: 0,
        }),
        { flag: 'wx', mode: 0o600 },
      )

    writeLock(lockPath, deadPid, 'dead-writer')

    // Barrier-ordered interleaving (zero sleeps, one exact outcome):
    // 1. Cleaner B acquires `.lock.recover`, inspects `dead-writer`, and pauses at `at-B-rename`.
    // 2. Cleaner A starts, tries `openSync(.lock.recover, 'wx')`, hits EEXIST, pauses at `at-A-blocked`.
    // 3. Test releases B; B finishes removing `dead-writer`, releases `.lock.recover`, and exits.
    // 4. Test places `LIVE-WRITER` at `.lock` while A is still held at `at-A-blocked`.
    // 5. Test releases A; A acquires `.lock.recover`, inspects `LIVE-WRITER`, and MUST throw `'lock active'`
    //    without touching `LIVE-WRITER`.
    const cleanerScript = `
      import fs from 'node:fs'
      import { clearStaleLedgerLock } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [role, filePath, realFile] = process.argv.slice(1)
      const wait = (p) => {
        const sab = new Int32Array(new SharedArrayBuffer(4))
        const deadline = Date.now() + 10000
        while (!fs.existsSync(p) && Date.now() < deadline) Atomics.wait(sab, 0, 0, 2)
      }
      const origRename = fs.renameSync
      const origOpen = fs.openSync
      let pausedB = false
      let pausedA = false
      fs.renameSync = function (src, dst) {
        if (role === 'B' && src === realFile + '.lock' && !pausedB) {
          pausedB = true
          fs.writeFileSync(realFile + '.at-B-rename', '')
          wait(realFile + '.go-B-rename')
        }
        return origRename.apply(this, arguments)
      }
      fs.openSync = function (p, flags) {
        try {
          return origOpen.apply(this, arguments)
        } catch (err) {
          if (role === 'A' && p === realFile + '.lock.recover' && flags === 'wx' && err && err.code === 'EEXIST' && !pausedA) {
            pausedA = true
            fs.writeFileSync(realFile + '.at-A-blocked', '')
            wait(realFile + '.go-A-retry')
          }
          throw err
        }
      }
      try {
        const res = await clearStaleLedgerLock(filePath)
        console.log(JSON.stringify({ ok: res }))
      } catch (err) {
        console.log(JSON.stringify({ err: err.message }))
      }
    `

    const waitAsync = async (p, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs
      while (!fs.existsSync(p)) {
        if (Date.now() >= deadline) throw new Error(`barrier timeout: ${path.basename(p)}`)
        await new Promise((r) => setTimeout(r, 3))
      }
    }

    const pB = spawnInlineNode(cleanerScript, ['B', filePath, realFile])
    await waitAsync(`${realFile}.at-B-rename`)
    const pA = spawnInlineNode(cleanerScript, ['A', filePath, realFile])
    await waitAsync(`${realFile}.at-A-blocked`)

    // Release B and wait for B to completely finish while A is held at its barrier.
    fs.writeFileSync(`${realFile}.go-B-rename`, '')
    const resB = await pB
    assert.equal(resB.code, 0, resB.stderr)
    const outB = JSON.parse(resB.stdout.trim())
    assert.equal(outB.ok?.cleared, true)
    assert.equal(outB.ok?.reason, 'deadProcess')
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(recoverLockPath), false)

    // Place LIVE-WRITER deterministically BEFORE releasing A.
    writeLock(lockPath, process.pid, 'LIVE-WRITER')
    fs.writeFileSync(`${realFile}.go-A-retry`, '')

    const resA = await pA
    assert.equal(resA.code, 0, resA.stderr)
    const outA = JSON.parse(resA.stdout.trim())
    assert.equal(outA.err, 'lock active')
    assert.equal(fs.existsSync(lockPath), true, 'live writer lock must remain on disk')
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'LIVE-WRITER')
    fs.unlinkSync(lockPath)

    // Second check: safeRemoveInspectedLock re-verifies the moved lock's identity and restores
    // a displaced live lock if the path was replaced right before renameSync.
    writeLock(lockPath, deadPid, 'dead-before-swap')
    const origRename = fs.renameSync
    let swapped = false
    fs.renameSync = function (src, dst) {
      if (!swapped && src === lockPath) {
        swapped = true
        fs.unlinkSync(lockPath)
        writeLock(lockPath, process.pid, 'DISPLACED-LIVE-OWNER')
      }
      return origRename.apply(this, arguments)
    }
    try {
      await assert.rejects(() => clearStaleLedgerLock(filePath), { message: 'lock active' })
    } finally {
      fs.renameSync = origRename
    }
    assert.equal(swapped, true)
    assert.equal(fs.existsSync(lockPath), true, 'displaced live lock must be restored')
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'DISPLACED-LIVE-OWNER')
    fs.unlinkSync(lockPath)

    // Third check: append re-checks its own lock token right before writing, and
    // releaseLockFile never unlinks another owner's lock after a force-clear.
    const handle = await openLedgerFile(filePath)
    const sizeBefore = fs.statSync(realFile).size
    const origOpen = fs.openSync
    let hijacked = false
    fs.openSync = function (p, flags) {
      const fd = origOpen.apply(this, arguments)
      if (!hijacked && p === realFile && flags === 'r+') {
        hijacked = true
        fs.unlinkSync(lockPath)
        writeLock(lockPath, process.pid, 'NEW-OWNER-TOKEN')
      }
      return fd
    }
    try {
      await assert.rejects(
        () =>
          handle.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
            expectedSequence: 0,
            commitId: 'stalled-writer',
          }),
        { message: 'ledger locked' },
      )
    } finally {
      fs.openSync = origOpen
    }
    assert.equal(fs.statSync(realFile).size, sizeBefore)
    assert.equal(fs.existsSync(lockPath), true)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'NEW-OWNER-TOKEN')
    fs.unlinkSync(lockPath)

    // Fourth check (R2-3): recoverLedgerFile re-checks its own lock token immediately before
    // truncating a torn tail, leaving the file untouched and preserving the new owner's lock.
    await handle.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
      expectedSequence: 0,
      commitId: 'before-torn-recover',
    })
    const tornSize = fs.statSync(realFile).size - 12
    fs.truncateSync(realFile, tornSize)
    assert.equal((await inspectLedgerFile(filePath)).status, 'tornTail')

    let recoverHijacked = false
    fs.openSync = function (p, flags) {
      const fd = origOpen.apply(this, arguments)
      if (!recoverHijacked && p === realFile && flags === 'r+') {
        recoverHijacked = true
        fs.unlinkSync(lockPath)
        writeLock(lockPath, process.pid, 'NEW-RECOVER-OWNER')
      }
      return fd
    }
    try {
      await assert.rejects(() => recoverLedgerFile(filePath, { mode: 'truncate' }), {
        message: 'ledger locked',
      })
    } finally {
      fs.openSync = origOpen
    }
    assert.equal(recoverHijacked, true)
    assert.equal(fs.statSync(realFile).size, tornSize, 'torn file must NOT be truncated after losing lock')
    assert.equal(fs.existsSync(lockPath), true)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'NEW-RECOVER-OWNER')
    fs.unlinkSync(lockPath)
  })
})

test('EG-15 R1-5 regression: fsync order on create and recovery truncate, frame body integrity checks, release token check, and cleaner recovery-lock branches', async () => {
  await withTempDir(async (dir) => {
    // 1. Create must fsync the temp baseline file BEFORE linkSync, and fsync the parent dir AFTER linkSync.
    const createPath = path.join(dir, 'create-sync.eglf')
    const realDir = fs.realpathSync(dir)
    const createOps = []
    const origOpen = fs.openSync
    const origWrite = fs.writeSync
    const origFsync = fs.fsyncSync
    const origLink = fs.linkSync
    let tmpFd = null
    let dirFd = null

    fs.openSync = function (p, flags) {
      const fd = origOpen.apply(this, arguments)
      if (typeof p === 'string' && p.includes('.init.') && flags === 'wx') {
        tmpFd = fd
        createOps.push('open-tmp')
      } else if (p === realDir && flags === 'r') {
        dirFd = fd
        createOps.push('open-dir')
      }
      return fd
    }
    fs.writeSync = function (fd) {
      if (fd === tmpFd) createOps.push('write-tmp')
      return origWrite.apply(this, arguments)
    }
    fs.fsyncSync = function (fd) {
      if (fd === tmpFd) createOps.push('fsync-tmp')
      if (fd === dirFd) createOps.push('fsync-dir')
      return origFsync.apply(this, arguments)
    }
    fs.linkSync = function () {
      createOps.push('link')
      return origLink.apply(this, arguments)
    }
    try {
      await createLedgerFile(createPath, makeVersionedLab())
    } finally {
      fs.openSync = origOpen
      fs.writeSync = origWrite
      fs.fsyncSync = origFsync
      fs.linkSync = origLink
    }
    const writeTmpIdx = createOps.indexOf('write-tmp')
    const fsyncTmpIdx = createOps.indexOf('fsync-tmp')
    const linkIdx = createOps.indexOf('link')
    const fsyncDirIdx = createOps.indexOf('fsync-dir')
    assert.ok(writeTmpIdx >= 0 && fsyncTmpIdx > writeTmpIdx, `expected fsync-tmp after write-tmp: ${createOps}`)
    assert.ok(linkIdx > fsyncTmpIdx, `expected link after fsync-tmp: ${createOps}`)
    assert.ok(fsyncDirIdx > linkIdx, `expected fsync-dir after link: ${createOps}`)

    // 2. Recovery truncate must call fsyncSync on the ledger fd AFTER ftruncateSync.
    const recPath = path.join(dir, 'rec-sync.eglf')
    const rh = await createLedgerFile(recPath, makeVersionedLab())
    await rh.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
      expectedSequence: 0,
      commitId: 'r1',
    })
    fs.truncateSync(recPath, fs.statSync(recPath).size - 10)
    const recIno = fs.statSync(recPath).ino
    const recOps = []
    const origTrunc = fs.ftruncateSync
    fs.ftruncateSync = function (fd) {
      if (fs.fstatSync(fd).ino === recIno) recOps.push('ftruncate')
      return origTrunc.apply(this, arguments)
    }
    fs.fsyncSync = function (fd) {
      const res = origFsync.apply(this, arguments)
      try {
        if (fs.fstatSync(fd).ino === recIno) recOps.push('fsync')
      } catch {
        // ignore
      }
      return res
    }
    try {
      const rec = await recoverLedgerFile(recPath, { mode: 'truncate' })
      assert.equal(rec.recovered, true)
    } finally {
      fs.ftruncateSync = origTrunc
      fs.fsyncSync = origFsync
    }
    assert.deepEqual(recOps, ['ftruncate', 'fsync'])

    // 3. Checksum-valid frames with tampered body.sequence, contentHash, fromRevision, toRevision.
    const tamperPath = path.join(dir, 'tamper-body.eglf')
    const th = await createLedgerFile(tamperPath, makeVersionedLab())
    await th.append([{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }], {
      expectedSequence: 0,
      commitId: 't1',
    })
    const tRecs = await th.readRecords()
    const tFull = fs.readFileSync(tamperPath)
    const r0Bytes = tFull.subarray(0, tRecs[0].byteLength)
    const validBody1 = JSON.parse(
      tFull.subarray(tRecs[1].offset + 24, tRecs[1].offset + 24 + tRecs[1].payloadLength).toString('utf8'),
    )

    // 3a. body.sequence mismatch (header sequence = 1, body.sequence = 99)
    fs.writeFileSync(
      tamperPath,
      Buffer.concat([r0Bytes, buildRawFrame(1, { ...validBody1, sequence: 99 }).frame]),
    )
    let tInfo = await inspectLedgerFile(tamperPath)
    assert.equal(tInfo.status, 'corrupt')
    assert.equal(tInfo.reason, 'sequenceMismatch')

    // 3b. body.contentHash mismatch (valid 64-hex string, wrong hash)
    fs.writeFileSync(
      tamperPath,
      Buffer.concat([r0Bytes, buildRawFrame(1, { ...validBody1, contentHash: 'a'.repeat(64) }).frame]),
    )
    tInfo = await inspectLedgerFile(tamperPath)
    assert.equal(tInfo.status, 'corrupt')
    assert.equal(tInfo.reason, 'checksumMismatch')

    // 3c. body.fromRevision mismatch
    fs.writeFileSync(
      tamperPath,
      Buffer.concat([r0Bytes, buildRawFrame(1, { ...validBody1, fromRevision: 2 }).frame]),
    )
    tInfo = await inspectLedgerFile(tamperPath)
    assert.equal(tInfo.status, 'corrupt')
    assert.equal(tInfo.reason, 'invalidPayload')

    // 3d. body.toRevision mismatch
    fs.writeFileSync(
      tamperPath,
      Buffer.concat([r0Bytes, buildRawFrame(1, { ...validBody1, toRevision: 5 }).frame]),
    )
    tInfo = await inspectLedgerFile(tamperPath)
    assert.equal(tInfo.status, 'corrupt')
    assert.equal(tInfo.reason, 'invalidPayload')

    // 3e. Corrupted header checksum on a 24-byte truncated commit header (no payload bytes yet).
    const hdrOnly = Buffer.from(tFull.subarray(0, tRecs[1].offset + 24))
    hdrOnly[tRecs[1].offset + 21] ^= 0x01
    fs.writeFileSync(tamperPath, hdrOnly)
    tInfo = await inspectLedgerFile(tamperPath)
    assert.equal(tInfo.status, 'corrupt')
    assert.equal(tInfo.reason, 'checksumMismatch')

    // 4. Cleaner recovery-lock branches:
    // 4a. Active recovery lock (live PID) blocks clearStaleLedgerLock with 'ledger locked'.
    const cleanerPath = path.join(dir, 'cleaner-branches.eglf')
    await createLedgerFile(cleanerPath, makeVersionedLab())
    const realCleaner = fs.realpathSync(cleanerPath)
    const cLock = `${realCleaner}.lock`
    const cRecoverLock = `${realCleaner}.lock.recover`
    const deadCleanerTestPid = spawnSync(process.execPath, ['-e', '0']).pid
    fs.writeFileSync(
      cLock,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: deadCleanerTestPid,
        token: 'dead-w',
        createdAt: 0,
      }),
      { mode: 0o600 },
    )
    fs.writeFileSync(
      cRecoverLock,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: process.pid,
        token: 'live-cleaner',
        createdAt: Date.now(),
      }),
      { mode: 0o600 },
    )
    await assert.rejects(() => clearStaleLedgerLock(cleanerPath), { message: 'ledger locked' })
    assert.equal(fs.existsSync(cLock), true, 'dead writer lock must stay when cleaner cannot acquire recovery lock')
    assert.equal(fs.existsSync(cRecoverLock), true, 'active recovery lock must remain untouched')

    // 4b. Dead recovery lock (dead PID) is NOT auto-reclaimed by default clearStaleLedgerLock
    // (preserving strict cleaner exclusivity), and IS cleared by explicit `clearRecoveryLock: true`.
    fs.writeFileSync(
      cRecoverLock,
      JSON.stringify({
        format: 'open-evidence-graph/ledger-lock@1',
        pid: deadCleanerTestPid,
        token: 'dead-cleaner',
        createdAt: 0,
      }),
      { mode: 0o600 },
    )
    await assert.rejects(() => clearStaleLedgerLock(cleanerPath), { message: 'ledger locked' })
    assert.equal(fs.existsSync(cLock), true)
    assert.equal(fs.existsSync(cRecoverLock), true)
    const cleared = await clearStaleLedgerLock(cleanerPath, { clearRecoveryLock: true })
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.reason, 'deadProcess')
    assert.equal(fs.existsSync(cLock), false)
    assert.equal(fs.existsSync(cRecoverLock), false)

    // 5. Release after force-clear during fsync (after commit succeeds) must NOT unlink new owner's lock.
    const relPath = path.join(dir, 'release-token.eglf')
    const relHandle = await createLedgerFile(relPath, makeVersionedLab())
    const realRel = fs.realpathSync(relPath)
    const relIno = fs.statSync(realRel).ino
    const relLock = `${realRel}.lock`
    let replacedDuringFsync = false
    fs.fsyncSync = function (fd) {
      const res = origFsync.apply(this, arguments)
      try {
        if (!replacedDuringFsync && fs.fstatSync(fd).ino === relIno) {
          replacedDuringFsync = true
          fs.unlinkSync(relLock)
          fs.writeFileSync(
            relLock,
            JSON.stringify({
              format: 'open-evidence-graph/ledger-lock@1',
              pid: process.pid,
              token: 'post-force-new-owner',
              createdAt: Date.now(),
            }),
            { mode: 0o600 },
          )
        }
      } catch {
        // ignore
      }
      return res
    }
    try {
      const committed = await relHandle.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
        { expectedSequence: 0, commitId: 'rel-1' },
      )
      assert.equal(committed.committed, true)
    } finally {
      fs.fsyncSync = origFsync
    }
    assert.equal(fs.existsSync(relLock), true, 'releaseLockFile must not delete a lock with another token')
    assert.equal(JSON.parse(fs.readFileSync(relLock, 'utf8')).token, 'post-force-new-owner')
    fs.unlinkSync(relLock)

    // 6. R1-7 migration conversion snippet: importing an in-memory history@2 ledger works when stripping `revision`.
    let memLedger = createHistoryLedger(makeVersionedLab(), { checkpointInterval: 4 })
    memLedger = appendHistory(memLedger, [
      { type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] },
      { type: 'reverify', id: 'plot' },
    ])
    const importedPath = path.join(dir, 'imported.eglf')
    const ih = await createLedgerFile(importedPath, memLedger.baseline, {
      shape: memLedger.shape,
      checkpointInterval: memLedger.checkpointInterval,
    })
    const stripped = memLedger.events.map(({ revision: _rev, ...event }) => event)
    await ih.append(stripped, { expectedSequence: 0, commitId: 'import-1' })
    const loaded = await ih.load()
    assert.deepEqual(loaded.ledger, memLedger)
  })
})

test('EG-15 R2-1 regression: createLedgerFile SIGKILL at every write step (including after-link nlink === 2) recovers cleanly, keeps refusing real hard links, and concurrent readers never see invalid path', async () => {
  await withTempDir(async (dir) => {
    const crashCreateScript = `
      import fs from 'node:fs'
      import { createLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [step, filePath] = process.argv.slice(1)
      const kill = () => process.kill(process.pid, 'SIGKILL')
      const origWrite = fs.writeSync
      const origLink = fs.linkSync
      const origUnlink = fs.unlinkSync
      fs.writeSync = function (fd, buf) {
        const r = origWrite.apply(this, arguments)
        if (step === 'after-baseline-write' && Buffer.isBuffer(buf) && buf.subarray(0, 4).toString('ascii') === 'EGLF') {
          kill()
        }
        return r
      }
      fs.linkSync = function () {
        if (step === 'before-link') kill()
        const r = origLink.apply(this, arguments)
        if (step === 'after-link') kill()
        return r
      }
      fs.unlinkSync = function (p) {
        const r = origUnlink.apply(this, arguments)
        if (step === 'after-tmp-unlink' && typeof p === 'string' && p.includes('.init.')) kill()
        return r
      }
      const baseline = {
        scope: 'lab',
        complete: true,
        nodes: [
          { scope: 'lab', id: 'data', version: '1', inputs: [] },
          { scope: 'lab', id: 'plot', version: '1', inputs: [{ id: 'data', consumedVersion: '1' }] },
        ],
      }
      await createLedgerFile(filePath, baseline)
    `

    // 1. Kill after-baseline-write and before-link: file absent, dead lock + orphan .init.*, clean recovery via clearStaleLedgerLock + createLedgerFile.
    for (const step of ['after-baseline-write', 'before-link']) {
      const sub = path.join(dir, step)
      fs.mkdirSync(sub)
      const filePath = path.join(sub, 'l.eglf')
      const child = await spawnInlineNode(crashCreateScript, [step, filePath])
      assert.equal(child.signal, 'SIGKILL')
      assert.equal(fs.existsSync(filePath), false)
      await assert.rejects(() => inspectLedgerFile(filePath), { message: 'ledger file not found' })
      const cleared = await clearStaleLedgerLock(filePath)
      assert.equal(cleared.cleared, true)
      assert.equal(cleared.reason, 'deadProcess')
      const created = await createLedgerFile(filePath, makeVersionedLab())
      const verified = await created.verify()
      assert.equal(verified.ok, true)
      // Orphan .init.* from the killed process was cleaned up under the writer lock.
      assert.equal(fs.readdirSync(sub).some((name) => name.includes('.init.')), false)
    }

    // 2. Kill after-link (nlink === 2 with sibling l.eglf.init.<hex>):
    //    (a) Recovery path via clearStaleLedgerLock + recoverLedgerFile finishes unlink and restores nlink === 1.
    {
      const sub = path.join(dir, 'after-link-recover')
      fs.mkdirSync(sub)
      const filePath = path.join(sub, 'l.eglf')
      const child = await spawnInlineNode(crashCreateScript, ['after-link', filePath])
      assert.equal(child.signal, 'SIGKILL')
      assert.equal(fs.statSync(filePath).nlink, 2)
      const initFiles = fs.readdirSync(sub).filter((n) => n.startsWith('l.eglf.init.'))
      assert.equal(initFiles.length, 1)

      // The .init.* temp file itself is still refused if opened directly as a ledger.
      await assert.rejects(() => openLedgerFile(path.join(sub, initFiles[0])), { message: 'invalid path' })

      const inspected = await inspectLedgerFile(filePath)
      assert.equal(inspected.status, 'ok')
      assert.equal(inspected.locked, true)
      assert.equal(inspected.lockStale, true)
      await assert.rejects(() => createLedgerFile(filePath, makeVersionedLab(), { lockTimeoutMs: 50 }), {
        message: 'ledger file exists',
      })

      const cleared = await clearStaleLedgerLock(filePath)
      assert.equal(cleared.cleared, true)
      assert.equal(cleared.reason, 'deadProcess')

      const rec = await recoverLedgerFile(filePath, { mode: 'truncate' })
      assert.equal(rec.recovered, false)
      assert.equal(fs.statSync(filePath).nlink, 1)
      assert.equal(fs.readdirSync(sub).some((n) => n.includes('.init.')), false)

      const h = await openLedgerFile(filePath)
      assert.equal((await h.verify()).ok, true)
    }

    //    (b) Direct clearStaleLedgerLock + openLedgerFile + append also finishes unlink under lock.
    {
      const sub = path.join(dir, 'after-link-append')
      fs.mkdirSync(sub)
      const filePath = path.join(sub, 'l.eglf')
      const child = await spawnInlineNode(crashCreateScript, ['after-link', filePath])
      assert.equal(child.signal, 'SIGKILL')
      assert.equal(fs.statSync(filePath).nlink, 2)

      // Adding a real 3rd hard link alongside .init.* must still be refused with invalid path.
      const extraLink = path.join(sub, 'alias.eglf')
      fs.linkSync(filePath, extraLink)
      await assert.rejects(() => inspectLedgerFile(filePath), { message: 'invalid path' })
      await assert.rejects(() => clearStaleLedgerLock(filePath), { message: 'invalid path' })
      fs.unlinkSync(extraLink)

      assert.equal((await clearStaleLedgerLock(filePath)).cleared, true)
      const h = await openLedgerFile(filePath)
      const committed = await h.append(
        [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
        { expectedSequence: 0, commitId: 'post-after-link' },
      )
      assert.equal(committed.committed, true)
      assert.equal(fs.statSync(filePath).nlink, 1)
      assert.equal(fs.readdirSync(sub).some((n) => n.includes('.init.')), false)
    }

    // 3. Kill after-tmp-unlink: nlink === 1, dead lock cleared cleanly, open + append work.
    {
      const sub = path.join(dir, 'after-tmp-unlink')
      fs.mkdirSync(sub)
      const filePath = path.join(sub, 'l.eglf')
      const child = await spawnInlineNode(crashCreateScript, ['after-tmp-unlink', filePath])
      assert.equal(child.signal, 'SIGKILL')
      assert.equal(fs.statSync(filePath).nlink, 1)
      assert.equal((await inspectLedgerFile(filePath)).status, 'ok')
      assert.equal((await clearStaleLedgerLock(filePath)).cleared, true)
      const h = await openLedgerFile(filePath)
      assert.equal((await h.verify()).ok, true)
    }

    // 4. Concurrent reader polling inspectLedgerFile during 25 creates never sees 'invalid path'.
    const normalCreateScript = `
      import { createLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath] = process.argv.slice(1)
      await createLedgerFile(filePath, {
        scope: 'lab',
        complete: true,
        nodes: [{ scope: 'lab', id: 'data', version: '1', inputs: [] }],
      })
    `
    const observed = new Set()
    const runOnePoll = async (i) => {
      const sub = path.join(dir, `poll-${i}`)
      fs.mkdirSync(sub)
      const filePath = path.join(sub, 'l.eglf')
      let done = false
      const childPromise = spawnInlineNode(normalCreateScript, [filePath]).then((res) => {
        done = true
        return res
      })
      while (!done) {
        try {
          const info = await inspectLedgerFile(filePath)
          observed.add(info.status)
        } catch (err) {
          observed.add(err.message)
        }
        await new Promise((r) => setImmediate(r))
      }
      const res = await childPromise
      assert.equal(res.code, 0, res.stderr)
    }
    for (let batch = 0; batch < 25; batch += 5) {
      await Promise.all([0, 1, 2, 3, 4].map((j) => runOnePoll(batch + j)))
    }
    assert.equal(observed.has('invalid path'), false, `unexpected transient error: ${[...observed]}`)
    for (const outcome of observed) {
      assert.ok(outcome === 'ledger file not found' || outcome === 'ok', `unexpected outcome: ${outcome}`)
    }
  })
})

test('EG-15 R2-2 regression: cleaners never auto-reclaim recovery lock (preventing orphan lock and lost commit), and explicit clearRecoveryLock / force handle dead and recycled cleaner PIDs safely', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'r2-2.eglf')
    await createLedgerFile(filePath, makeVersionedLab())
    const realFile = fs.realpathSync(filePath)
    const lockPath = `${realFile}.lock`
    const recoverLockPath = `${realFile}.lock.recover`
    const deadPid = spawnSync(process.execPath, ['-e', '0']).pid

    const writeLock = (p, pid, token) =>
      fs.writeFileSync(
        p,
        JSON.stringify({
          format: 'open-evidence-graph/ledger-lock@1',
          pid,
          token,
          createdAt: 0,
        }),
        { flag: 'wx', mode: 0o600 },
      )

    // (a) Dead writer + dead cleaner: two concurrent default cleaners BOTH refuse with 'ledger locked',
    //     neither moves `.lock.recover`, no orphan live recovery lock is left behind, and
    //     recoverLedgerFile({ breakStaleLock: true }) also refuses cleanly.
    writeLock(lockPath, deadPid, 'dead-writer')
    writeLock(recoverLockPath, deadPid, 'dead-cleaner')

    const cleanerChildScript = `
      import fs from 'node:fs'
      import { clearStaleLedgerLock } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, realFile] = process.argv.slice(1)
      let touchedRecoverRename = false
      const origRename = fs.renameSync
      fs.renameSync = function (src, dst) {
        if (src === realFile + '.lock.recover') touchedRecoverRename = true
        return origRename.apply(this, arguments)
      }
      try {
        const ok = await clearStaleLedgerLock(filePath)
        console.log(JSON.stringify({ ok, touchedRecoverRename }))
      } catch (err) {
        console.log(JSON.stringify({ err: err.message, touchedRecoverRename }))
      }
    `
    const [rA, rB] = await Promise.all([
      spawnInlineNode(cleanerChildScript, [filePath, realFile]),
      spawnInlineNode(cleanerChildScript, [filePath, realFile]),
    ])
    assert.equal(rA.code, 0, rA.stderr)
    assert.equal(rB.code, 0, rB.stderr)
    const oA = JSON.parse(rA.stdout.trim())
    const oB = JSON.parse(rB.stdout.trim())
    assert.equal(oA.err, 'ledger locked')
    assert.equal(oB.err, 'ledger locked')
    assert.equal(oA.touchedRecoverRename, false)
    assert.equal(oB.touchedRecoverRename, false)
    assert.equal(JSON.parse(fs.readFileSync(recoverLockPath, 'utf8')).token, 'dead-cleaner')
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'dead-writer')

    await assert.rejects(
      () => recoverLedgerFile(filePath, { breakStaleLock: true, lockTimeoutMs: 50 }),
      { message: 'ledger locked' },
    )

    // (b) Explicit clearRecoveryLock: true with dead recovery lock + LIVE writer lock clears
    //     only the dead recovery lock and refuses with 'lock active' leaving the live writer lock intact.
    fs.unlinkSync(lockPath)
    writeLock(lockPath, process.pid, 'LIVE-WRITER-PROTECTED')
    await assert.rejects(() => clearStaleLedgerLock(filePath, { clearRecoveryLock: true }), {
      message: 'lock active',
    })
    assert.equal(fs.existsSync(recoverLockPath), false)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'LIVE-WRITER-PROTECTED')

    // Live recovery lock refuses clearRecoveryLock: true with 'lock active'.
    writeLock(recoverLockPath, process.pid, 'LIVE-CLEANER')
    await assert.rejects(() => clearStaleLedgerLock(filePath, { clearRecoveryLock: true }), {
      message: 'lock active',
    })
    assert.equal(JSON.parse(fs.readFileSync(recoverLockPath, 'utf8')).token, 'LIVE-CLEANER')

    // (c) Recycled PID on BOTH writer lock and recovery lock: force: true clears both.
    const forcedBoth = await clearStaleLedgerLock(filePath, { force: true })
    assert.equal(forcedBoth.cleared, true)
    assert.equal(forcedBoth.reason, 'forced')
    assert.equal(forcedBoth.pid, process.pid)
    assert.equal(fs.existsSync(lockPath), false)
    assert.equal(fs.existsSync(recoverLockPath), false)

    // Lone leftover recovery lock (dead PID or recycled PID):
    writeLock(recoverLockPath, deadPid, 'lone-dead-cleaner')
    const clearedLone = await clearStaleLedgerLock(filePath, { clearRecoveryLock: true })
    assert.equal(clearedLone.cleared, true)
    assert.equal(clearedLone.reason, 'deadProcess')
    assert.equal(clearedLone.pid, deadPid)
    assert.equal(fs.existsSync(recoverLockPath), false)

    writeLock(recoverLockPath, process.pid, 'lone-recycled-cleaner')
    const forcedLone = await clearStaleLedgerLock(filePath, { force: true })
    assert.equal(forcedLone.cleared, true)
    assert.equal(forcedLone.reason, 'forced')
    assert.equal(forcedLone.pid, process.pid)
    assert.equal(fs.existsSync(recoverLockPath), false)

    // (d) Lost-commit prevention under two concurrent writers after explicit dead-cleaner recovery:
    //     Two writers racing at sequence 0 after clearRecoveryLock: true serialize cleanly;
    //     zero commits are lost or overwritten.
    writeLock(lockPath, deadPid, 'dw-lost')
    writeLock(recoverLockPath, deadPid, 'dc-lost')
    const recoveredLocks = await clearStaleLedgerLock(filePath, { clearRecoveryLock: true })
    assert.equal(recoveredLocks.cleared, true)

    const writerScript = `
      import { openLedgerFile } from ${JSON.stringify(LEDGER_MODULE_URL)}
      const [filePath, cid] = process.argv.slice(1)
      const h = await openLedgerFile(filePath)
      const res = await h.append(
        [{ type: 'declare', nodes: [{ scope: 'lab', id: cid, version: '1', inputs: [] }] }],
        { commitId: cid },
      )
      console.log(JSON.stringify({ committed: res.committed, sequence: res.sequence, cid }))
    `
    const [w1, w2] = await Promise.all([
      spawnInlineNode(writerScript, [filePath, 'W1']),
      spawnInlineNode(writerScript, [filePath, 'W2']),
    ])
    assert.equal(w1.code, 0, w1.stderr)
    assert.equal(w2.code, 0, w2.stderr)
    const o1 = JSON.parse(w1.stdout.trim())
    const o2 = JSON.parse(w2.stdout.trim())
    assert.deepEqual([o1.sequence, o2.sequence].sort(), [1, 2])
    const h = await openLedgerFile(filePath)
    const commitsOnDisk = (await h.readRecords()).map((r) => r.commitId)
    assert.equal(commitsOnDisk.length, 3)
    assert.deepEqual(commitsOnDisk.slice(1).sort(), ['W1', 'W2'])
    assert.equal((await h.verify()).ok, true)

    // Invalid clearRecoveryLock option type is refused with fixed error.
    await assert.rejects(() => clearStaleLedgerLock(filePath, { clearRecoveryLock: 'yes' }), {
      message: 'invalid options',
    })
  })
})

test('EG-15 R3-3 regression: an unrelated init temp never excuses a real hard link, create keeps a linked temp, and torn-tail recovery finishes an unfinished create', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(fs.realpathSync(dir), 'l.eglf')
    const temp = `${filePath}.init.${'0a'.repeat(12)}`
    const handle = await createLedgerFile(filePath, makeVersionedLab())

    // A hard link in another folder shares the ledger; the sibling temp is another file.
    const alias = path.join(dir, 'other', 'alias')
    fs.mkdirSync(path.dirname(alias))
    fs.linkSync(filePath, alias)
    fs.writeFileSync(temp, 'junk')
    for (const call of [
      () => inspectLedgerFile(filePath),
      () => openLedgerFile(filePath),
      () => recoverLedgerFile(filePath),
      () => clearStaleLedgerLock(filePath),
      () => handle.load(),
    ]) await assert.rejects(call, { message: 'invalid path' })
    assert.equal(fs.readFileSync(temp, 'utf8'), 'junk')
    fs.unlinkSync(alias)
    fs.unlinkSync(temp)

    // A create killed before its unlink, then a commit cut short: one recovery repairs both.
    fs.linkSync(filePath, temp)
    fs.appendFileSync(filePath, 'EGLF\0')
    const result = await recoverLedgerFile(filePath)
    assert.equal(result.recovered, true)
    assert.equal(result.droppedBytes, 5)
    assert.equal(fs.statSync(filePath).nlink, 1)
    assert.equal(fs.existsSync(temp), false)
    assert.equal((await inspectLedgerFile(filePath)).status, 'ok')

    // A temp name that something else also links is not an orphan of a killed create.
    const next = path.join(path.dirname(filePath), 'next.eglf')
    const linked = `${next}.init.${'0b'.repeat(12)}`
    const orphan = `${next}.init.${'0c'.repeat(12)}`
    fs.linkSync(filePath, linked)
    fs.writeFileSync(orphan, 'junk')
    await createLedgerFile(next, makeVersionedLab())
    assert.equal(fs.existsSync(linked), true)
    assert.equal(fs.existsSync(orphan), false)
  })
})
