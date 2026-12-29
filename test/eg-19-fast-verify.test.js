// EG-19: `verifyHistoryLedger` checks a ledger against an independent replay, in
// one pass over the events. Also pins the ledger-file digests, because that
// adapter now uses the canonical serializer of `src/digest.js`.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendHistory,
  computeLedgerDigest,
  createHistoryLedger,
  migrateHistoryLedger,
  reconstructAsOf,
  verifyHistoryLedger,
} from '../index.js'
import { createLedgerFile, openLedgerFile } from '../ledger-file.js'
import { _replayStats } from '../src/history.js'
import { replayLedger } from '../src/verify-ledger.js'

const S = 'lab'
const edge = (id, consumedVersion = '1', extra = {}) => ({ id, consumedVersion, ...extra })
const all = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((x) => (typeof x === 'string' ? edge(x) : x)) })
const any = (...inputs) => ({ mode: 'any-of', inputs: inputs.map((x) => (typeof x === 'string' ? edge(x) : x)) })
const alt = (id, groups = [], extra = {}) => ({ scope: S, id, version: '1', groups, ...extra })
const graph = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const upd = (id, from, to) => ({ scope: S, id, from: String(from), to: String(to) })
const ch = (...changes) => ({ type: 'change', changes })
const json = (x) => JSON.parse(JSON.stringify(x))

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// A 100-node release plan: ten sources, and items that each need two earlier ones.
function releasePlan(edits, { strict = false, everyCorrection = 0 } = {}) {
  const N = 100
  const random = mulberry32(20261229)
  const below = (n) => Math.floor(random() * n)
  const nodes = Array.from({ length: N }, (_, i) =>
    alt(`item-${i}`, i < 10 ? [] : [all(`item-${i - 1}`, `item-${below(i - 1)}`)]),
  )
  const version = new Array(N).fill(1)
  const events = []
  for (let e = 1; e <= edits; e++) {
    const target = e - 1 - below(20)
    if (everyCorrection > 0 && e % everyCorrection === 0 && events[target - 1]?.type === 'change') {
      events.push({ type: 'correction', corrects: target, replacement: { ...events[target - 1], label: 'relabelled' } })
    } else if (below(4) === 0) {
      events.push({ type: 'reverify', id: `item-${10 + below(N - 10)}` })
    } else {
      const i = below(N)
      events.push(ch(upd(`item-${i}`, version[i], ++version[i])))
    }
  }
  const base = createHistoryLedger(graph(nodes, strict ? { strictApprovals: true } : {}), { integrity: true })
  return appendHistory(base, events)
}

test('EG-19: 100 nodes and 10,000 edits verify within 10 seconds, applying each event once', () => {
  const ledger = releasePlan(10_000, { strict: true })
  const pins = { expectedDigest: computeLedgerDigest(ledger), expectedHead: 10_000 }
  const stored = json(ledger)
  _replayStats.eventsReplayed = 0
  const started = performance.now()
  const result = verifyHistoryLedger(stored, pins)
  const elapsed = performance.now() - started
  assert.deepEqual(result, { ok: true, checked: 20_001, mismatches: [], digest: pins.expectedDigest, integrityOk: true })
  // 0.4 applied about 100 million events here.
  assert.equal(_replayStats.eventsReplayed, 10_000)
  assert.ok(elapsed < 10_000, `took ${Math.round(elapsed)} ms`)

  stored.events[4_999].label = 'edited'
  const edited = verifyHistoryLedger(stored, pins)
  assert.equal(edited.ok, false)
  assert.equal(edited.integrityOk, false)
  assert.deepEqual(edited.mismatches, [])
})

test('EG-19: a correction costs the distance back to its target, not a replay from the baseline', () => {
  const edits = 2_000
  const ledger = json(releasePlan(edits, { everyCorrection: 20 }))
  const corrections = ledger.events.filter((e) => e.type === 'correction')
  assert.ok(corrections.length > 50)
  _replayStats.eventsReplayed = 0
  assert.equal(verifyHistoryLedger(ledger).ok, true)
  // Three passes, and per correction at most one mark spacing beyond its target.
  const bound = 3 * edits + corrections.length * 2 * (20 + Math.ceil(edits / 128))
  assert.ok(_replayStats.eventsReplayed <= bound, `${_replayStats.eventsReplayed} events, expected at most ${bound}`)
})

test('EG-19: the independent replay shares no state transition with the write paths and is browser-safe', () => {
  const source = readFileSync(new URL('../src/verify-ledger.js', import.meta.url), 'utf8')
  const imported = [...source.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(/g)].map((m) => m[1])
  assert.deepEqual(imported, ['./digest.js'])
  assert.doesNotMatch(source, /node:/)
})

test('EG-19: the independent replay gives hand-written states for corrections, compact events and strict approvals', () => {
  const baseline = graph([alt('page'), alt('notes'), alt('approval', [any('page', 'notes')])], { strictApprovals: true })
  const events = [
    ch(upd('page', 1, 2)),
    { type: 'reverify', id: 'approval', inputs: ['page'] },
    ch(upd('page', 2, 3)),
    { type: 'correction', corrects: 1, replacement: ch(upd('page', 1, 2), upd('notes', 1, 5)) },
    { type: 'correction', corrects: 3, replacement: null },
  ].map((e, i) => ({ revision: i + 1, ...e }))
  const replay = replayLedger({ shape: 'alternatives', baseline, events })
  const state = (page, notes, inputs) =>
    JSON.stringify({
      scope: S,
      complete: true,
      strictApprovals: true,
      nodes: [
        { scope: S, id: 'page', version: page, groups: [] },
        { scope: S, id: 'notes', version: notes, groups: [] },
        { scope: S, id: 'approval', version: '1', groups: [{ mode: 'any-of', inputs }] },
      ],
    })
  const lapsed = (id, v) => edge(id, v, { lapsed: true })
  const recorded = [
    state('1', '1', [edge('page'), edge('notes')]),
    state('2', '1', [lapsed('page', '1'), edge('notes')]),
    state('2', '1', [edge('page', '2'), edge('notes')]),
    state('3', '1', [lapsed('page', '2'), edge('notes')]),
    state('3', '5', [lapsed('page', '2'), lapsed('notes', '1')]),
    // Voiding revision 3 leaves the approval of page at 2 standing.
    state('2', '5', [edge('page', '2'), lapsed('notes', '1')]),
  ]
  const corrected = [
    recorded[0],
    state('2', '5', [lapsed('page', '1'), lapsed('notes', '1')]),
    recorded[5],
    recorded[5],
    recorded[5],
  ]
  for (let r = 0; r <= 5; r++) {
    assert.equal(replay.recorded(r), recorded[r], `recorded ${r}`)
    if (r < 5) assert.equal(replay.corrected(r), corrected[r], `corrected ${r}`)
  }
  assert.deepEqual(replay.recordedBy(), [
    { revision: 4, corrects: 1, voided: false },
    { revision: 5, corrects: 3, voided: true },
  ])
})

test('EG-19: a compact re-verification keeps what it approved when recorded, whatever is corrected before it', () => {
  // Revision 2 approved page at 2. Correcting revision 1 to version 3 must not
  // turn that into an approval of 3. The same for what a coverage event observed.
  const build = (middle, extra) =>
    replayLedger({
      shape: 'alternatives',
      baseline: graph([alt('page'), alt('approval', [all('page')])], extra),
      events: [ch(upd('page', 1, 2)), middle, { type: 'correction', corrects: 1, replacement: ch(upd('page', 1, 3)) }].map(
        (e, i) => ({ revision: i + 1, ...e }),
      ),
    })
  const read = (replay) => {
    for (let r = 0; r < 3; r++) replay.recorded(r)
    return JSON.parse(replay.recorded(3)).nodes
  }
  const [page, approval] = read(build({ type: 'reverify', id: 'approval' }))
  assert.equal(page.version, '3')
  assert.deepEqual(approval.groups[0].inputs, [edge('page', '2')])
  const seen = read(
    build({ type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] }, { complete: false }),
  )
  assert.equal(seen[0].version, '3')
  assert.equal('evidence' in seen[0], false)
})

test('EG-19: every read of seeded long histories in all shapes equals the independent replay', () => {
  for (const shape of ['standard', 'versioned', 'alternatives']) {
    for (let seed = 1; seed <= 6; seed++) {
      const ledger = randomHistory(shape, seed, 90)
      assert.ok(ledger.events.length > 64, `${shape} ${seed}`)
      const stored = json(ledger)
      const result = verifyHistoryLedger(stored)
      assert.deepEqual(result, { ok: true, checked: 2 * ledger.events.length + 1, mismatches: [] }, `${shape} ${seed}`)
      const replay = replayLedger(stored)
      const head = stored.events.length
      for (let r = 0; r <= head; r++) {
        assert.equal(replay.recorded(r), JSON.stringify(reconstructAsOf(ledger, r).snapshot))
        assert.equal(replay.corrected(r), JSON.stringify(reconstructAsOf(ledger, r, { knownAt: head }).snapshot))
      }
    }
  }
})

function randomHistory(shape, seed, length) {
  const random = mulberry32(seed * 7919)
  const below = (n) => Math.floor(random() * n)
  const pick = (list) => list[below(list.length)]
  const ids = ['a', 'b', 'c', 'd', '__proto__']
  const deps = (from) => {
    const names = from.filter(() => below(2) === 0)
    if (shape === 'standard') return { inputs: names }
    if (shape === 'versioned') return { inputs: names.map((id) => edge(id)) }
    return { groups: names.length === 0 ? [] : [below(2) === 0 ? all(...names) : any(...names)] }
  }
  let ledger = createHistoryLedger(
    {
      scope: S,
      complete: false,
      ...(seed % 2 === 0 ? { strictApprovals: true } : {}),
      nodes: ids.map((id, i) => ({ scope: S, id, version: '1', ...deps(ids.slice(0, i)) })),
    },
    { shape, checkpointInterval: 7 },
  )
  let next = 2
  for (let attempts = 0; ledger.events.length < length && attempts < 40 * length; attempts++) {
    const head = ledger.events.length
    const { nodes } = reconstructAsOf(ledger, head).snapshot
    const node = pick(nodes)
    const { id } = node
    const change = (fields) => ch({ scope: S, id, ...fields })
    let event
    if (node.state === 'deleted') event = change({ kind: pick(['restore', 'reappear']), to: node.deletedFromVersion ?? '1' })
    else if (node.version === null) event = change({ kind: 'regainVisibility', to: pick(['1', '2']) })
    else {
      const corrects = 1 + below(Math.max(1, head))
      event = pick([
        () => change({ from: node.version, to: String(below(3) === 0 ? 1 : next++) }),
        () => change({ kind: 'delete', from: node.version, evidence: 'confirmedAbsent' }),
        () => change({ kind: 'loseVisibility', from: node.version }),
        () => ({ type: 'reverify', id }),
        () => ({ type: 'rewire', id, ...deps(nodes.map((n) => n.id).filter((other) => other !== id)) }),
        () => ({ type: 'coverage', complete: false, evidence: [{ id, evidence: 'observed' }] }),
        () => ({ type: 'declare', nodes: [{ scope: S, id: `new-${head}`, version: '1', ...deps([id]) }] }),
        () => ({ type: 'correction', corrects, replacement: pick([null, { type: 'reverify', id }]) }),
      ])()
    }
    try {
      ledger = appendHistory(ledger, [event])
    } catch {
      // Not every random event applies to the state before it.
    }
  }
  return ledger
}

test('EG-19: a long history that was migrated from 0.2 verifies, and so does what is appended to it', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8'))
  for (const { ledger } of Object.values(cases)) {
    let migrated = migrateHistoryLedger(ledger)
    const { snapshot } = reconstructAsOf(migrated, migrated.events.length)
    const live = snapshot.nodes.find((n) => n.state !== 'deleted' && n.version !== null)
    const events = Array.from({ length: 70 }, (_, i) =>
      ch({ scope: live.scope, id: live.id, from: i === 0 ? live.version : `later-${i}`, to: `later-${i + 1}` }),
    )
    migrated = appendHistory(migrated, events)
    const result = verifyHistoryLedger(json(migrated))
    assert.deepEqual(result, { ok: true, checked: 2 * migrated.events.length + 1, mismatches: [] })
  }
})

test('EG-19: a long altered history that no longer replays is refused with a fixed error', () => {
  const ledger = releasePlan(200, { everyCorrection: 20 })
  const alterations = [
    (l) => (l.events[150] = { revision: 151, ...ch(upd('item-3', 'never', 'x')) }),
    (l) => (l.events[150] = { revision: 151, type: 'reverify', id: 'missing-item' }),
    (l) => (l.events[150] = { revision: 151, type: 'rewire', id: 'item-3', groups: [all('missing-item')] }),
    (l) => (l.events[150] = { revision: 151, type: 'declare', nodes: [alt('item-3')] }),
    (l) => {
      const { id } = l.events.find((e) => e.type === 'change').changes[0]
      l.baseline.nodes.find((n) => n.id === id).version = 'other'
    },
    (l) => l.baseline.nodes.push(alt('item-0')),
  ]
  for (const [i, alter] of alterations.entries()) {
    const bad = json(ledger)
    alter(bad)
    assert.throws(() => verifyHistoryLedger(bad), { message: 'invalid ledger' }, `alteration ${i}`)
    assert.throws(() => replayLedger(bad).recorded(200), { message: 'invalid ledger' }, `alteration ${i}`)
  }
})

test('EG-19: verification reads a caller ledger without changing it', () => {
  const stored = json(releasePlan(120, { everyCorrection: 15 }))
  const before = JSON.stringify(stored)
  const freeze = (x) => {
    if (x !== null && typeof x === 'object') Object.values(Object.freeze(x)).forEach(freeze)
    return x
  }
  assert.equal(verifyHistoryLedger(freeze(stored)).ok, true)
  assert.equal(JSON.stringify(stored), before)
})

// One commit for each event type, with key orders, unicode, `__proto__` and
// repeated content.
const FILE_COMMITS = [
  [{ changes: [{ to: '2', from: '1', id: 'page', scope: S }], type: 'change', label: 'première édition 🚀' }],
  [{ type: 'reverify', inputs: ['page'], id: 'approval' }],
  [{ type: 'reverify', id: 'approval', approved: [{ consumedGeneration: 0, id: 'page', consumedVersion: '2' }] }],
  [{ type: 'declare', nodes: [{ version: '1', id: '__proto__', scope: S, groups: [], evidence: 'observed' }] }],
  [{ type: 'rewire', id: 'approval', groups: [{ inputs: [{ consumedVersion: '2', id: 'page' }], mode: 'any-of' }] }],
  [{ type: 'coverage', evidence: [{ evidence: 'observed', id: 'page' }], complete: false, preserveConfirmedAbsences: true }],
  [ch({ scope: S, id: 'page', kind: 'delete', from: '2', tombstoneAt: 'spring', evidence: 'confirmedAbsent' })],
  [ch({ scope: S, id: 'page', kind: 'restore', to: '2' })],
  [
    { type: 'correction', corrects: 1, reason: 'typo', replacement: ch({ to: '2', scope: S, from: '1', id: 'page' }) },
    { type: 'correction', corrects: 3, replacement: null },
  ],
]
// Written by the 0.4 adapter at 80a0eb5, before the two serializers were unified.
const FILE_SHA256 = 'e99f797f384c9462f528b2ea78353f37db96274b7e3a2a631b92888b60c0c593'
const CONTENT_HASHES = [
  '0ea2b7d99b9c063b346bfd3e322195ea00bb9383e790c3cd8959a9ca97b05d20',
  '6354526b69546695fc20af8fe9c4aaed131ac6ee748f6ed6192af701f97258cc',
  'f26dec63ad586d6de6ea21dd890a7ea0b836e15afd4ab9fa0aab959251bc0704',
  'b6e87e7197228177bd30534fd4ef390b05b0ccbfdd60788c6cdffcea4ca27a38',
  '239482a2d79e3b67bf078c23a389b066e73567b81308518bd74e703980f86ffa',
  '50bc74030118fff89748171e191b7646f3aff4976ee0e38e238edc4d5afad500',
  '31db8c53bd66a632a8c5b44f4d23f8b797e5e1f1d12f5dd7deba5125586b72d6',
  '8c01ce959e717cb09dbfa1c32e5cae7abf79d33248507bd79e7df78c0cbba2a1',
  'ac40ea1aee6633af19a2f8852fa2165f87e049c68b747c81dfa70f8444b3b787',
]

async function writePinnedFile(create, filePath) {
  const handle = await create(filePath, graph([alt('page'), alt('approval', [all('page')])], { complete: false }))
  for (let i = 0; i < FILE_COMMITS.length; i++) {
    await handle.append(FILE_COMMITS[i], { expectedSequence: i, commitId: `commit-${i + 1}` })
  }
  return readFileSync(filePath)
}

test('EG-19 (5.3): ledger files are byte-for-byte what 0.4 wrote, for every event type', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eg-19-'))
  try {
    const filePath = join(dir, 'pinned.eglf')
    const bytes = await writePinnedFile(createLedgerFile, filePath)
    const hashes = [...bytes.toString('latin1').matchAll(/"contentHash":"([0-9a-f]{64})"/g)].map((m) => m[1])
    assert.deepEqual(hashes, CONTENT_HASHES)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), FILE_SHA256)
    const reopened = await openLedgerFile(filePath)
    assert.equal((await reopened.verify()).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('EG-19: restore or reappear that would reach Number.MAX_SAFE_INTEGER is rejected independently', () => {
  const maxAllowed = Number.MAX_SAFE_INTEGER - 1
  for (const kind of ['restore', 'reappear']) {
    for (const [label, nodes] of [
      ['node generation', [alt('page', [], { generation: maxAllowed })]],
      ['live edge consumedGeneration', [alt('page'), alt('consumer', [all(edge('page', '1', { consumedGeneration: maxAllowed }))])]],
      [
        'former edge consumedGeneration',
        [
          alt('page'),
          {
            scope: S,
            id: 'gone',
            state: 'deleted',
            deletedFromVersion: '1',
            groups: [],
            formerGroups: [all(edge('page', '1', { consumedGeneration: maxAllowed }))],
          },
        ],
      ],
    ]) {
      const base = createHistoryLedger(graph(nodes))
      const crafted = json(base)
      crafted.events = [
        { revision: 1, ...ch({ scope: S, id: 'page', kind: 'delete', from: '1' }) },
        { revision: 2, ...ch({ scope: S, id: 'page', kind, to: '1' }) },
      ]
      assert.throws(() => replayLedger(crafted).recorded(2), { message: 'invalid ledger' }, `${kind} (${label})`)
      assert.throws(() => verifyHistoryLedger(crafted), { message: 'invalid ledger' }, `${kind} (${label})`)
    }
  }
})

test('adjacent corrections still compare growing correction prefixes', t => {
  const totals = []
  for (const count of [1, 2, 3, 4, 5, 8, 10, 20, 40, 80, 160]) {
    const events = []
    for (let i = 1; i <= count; i++) {
      const change = ch(upd('a', i, i + 1))
      events.push(change, { type: 'correction', corrects: events.length + 1, replacement: change })
    }
    const ledger = appendHistory(createHistoryLedger(graph([alt('a')])), events)
    let records = 0
    const stringify = JSON.stringify
    try {
      JSON.stringify = (value, ...args) => {
        if (Array.isArray(value) && typeof value[0]?.voided === 'boolean') records += value.length
        return stringify(value, ...args)
      }
      assert.ok(verifyHistoryLedger(ledger).ok)
    } finally {
      JSON.stringify = stringify
    }
    totals.push(records)
  }
  t.diagnostic(JSON.stringify(totals))
  const doc = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8')
  if (totals.at(-1) >= 3 * totals.at(-2)) assert.doesNotMatch(doc, /Only repeated long rewinds/)
})
