// Independent review of EG-14b and EG-14, round 1. One group of tests per
// finding, each with the minimized case first and then the same mistake
// wherever else it could be made.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  appendHistory,
  applyChanges,
  applyDeletion,
  compareHistoryPoints,
  computeLedgerDigest,
  createHistoryLedger,
  evaluateAlternatives,
  explainImpact,
  impact,
  migrateHistoryLedger,
  migrateToTombstoneSnapshot,
  reconstructAsOf,
  replayCorrections,
  reverifyInputs,
  rewireInputs,
  validateSnapshot,
  verifyHistoryLedger,
} from '../index.js'
import { buildView, createSessionFromText } from '../demo/model.js'

const S = 'lab'
const V1 = 'open-evidence-graph/history@1'
const V2 = 'open-evidence-graph/history@2'
const edge = (id, extra) => ({ id, consumedVersion: '1', ...extra })
const all = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((i) => edge(i)) })
const std = (id, ...inputs) => ({ scope: S, id, version: '1', inputs })
const ver = (id, ...inputs) => ({ scope: S, id, version: '1', inputs: inputs.map((i) => edge(i)) })
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const tomb = (id, extra) => ({ scope: S, id, state: 'deleted', deletedFromVersion: '1', ...extra })
const whole = (...nodes) => ({ scope: S, complete: true, nodes })
const partial = (...nodes) => ({ scope: S, complete: false, nodes })
const upd = (id, from = '1', to = '2') => ({ scope: S, id, from, to })
const del = (id, extra) => ({ scope: S, id, kind: 'delete', from: '1', ...extra })
const back = (id, kind = 'restore', to = '1') => ({ scope: S, id, kind, to })
const json = (value) => JSON.parse(JSON.stringify(value))
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}

// ---------------------------------------------------------------------------
// R1-01
// ---------------------------------------------------------------------------

test('R1-01: marking a returned node as unresolved ends its `observed` evidence, so the migrated snapshot is valid', () => {
  const returned = { version: '1', generation: 1, restoration: 'restore', evidence: 'observed' }
  for (const complete of [false, true]) {
    for (const [deps, read] of [['inputs', validateSnapshot], ['groups', evaluateAlternatives]]) {
      const seen = { scope: S, id: 'src', version: '1', evidence: 'observed', [deps]: [] }
      const g = { scope: S, complete, nodes: [{ scope: S, id: 'plot', ...returned, [deps]: [] }, seen] }
      const { graph } = migrateToTombstoneSnapshot(g, { unresolvedRestorations: true })
      assert.deepEqual(graph.nodes, [
        { scope: S, id: 'plot', version: '1', generation: 1, restoration: 'restore', lineage: 'unresolved', [deps]: [] },
        seen, // a statement about another node stands
      ])
      assert.deepEqual(read(graph).unresolvedLineageNodes, ['plot'])
      assert.deepEqual(applyChanges(graph, []), graph)
      // Without the option nothing is marked and nothing is withdrawn.
      assert.deepEqual(migrateToTombstoneSnapshot(g).graph, g)
    }
  }
  const standard = migrateToTombstoneSnapshot(partial({ scope: S, id: 'plot', ...returned, inputs: [] }, std('user', 'plot')), {
    unresolvedRestorations: true,
  }).graph
  assert.deepEqual(impact(standard, []).unresolvedLineageNodes, ['plot'])
  assert.deepEqual(explainImpact(standard, []).roots, ['plot'])
})

// ---------------------------------------------------------------------------
// R1-02
// ---------------------------------------------------------------------------

test('R1-02: every API refuses a tombstone record that does not have the shape of the snapshot, even an empty one', () => {
  const RECORDS = {
    strings: { formerInputs: ['a'] },
    edges: { formerInputs: [edge('a')] },
    groups: { formerGroups: [all('a')] },
    noInputs: { formerInputs: [] },
    noGroups: { formerGroups: [] },
  }
  const SHAPES = {
    standard: { nodes: [std('a'), std('c', 'b')], fits: ['strings', 'noInputs'], read: [impact, explainImpact] },
    versioned: { nodes: [ver('a'), ver('c', 'b')], fits: ['edges', 'noInputs'], read: [validateSnapshot] },
    alternatives: { nodes: [alt('a'), alt('c', all('b'))], fits: ['groups', 'noGroups'], read: [evaluateAlternatives] },
  }
  for (const [shape, { nodes, fits, read }] of Object.entries(SHAPES)) {
    for (const [name, record] of Object.entries(RECORDS)) {
      const g = whole(nodes[0], tomb('b', record), nodes[1])
      const calls = [
        ...read.flatMap((fn) => [() => fn(g, []), () => fn(g, [upd('a')]), () => fn(g, [back('b')])]),
        () => applyChanges(g, []),
        () => applyDeletion(g, [del('c')]),
        () => migrateToTombstoneSnapshot(g),
        () => createHistoryLedger(g),
        () => createHistoryLedger(g, { shape }),
      ]
      for (const call of calls) {
        assert.equal(messageOf(call), fits.includes(name) ? null : 'invalid node', `${shape} ${name} ${call}`)
      }
      // A ledger event that declares such a tombstone is no way around it.
      const ledger = createHistoryLedger(whole(nodes[0], { ...nodes[1], [shape === 'alternatives' ? 'groups' : 'inputs']: [] }), { shape })
      assert.equal(
        messageOf(() => appendHistory(ledger, [{ type: 'declare', nodes: [tomb('b', record)] }])),
        fits.includes(name) ? null : 'invalid node',
        `${shape} ${name} declare`,
      )
    }
  }
  // A record of mixed elements fits no shape.
  const mixed = [edge('a'), 'a']
  assert.equal(messageOf(() => validateSnapshot(whole(ver('a'), tomb('b', { formerInputs: mixed })))), 'invalid edge')
  assert.equal(messageOf(() => impact(whole(std('a'), tomb('b', { formerInputs: [...mixed].reverse() })), [])), 'invalid edge')
})

test('R1-02: the explorer converts what a tombstone remembers, and still explains a recorded change', () => {
  const events = [
    { type: 'change', changes: [del('plot')] },
    { type: 'change', changes: [upd('data')] },
    { type: 'change', changes: [back('plot')] },
  ]
  for (const snapshot of [
    whole(std('data'), std('plot', 'data'), std('report', 'plot'), std('note', 'data')),
    whole(ver('data'), ver('plot', 'data'), ver('report', 'plot'), ver('note', 'data')),
    whole(alt('data'), alt('plot', all('data')), alt('report', all('plot')), alt('note', all('data'))),
  ]) {
    const session = createSessionFromText(JSON.stringify({ snapshot, events }))
    // Revision 2 is evaluated and explained while `plot` is a tombstone with a record.
    const { explanation } = buildView(session, { revision: 2, select: 'note' })
    assert.equal(explanation.witnesses.basis, 'recordedChange')
    assert.deepEqual(explanation.witnesses.result.paths.map((p) => p.path), [['data', 'note']])
    assert.equal(buildView(session, { revision: 2, select: 'plot' }).explanation.status, 'deleted')
    assert.equal(buildView(session, { revision: 3, select: 'plot' }).explanation.witnesses.basis, 'recordedChange')
  }
})

// ---------------------------------------------------------------------------
// R1-03
// ---------------------------------------------------------------------------

test('R1-03: removing a node whose version is not known leaves no dependency record, in any shape and in a ledger', () => {
  const gone = (id) => del(id, { from: null, evidence: 'confirmedAbsent' })
  for (const [deps, dark] of [
    ['inputs', { ...ver('dark'), version: null, evidence: 'unobserved' }],
    ['groups', { ...alt('dark'), version: null, evidence: 'unobserved' }],
    // Listed dependencies belong to a version that nobody can name either.
    ['inputs', { ...ver('dark', 'src'), version: null }],
    ['groups', { ...alt('dark', all('src')), version: null }],
  ]) {
    const src = { scope: S, id: 'src', version: '1', [deps]: [] }
    const expected = { scope: S, id: 'dark', state: 'deleted', deletedFromVersion: null, evidence: 'confirmedAbsent', [deps]: [] }
    const g = partial(src, dark)
    for (const after of [applyChanges(g, [gone('dark')]), applyDeletion(g, [gone('dark')])]) {
      assert.deepEqual(after.nodes[1], expected)
      assert.equal(applyChanges(json(after), [back('dark')]).nodes[1].lineage, 'unresolved')
    }
    const ledger = appendHistory(createHistoryLedger(g), [{ type: 'change', changes: [gone('dark')] }])
    assert.deepEqual(reconstructAsOf(ledger, 1).snapshot.nodes[1], expected)
  }
  // A node of known version still leaves one, and an empty one still says "source".
  const known = applyChanges(partial(ver('src')), [del('src', { evidence: 'confirmedAbsent' })])
  assert.deepEqual(known.nodes[0].formerInputs, [])
})

// ---------------------------------------------------------------------------
// R1-04
// ---------------------------------------------------------------------------

const change = (...changes) => ({ type: 'change', changes })
const stored = (format, baseline, ...events) => ({
  format,
  checkpointInterval: 64,
  shape: 'versioned',
  baseline,
  events: events.map((e, i) => ({ revision: i + 1, ...e })),
})
const readings = (ledger) => [
  () => reconstructAsOf(ledger, 0),
  () => reconstructAsOf(ledger, ledger.events.length),
  () => appendHistory(ledger, [{ type: 'coverage', complete: true }]),
  () => compareHistoryPoints(ledger, 0, 0),
  () => replayCorrections(ledger, []),
  () => verifyHistoryLedger(ledger),
  () => migrateHistoryLedger(ledger),
]

test('R1-04: a stored event that no caller could have appended is refused by every reading, even when no view replays it', () => {
  const base = whole(ver('a'))
  const move = change(upd('a'))
  const fix = (replacement, extra) => ({ type: 'correction', corrects: 1, replacement, ...extra })
  const bad = {
    'unknown type': [{ type: 'notARealEvent', extra: true }],
    'no type': [{ changes: [] }],
    'prototype key as type': [{ type: 'constructor' }],
    'unknown key': [{ ...move, note: 1 }],
    'missing payload': [{ type: 'change' }],
    'wrong label': [{ ...move, label: 7 }],
    'unknown type, voided': [{ type: 'notARealEvent' }, fix(null)],
    'unknown key, voided': [{ ...move, note: 1 }, fix(null)],
    'correction without a replacement': [move, { type: 'correction', corrects: 1 }],
    'migration inside a correction': [move, fix({ type: 'migration', from: V1 })],
    'correction inside a correction': [move, fix({ type: 'correction', corrects: 1, replacement: null })],
    'unknown type inside a correction': [move, fix({ type: 'notARealEvent' })],
    'revision inside a correction': [move, fix({ revision: 1, ...move })],
    'wrong reason': [move, fix(null, { reason: {} })],
    'correction of nothing': [move, fix(null, { corrects: 0 })],
  }
  for (const [label, events] of Object.entries(bad)) {
    for (const call of readings(stored(V2, base, ...events))) {
      assert.equal(messageOf(call), 'invalid ledger', `${label}: ${call}`)
    }
    assert.equal(messageOf(() => migrateHistoryLedger(stored(V1, base, ...events))), 'invalid ledger', label)
  }
  // The same ledgers with nothing wrong in them are read, and freezing one does
  // not make it trusted.
  const good = stored(V2, base, move, fix(null, { reason: 'typo', label: 'r2' }))
  for (const call of readings(good)) assert.equal(messageOf(call), null)
  const frozen = json(stored(V2, base, { type: 'notARealEvent' }))
  Object.freeze(frozen.events)
  assert.equal(messageOf(() => reconstructAsOf(Object.freeze(frozen), 1)), 'invalid ledger')
  // A migration event says one thing only.
  const migrated = json(migrateHistoryLedger(stored(V1, base, move)))
  migrated.events[1].note = 1
  assert.equal(messageOf(() => reconstructAsOf(migrated, 0)), 'invalid ledger')
})

test('R1-04: a migrated ledger answers every view, so an event that a later correction voided has to replay too', () => {
  const base = whole(ver('a'), ver('b', 'a'))
  const broken = change({ ...upd('nope') })
  const cases = [
    [broken, { type: 'correction', corrects: 1, replacement: null }],
    [change(upd('a')), broken, { type: 'correction', corrects: 2, replacement: change(upd('b')) }],
    // The first correction leaves a history that cannot replay; the second repairs it.
    [
      change(upd('a')),
      change(upd('a', '2', '3')),
      { type: 'correction', corrects: 1, replacement: null },
      { type: 'correction', corrects: 2, replacement: null },
    ],
  ]
  for (const events of cases) {
    assert.equal(messageOf(() => migrateHistoryLedger(stored(V1, base, ...events))), 'invalid ledger')
  }
  // Every (revision, knownAt) of what does migrate can be read.
  const { cases: recorded } = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8'))
  let views = 0
  for (const { ledger } of Object.values(recorded)) {
    const migrated = migrateHistoryLedger(ledger)
    for (let knownAt = 0; knownAt <= migrated.events.length; knownAt++) {
      for (let r = 0; r <= knownAt; r++, views++) reconstructAsOf(migrated, r, { knownAt })
    }
  }
  assert.ok(views > 109, `views: ${views}`)
})

test('R1-04: a key that 0.2 stored and ignored cannot change a recorded answer; the migration refuses it', () => {
  const base = whole(ver('a'), ver('b', 'a'))
  const plain = [change(del('b')), { type: 'declare', nodes: [ver('c')] }]
  assert.equal(messageOf(() => migrateHistoryLedger(stored(V1, base, ...plain))), null)
  const bad = [
    [base, change(del('b', { evidence: 'confirmedAbsent' }))],
    [base, { type: 'declare', nodes: [{ ...ver('c'), evidence: 'observed' }] }],
    [base, { type: 'declare', nodes: [{ ...ver('c'), lineage: 'unresolved' }] }],
    [base, { type: 'declare', nodes: [tomb('c', { formerInputs: [] })] }],
    [base, change(del('b')), { type: 'correction', corrects: 1, replacement: change(del('b', { evidence: 'confirmedAbsent' })) }],
    [base, { type: 'coverage', complete: true, evidence: [] }],
    [whole({ ...ver('a'), evidence: 'observed' }, ver('b', 'a'))],
  ]
  for (const [baseline, ...events] of bad) {
    assert.equal(messageOf(() => migrateHistoryLedger(stored(V1, baseline, ...events))), 'invalid ledger')
    // Nor can it be slipped in before the migration event of a migrated ledger.
    const after = stored(V2, baseline, ...events, { type: 'migration', from: V1 })
    assert.equal(messageOf(() => reconstructAsOf(after, 0)), 'invalid ledger')
  }
  // From the migration on, the keys mean what 0.3 says.
  const grown = appendHistory(migrateHistoryLedger(stored(V1, base, ...plain)), [
    { type: 'declare', nodes: [{ ...ver('d'), evidence: 'observed' }] },
    { type: 'correction', corrects: 1, replacement: change(del('b', { evidence: 'confirmedAbsent' })) },
  ])
  assert.equal(verifyHistoryLedger(json(grown)).ok, true)
})

// ---------------------------------------------------------------------------
// R1-05
// ---------------------------------------------------------------------------

test('R1-05: an accessor cannot store a value that was not the one checked', () => {
  const ledger = createHistoryLedger(whole(ver('a')))
  // Valid on the first read, something else on every later one.
  const flip = (event, key, second) => {
    let reads = 0
    const first = event[key]
    return Object.defineProperty({ ...event }, key, { enumerable: true, get: () => (reads++ === 0 ? first : second) })
  }
  const move = { ...change(upd('a')), label: 'fine' }
  const fix = { type: 'correction', corrects: 1, replacement: null, reason: 'fine' }
  const next = appendHistory(ledger, [flip(move, 'label', () => 'code'), flip(fix, 'reason', { mutable: true })])
  assert.deepEqual(json(next.events), next.events)
  assert.equal(next.events[0].label, 'fine')
  assert.equal(next.events[1].reason, 'fine')
  assert.deepEqual(appendHistory(ledger, [flip(move, 'changes', [])]).events[0].changes, [upd('a')])
  assert.equal(appendHistory(ledger, [move, flip(fix, 'corrects', 99)]).events[1].corrects, 1)
  // A deletion helper applies the kind that it checked.
  const sly = flip(del('a'), 'kind', 'update')
  assert.equal(applyDeletion(whole(ver('a')), [sly]).nodes[0].state, 'deleted')
  // A stored ledger with accessors is copied before it is checked.
  const revived = json(next)
  revived.events[0] = flip(revived.events[0], 'type', 'notARealEvent')
  assert.equal(reconstructAsOf(revived, 1).snapshot.nodes[0].version, '2')
})

// Count every property read, however deep. `length` and the iterator are how an
// array is walked, not what is in it.
function counted(value, reads, path = '$') {
  if (value === null || typeof value !== 'object') return value
  return new Proxy(value, {
    get(target, key, receiver) {
      const inner = Reflect.get(target, key, receiver)
      if (typeof key === 'symbol' || key === 'length' || typeof inner === 'function') return inner
      const at = `${path}.${key}`
      reads.set(at, (reads.get(at) ?? 0) + 1)
      return counted(inner, reads, at)
    },
  })
}

test('R1-05: no API reads a property of its input twice', () => {
  const standard = whole(std('data'), std('plot', 'data'), std('report', 'plot'), tomb('old', { formerInputs: ['data'] }))
  const versioned = {
    ...partial(
      { ...ver('data'), evidence: 'observed' },
      { ...ver('plot', 'data'), generation: 1, restoration: 'restore' },
      { ...ver('dark'), version: null, evidence: 'unobserved' },
      tomb('old', { formerInputs: [edge('data', { consumedGeneration: 0 })], evidence: 'confirmedAbsent', generation: 1, tombstoneAt: 'r1' }),
    ),
    danglingReferences: 'reject',
    lifecycle: true,
  }
  const alternatives = whole(alt('data'), alt('plot', all('data')), alt('report', { mode: 'any-of', inputs: [edge('plot'), edge('data')] }), tomb('old', { formerGroups: [all('data')] }))
  const batch = [del('data', { evidence: 'confirmedAbsent', tombstoneAt: 'r2' }), back('old')]
  const ledger = createHistoryLedger(alternatives)
  const events = [
    { type: 'coverage', complete: false, evidence: [{ id: 'data', evidence: 'observed' }], label: 'l' },
    { type: 'change', changes: batch, label: 'l' },
    { type: 'declare', nodes: [alt('new', all('plot'))] },
    { type: 'rewire', id: 'new', groups: [all('plot')] },
    { type: 'reverify', id: 'new', inputs: ['plot'] },
    { type: 'correction', corrects: 4, replacement: { type: 'rewire', id: 'new', groups: [all('plot')] }, reason: 'r', label: 'l' },
  ]
  const grown = json(appendHistory(ledger, events))
  const old = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8')).cases.alternatives.ledger
  const calls = {
    impact: [impact, standard, [del('data'), back('old')]],
    explainImpact: [explainImpact, standard, [upd('data')], { roots: ['data'], targets: ['report'], maxPaths: 5 }],
    validateSnapshot: [validateSnapshot, versioned, batch],
    evaluateAlternatives: [evaluateAlternatives, alternatives, batch],
    'applyChanges standard': [applyChanges, standard, [del('plot'), back('old')]],
    'applyChanges versioned': [applyChanges, versioned, batch],
    'applyChanges alternatives': [applyChanges, alternatives, batch],
    applyDeletion: [applyDeletion, versioned, [batch[0]]],
    reverifyInputs: [reverifyInputs, versioned, { id: 'plot', inputs: ['data'] }],
    'rewireInputs standard': [rewireInputs, whole(std('a'), std('b')), { id: 'b', inputs: ['a'] }],
    'rewireInputs versioned': [rewireInputs, versioned, { id: 'plot', inputs: [edge('data')] }],
    'rewireInputs alternatives': [rewireInputs, alternatives, { id: 'plot', groups: [all('data')] }],
    migrateToTombstoneSnapshot: [
      migrateToTombstoneSnapshot,
      whole(ver('data'), { ...ver('plot'), version: 'GONE' }),
      { deleted: [{ id: 'data', deletedFromVersion: '1', tombstoneAt: 'r' }], sentinelVersions: ['GONE'], unresolvedRestorations: true },
    ],
    createHistoryLedger: [createHistoryLedger, alternatives, { checkpointInterval: 2, shape: 'alternatives' }],
    appendHistory: [(list) => appendHistory(ledger, list), events],
    'appendHistory, stored ledger': [appendHistory, grown, [{ type: 'reverify', id: 'new' }]],
    reconstructAsOf: [reconstructAsOf, grown, 6, { knownAt: 6 }],
    compareHistoryPoints: [compareHistoryPoints, grown, { revision: 1, knownAt: 2 }, { revision: 6 }],
    replayCorrections: [replayCorrections, grown, [{ corrects: 5, replacement: null, reason: 'r', label: 'l' }]],
    verifyHistoryLedger: [verifyHistoryLedger, grown],
    computeLedgerDigest: [computeLedgerDigest, grown],
    'migrateHistoryLedger v1': [migrateHistoryLedger, old],
    'migrateHistoryLedger v2': [migrateHistoryLedger, grown],
  }
  for (const [name, [fn, ...args]] of Object.entries(calls)) {
    const expected = JSON.stringify(fn(...args))
    const reads = new Map()
    assert.equal(JSON.stringify(fn(...args.map((a, i) => counted(a, reads, `$${i}`)))), expected, name)
    assert.ok(reads.size > 0, name)
    assert.deepEqual([...reads].filter(([, n]) => n > 1), [], name)
  }
})

test('R1-05: a hole in an array is refused like any other bad element', () => {
  const hole = [,]
  for (const call of [
    () => applyChanges(whole({ ...ver('a'), inputs: hole }), []),
    () => applyChanges(whole({ ...alt('a'), groups: [{ mode: 'all-of', inputs: hole }] }), []),
    () => applyChanges(whole(ver('a'), tomb('b', { formerInputs: hole })), []),
    () => rewireInputs(whole(ver('a')), { id: 'a', inputs: hole }),
  ]) {
    assert.equal(messageOf(call), 'invalid edge')
  }
  assert.equal(messageOf(() => applyChanges({ scope: S, complete: true, nodes: hole }, [])), 'invalid node')
  assert.equal(messageOf(() => appendHistory(createHistoryLedger(whole(ver('a'))), hole)), 'invalid event')
})

// ---------------------------------------------------------------------------
// R1-06
// ---------------------------------------------------------------------------

test('R1-06: a coverage statement with a key that is not known is refused, not half applied', () => {
  const ledger = createHistoryLedger(partial(ver('a')))
  const cover = (item) => [{ type: 'coverage', complete: false, evidence: [item] }]
  for (const extra of [{ misspelled: 1 }, { version: '1' }, { SECRET: null }]) {
    assert.equal(messageOf(() => appendHistory(ledger, cover({ id: 'a', evidence: 'observed', ...extra }))), 'invalid node')
  }
  assert.equal(messageOf(() => appendHistory(ledger, cover({ id: 'a', evidence: 'observed' }))), null)
})
