// EG-14b: a derived node that is deleted and comes back never looks like a
// source. A tombstone records what the node depended on, a restoration of
// exactly that version puts the edges back as they were approved, and every
// other return has unresolved lineage until someone declares its dependencies.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  appendHistory,
  applyChanges,
  applyDeletion,
  compareHistoryPoints,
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
import { buildView, createSession, createSessionFromText } from '../demo/model.js'

const S = 'lab'
const edge = (id, consumedVersion = '1') => ({ id, consumedVersion })
const std = (id, ...inputs) => ({ scope: S, id, version: '1', inputs })
const ver = (id, ...inputs) => ({ scope: S, id, version: '1', inputs: inputs.map((i) => edge(i)) })
const allOf = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((i) => edge(i)) })
const anyOf = (...inputs) => ({ mode: 'any-of', inputs: inputs.map((i) => edge(i)) })
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const graphOf = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const upd = (id, from = '1', to = '2') => ({ scope: S, id, from, to })
const del = (id, from = '1') => ({ scope: S, id, kind: 'delete', from })
const restore = (id, to = '1') => ({ scope: S, id, kind: 'restore', to })
const reappear = (id, to = '1') => ({ scope: S, id, kind: 'reappear', to })
const json = (value) => JSON.parse(JSON.stringify(value))
// Every step goes through JSON, as a host that stores snapshots would do.
const run = (graph, ...batches) => batches.reduce((g, changes) => json(applyChanges(g, changes)), graph)
const nodeOf = (graph, id) => graph.nodes.find((n) => n.id === id)
const ids = (list) => list.map((x) => x.id)
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}
const SHAPES = {
  standard: { lab: () => graphOf([std('data'), std('plot', 'data'), std('report', 'plot')]), deps: 'inputs', former: 'formerInputs', read: (g, changes = []) => impact(g, changes) },
  versioned: { lab: () => graphOf([ver('data'), ver('plot', 'data'), ver('report', 'plot')]), deps: 'inputs', former: 'formerInputs', read: validateSnapshot },
  alternatives: {
    lab: () => graphOf([alt('data'), alt('plot', allOf('data')), alt('report', allOf('plot'))]),
    deps: 'groups',
    former: 'formerGroups',
    read: evaluateAlternatives,
  },
}

// ---------------------------------------------------------------------------
// The reported defect
// ---------------------------------------------------------------------------

for (const [shape, { lab, deps, former, read }] of Object.entries(SHAPES)) {
  test(`EG-14b acceptance: a restored derived node keeps its dependencies and a data edit still reaches plot and report (${shape})`, () => {
    const start = lab()
    const deleted = run(start, [del('plot')])
    // The record is on the tombstone; the tombstone has no live dependencies.
    assert.deepEqual(nodeOf(deleted, 'plot')[deps], [])
    assert.deepEqual(nodeOf(deleted, 'plot')[former], nodeOf(start, 'plot')[deps])
    // Without a live edge, an edit of `data` does not reach the tombstone.
    assert.equal(read(deleted, [upd('data')]).affected.some((a) => a.id === 'data'), true)

    const back = run(deleted, [restore('plot')])
    assert.deepEqual(nodeOf(back, 'plot'), {
      scope: S,
      id: 'plot',
      version: '1',
      generation: 1,
      restoration: 'restore',
      [deps]: nodeOf(start, 'plot')[deps],
    })
    assert.deepEqual(ids(read(back, [upd('data')]).affected).sort(), ['data', 'plot', 'report'])
    assert.equal('unresolvedLineageNodes' in read(back), false)
  })
}

test('EG-14b: a tombstone still has no live dependencies, whatever it records', () => {
  const deleted = run(SHAPES.versioned.lab(), [del('plot')])
  // `data` moves: the tombstone is not stale, and only the deletion explains `report`.
  const res = validateSnapshot(deleted, [upd('data')])
  assert.deepEqual(res.affected.map((a) => [a.id, a.via]), [['plot', null], ['report', 'plot'], ['data', null]])
  assert.deepEqual(explainImpact(run(SHAPES.standard.lab(), [del('plot')]), [upd('data')]).paths.map((p) => p.path.join('>')), [
    'plot',
    'plot>report',
    'data',
  ])
})

// ---------------------------------------------------------------------------
// What happened to the input while the node was gone
// ---------------------------------------------------------------------------

test('EG-14b: whatever happened to data while plot was absent shows on the edge that comes back', () => {
  const at = (...batches) => {
    const g = run(SHAPES.versioned.lab(), [del('plot')], ...batches)
    const res = validateSnapshot(g)
    const plot = res.affected.find((a) => a.id === 'plot')
    return { edge: nodeOf(g, 'plot').inputs[0], causes: plot?.causes ?? [], provenInvalid: plot?.provenInvalid, report: res.affected.some((a) => a.id === 'report') }
  }
  const approved = { id: 'data', consumedVersion: '1' }
  // Untouched: `plot` itself is clean, and `report` must be re-verified.
  assert.deepEqual(at([restore('plot')]), { edge: approved, causes: [], provenInvalid: undefined, report: true })
  // Changed.
  assert.deepEqual(at([upd('data')], [restore('plot')]), { edge: approved, causes: ['staleEdge'], provenInvalid: false, report: true })
  // Deleted.
  assert.deepEqual(at([del('data')], [restore('plot')]), { edge: approved, causes: ['deletedInput', 'transitive'], provenInvalid: true, report: true })
  // Deleted and restored at the identical version: another generation.
  assert.deepEqual(at([del('data')], [restore('data')], [restore('plot')]), { edge: approved, causes: ['restoredInput'], provenInvalid: false, report: true })
  // Changed and changed back: the versions match again, as they do for a live node.
  assert.deepEqual(at([upd('data')], [upd('data', '2', '1')], [restore('plot')]).causes, [])

  // The same through the alternatives shape: the approval never revives by itself.
  const g = run(SHAPES.alternatives.lab(), [del('plot')], [del('data')], [restore('data')], [restore('plot')])
  const res = evaluateAlternatives(g)
  assert.deepEqual(res.fresh, ['data'])
  assert.deepEqual(res.restoredInputEdges.map((e) => [e.from, e.to, e.versionMatches]), [['data', 'plot', true], ['plot', 'report', true]])
  const cleared = reverifyInputs(reverifyInputs(g, { id: 'plot' }), { id: 'report' })
  assert.deepEqual(evaluateAlternatives(cleared).fresh, ['data', 'plot', 'report'])
})

test('EG-14b: changes in one batch are read against the state before the batch', () => {
  const lab = SHAPES.versioned.lab()
  const causes = (g, id) => validateSnapshot(g).affected.find((a) => a.id === id)?.causes ?? []
  // The edge is recorded as approved, not refreshed by an update in the same batch.
  for (const batch of [[upd('data'), del('plot')], [del('plot'), upd('data')]]) {
    const g = run(lab, batch, [restore('plot')])
    assert.deepEqual(nodeOf(g, 'plot').inputs, [edge('data')])
    assert.deepEqual(causes(g, 'plot'), ['staleEdge'])
  }
  // Both deleted and both restored in one batch, in either order.
  for (const batch of [[restore('data'), restore('plot')], [restore('plot'), restore('data')]]) {
    const g = run(lab, [del('data'), del('plot')], batch)
    assert.deepEqual(causes(g, 'plot'), ['restoredInput'])
    assert.deepEqual(nodeOf(g, 'data').inputs, [])
    assert.equal('lineage' in nodeOf(g, 'data'), false)
  }
  // The input goes in the batch that brings the node back.
  assert.deepEqual(causes(run(lab, [del('plot')], [restore('plot'), del('data')]), 'plot'), ['deletedInput', 'transitive'])
  assert.deepEqual(causes(run(lab, [del('plot')], [upd('data'), restore('plot')]), 'plot'), ['staleEdge'])
})

test('EG-14b: a node deleted and restored twice keeps the edge it had, and its consumer is flagged each time', () => {
  let g = run(SHAPES.versioned.lab(), [del('plot')], [restore('plot')])
  g = json(reverifyInputs(g, { id: 'report' }))
  assert.deepEqual(validateSnapshot(g).affected, [])
  g = run(g, [del('plot')])
  assert.deepEqual(nodeOf(g, 'plot'), {
    scope: S,
    id: 'plot',
    state: 'deleted',
    deletedFromVersion: '1',
    generation: 1,
    inputs: [],
    formerInputs: [edge('data')],
  })
  g = run(g, [restore('plot')])
  assert.equal(nodeOf(g, 'plot').generation, 2)
  assert.deepEqual(nodeOf(g, 'plot').inputs, [edge('data')])
  assert.deepEqual(validateSnapshot(g).affected.map((a) => [a.id, a.approvalInvalidated]), [['report', true]])
  // An edge that was re-verified against a later incarnation is remembered as such.
  g = run(SHAPES.versioned.lab(), [del('data')], [restore('data')])
  g = json(reverifyInputs(g, { id: 'plot' }))
  g = run(g, [del('plot')])
  assert.deepEqual(nodeOf(g, 'plot').formerInputs, [{ ...edge('data'), consumedGeneration: 1 }])
  assert.deepEqual(validateSnapshot(run(g, [restore('plot')])).affected.map((a) => a.id), ['report'])
})

// ---------------------------------------------------------------------------
// Lineage that is not known
// ---------------------------------------------------------------------------

const LEGACY = { scope: S, id: 'plot', state: 'deleted', deletedFromVersion: '1' }

test('EG-14b: a node that comes back without a usable record has unresolved lineage in every API', () => {
  const known = nodeOf(run(SHAPES.versioned.lab(), [del('plot')]), 'plot')
  const cases = [
    ['no record (0.2 or hand-written)', LEGACY, restore('plot')],
    ['no record, empty live list', { ...LEGACY, inputs: [] }, restore('plot')],
    ['another version', known, restore('plot', '2')],
    ['deleted version unknown', { ...known, deletedFromVersion: null }, restore('plot')],
    ['reappeared', known, reappear('plot')],
    ['reappeared, was a source', { ...known, formerInputs: [] }, reappear('plot')],
    ['another version of a source', { ...known, formerInputs: [] }, restore('plot', '2')],
  ]
  for (const [label, tombstone, change] of cases) {
    const g = run(graphOf([ver('data'), tombstone, ver('report', 'plot')]), [change])
    const plot = nodeOf(g, 'plot')
    assert.deepEqual([plot.lineage, plot.inputs, 'formerInputs' in plot], ['unresolved', [], false], label)

    // Re-verifying the consumer against it does not certify the consumer.
    const v = json(reverifyInputs(g, { id: 'report' }))
    const res = validateSnapshot(v)
    assert.deepEqual(res.unresolvedLineageNodes, ['plot'], label)
    assert.deepEqual(
      res.affected.map((a) => [a.id, a.via, a.origin, a.causes, a.assessment]),
      [
        ['plot', null, null, ['unresolvedLineage'], 'possibleImpact'],
        ['report', 'plot', null, ['transitive'], 'possibleImpact'],
      ],
      label,
    )
    const asGroups = (n) => {
      const { inputs, ...rest } = n
      return { ...rest, groups: inputs.length === 0 ? [] : [{ mode: 'all-of', inputs }] }
    }
    const alternatives = evaluateAlternatives({ ...v, nodes: v.nodes.map(asGroups) })
    assert.deepEqual(alternatives.fresh, ['data'], label)
    assert.deepEqual(alternatives.possibleImpactNodes, ['plot', 'report'], label)
    assert.deepEqual(alternatives.unresolvedLineageNodes, ['plot'], label)
    assert.deepEqual(alternatives.unresolvedCycleNodes, [], label)
    assert.deepEqual(alternatives.affected.map((a) => [a.id, a.via, a.reasons]), [
      ['plot', null, ['unresolvedLineage']],
      ['report', 'plot', ['unsatisfiedGroup']],
    ])

    const plain = { ...v, nodes: v.nodes.map((n) => ({ ...n, inputs: n.inputs.map((i) => i.id) })) }
    assert.deepEqual(impact(plain, []), {
      complete: true,
      affected: [
        { id: 'plot', via: null, cause: 'unresolvedLineage' },
        { id: 'report', via: 'plot', cause: 'transitive' },
      ],
      deletions: [],
      danglingReferences: [],
      unresolvedLineageNodes: ['plot'],
    })
    const explained = explainImpact(plain, [], { targets: ['report'] })
    assert.deepEqual(explained.roots, ['plot'])
    assert.deepEqual(explained.paths, [{ root: 'plot', target: 'report', path: ['plot', 'report'], depth: 1, cause: 'transitive' }])
    assert.equal(explainImpact(plain, []).paths[0].cause, 'unresolvedLineage')
    // An unrelated edit: the unresolved node and its consumer stay listed.
    assert.deepEqual(ids(validateSnapshot(v, [upd('data')]).affected), ['data', 'plot', 'report'])
  }
})

test('EG-14b: "it was a source" and "nobody recorded it" stay distinguishable, and neither is guessed from the id', () => {
  const deleted = run(SHAPES.versioned.lab(), [del('data')], [del('plot')])
  assert.deepEqual(nodeOf(deleted, 'data').formerInputs, [])
  const back = run(deleted, [restore('data')])
  assert.equal('lineage' in nodeOf(back, 'data'), false)
  // The same id and version, but no record: a live namesake does not help.
  const { formerInputs, ...forgotten } = nodeOf(deleted, 'data')
  const guess = run({ ...deleted, nodes: [forgotten, ...deleted.nodes.slice(1)] }, [restore('data')])
  assert.equal(nodeOf(guess, 'data').lineage, 'unresolved')
  // A tombstone of an unresolved node records nothing, because an empty record
  // would call it a source.
  const again = run(guess, [del('data')])
  assert.equal('formerInputs' in nodeOf(again, 'data'), false)
  assert.equal(nodeOf(run(again, [restore('data')]), 'data').lineage, 'unresolved')
})

test('EG-14b: rewireInputs resolves an unresolved lineage, as dependencies or as a source', () => {
  const g = run(SHAPES.versioned.lab(), [del('plot')], [reappear('plot')])
  const before = JSON.stringify(g)
  const derived = rewireInputs(g, { id: 'plot', inputs: [edge('data')] })
  assert.equal(JSON.stringify(g), before)
  assert.deepEqual(nodeOf(derived, 'plot'), { scope: S, id: 'plot', version: '1', generation: 1, restoration: 'reappear', inputs: [edge('data')] })
  // The consumer's own approval is a separate question.
  assert.deepEqual(validateSnapshot(derived).affected.map((a) => [a.id, a.causes]), [['report', ['restoredInput']]])
  assert.deepEqual(ids(validateSnapshot(derived, [upd('data')]).affected), ['data', 'report', 'plot'])
  const source = rewireInputs(g, { id: 'plot', inputs: [] })
  assert.equal('lineage' in nodeOf(source, 'plot'), false)
  assert.deepEqual(validateSnapshot(reverifyInputs(source, { id: 'report' })).affected, [])
  // Nothing else resolves it.
  assert.equal(nodeOf(reverifyInputs(g, { id: 'plot' }), 'plot').lineage, 'unresolved')
  assert.equal(nodeOf(applyChanges(g, [upd('plot')]), 'plot').lineage, 'unresolved')

  for (const [request, message] of [
    [null, 'invalid options'],
    [{ id: 'plot', inputs: [], extra: 1 }, 'invalid options'],
    [{ id: 'plot' }, 'invalid node'], // say what it depends on, or say that it is nothing
    [{ id: 'missing', inputs: [] }, 'invalid node'],
    [{ id: 'plot', groups: [] }, 'invalid node'],
    [{ id: 'plot', inputs: ['data'] }, 'invalid edge'],
    [{ id: 'plot', inputs: [edge('SECRET')] }, 'unresolved edge'],
  ]) {
    assert.equal(messageOf(() => rewireInputs(g, request)), message)
  }
  assert.equal(messageOf(() => rewireInputs(run(g, [del('plot')]), { id: 'plot', inputs: [] })), 'invalid node')
  const a = run(SHAPES.alternatives.lab(), [del('plot')], [reappear('plot')])
  assert.deepEqual(evaluateAlternatives(rewireInputs(a, { id: 'plot', groups: [allOf('data')] })).fresh, ['data', 'plot'])
})

test('EG-14b: migration and sentinel tombstones have no lineage record; a 0.2 snapshot can be marked', () => {
  const migrated = migrateToTombstoneSnapshot(graphOf([ver('data'), { ...ver('plot', 'data'), version: 'GONE' }, ver('report', 'plot', 'lost')]), {
    sentinelVersions: ['GONE'],
    deleted: [{ id: 'lost', deletedFromVersion: '1' }],
  }).graph
  for (const id of ['plot', 'lost']) assert.equal('formerInputs' in nodeOf(migrated, id), false)
  const back = run(migrated, [restore('plot'), restore('lost')])
  assert.deepEqual(validateSnapshot(back).unresolvedLineageNodes, ['plot', 'lost'])

  // 0.2 wrote this after a delete and a restore of a derived node. Nothing in it
  // says that `plot` lost its dependencies, so the caller asks for the check.
  const from02 = graphOf([ver('data'), { ...ver('plot'), generation: 1, restoration: 'restore' }, ver('report')])
  assert.equal('unresolvedLineageNodes' in validateSnapshot(from02), false)
  const marked = migrateToTombstoneSnapshot(from02, { unresolvedRestorations: true })
  assert.deepEqual(marked.tombstones, [])
  assert.deepEqual(validateSnapshot(marked.graph).unresolvedLineageNodes, ['plot'])
  assert.deepEqual(migrateToTombstoneSnapshot(from02).graph, from02)
  assert.equal(messageOf(() => migrateToTombstoneSnapshot(from02, { unresolvedRestorations: 'yes' })), 'invalid options')
  // An already migrated snapshot, and one that declares its edges, stay as they are.
  const derived = run(SHAPES.versioned.lab(), [del('plot')], [restore('plot')])
  assert.deepEqual(migrateToTombstoneSnapshot(derived, { unresolvedRestorations: true }).graph, derived)
})

// ---------------------------------------------------------------------------
// Cycles, self-reference, alternatives
// ---------------------------------------------------------------------------

test('EG-14b: cycles through the restored node and a self-reference stay flagged and terminate', () => {
  // a <-> b, with a grounded way in through `src`.
  const g = graphOf([alt('src'), alt('a', anyOf('src', 'b')), alt('b', allOf('a')), alt('self', anyOf('self', 'src'))])
  assert.deepEqual(evaluateAlternatives(g).fresh, ['src', 'a', 'b', 'self'])
  const back = run(g, [del('a')], [restore('a')])
  // `a` is grounded through `src`. `b` approved the earlier `a`.
  assert.deepEqual(evaluateAlternatives(back).fresh, ['src', 'a', 'self'])
  // Both members gone and back: neither old approval of the other counts.
  const both = run(g, [del('a'), del('b')], [restore('b'), restore('a')])
  assert.deepEqual(evaluateAlternatives(both).restoredInputEdges.map((e) => `${e.from}>${e.to}`), ['b>a', 'a>b'])
  assert.deepEqual(evaluateAlternatives(both).fresh, ['src', 'a', 'self'])
  // Without the way in, the cycle cannot ground itself after a restoration.
  const closed = run(graphOf([alt('a', allOf('b')), alt('b', allOf('a'))]), [del('a')], [restore('a')])
  assert.deepEqual(evaluateAlternatives(closed).fresh, [])
  assert.deepEqual(evaluateAlternatives(reverifyInputs(closed, { id: 'b' })).unresolvedCycleNodes, ['a', 'b'])
  // A node that consumes itself approved its own earlier incarnation.
  const self = run(g, [del('self')], [restore('self')])
  assert.deepEqual(nodeOf(self, 'self').groups, nodeOf(g, 'self').groups)
  assert.deepEqual(evaluateAlternatives(self).restoredInputEdges.map((e) => `${e.from}>${e.to}`), ['self>self'])
  const v = run(graphOf([ver('loop', 'loop')]), [del('loop')], [restore('loop')])
  assert.deepEqual(validateSnapshot(v).affected.map((x) => [x.id, x.causes]), [['loop', ['restoredInput', 'transitive']]])
  const s = run(graphOf([std('p', 'q'), std('q', 'p')]), [del('p')], [restore('p')])
  assert.deepEqual(ids(impact(s, [upd('q')]).affected), ['q', 'p'])
})

test('EG-14b: a restored any-of member that is the only surviving alternative does not carry its consumer unseen', () => {
  const g = graphOf([alt('data'), alt('main'), alt('mirror', allOf('data')), alt('dash', anyOf('main', 'mirror'))])
  const back = run(g, [del('mirror')], [del('main')], [restore('mirror')])
  let res = evaluateAlternatives(back)
  assert.deepEqual(res.fresh, ['data', 'mirror'])
  assert.deepEqual(res.preserved, [])
  assert.deepEqual(res.possibleImpactNodes, ['dash']) // an alternative exists again
  // Re-verified, it carries `dash` for as long as `data` stands.
  const checked = json(reverifyInputs(back, { id: 'dash' }))
  res = evaluateAlternatives(checked)
  assert.deepEqual(res.preserved.map((p) => [p.id, p.preservedBy[0].freshInputs]), [['dash', ['mirror']]])
  // The part that 0.2 lost: the edit of `data` reaches `dash` through `mirror`.
  assert.deepEqual(evaluateAlternatives(run(checked, [upd('data')])).fresh, ['data'])
  // The same with a member whose lineage is not known: it never carries anything.
  const unknown = json(reverifyInputs(run(g, [del('mirror')], [del('main')], [reappear('mirror')]), { id: 'dash' }))
  assert.deepEqual(evaluateAlternatives(unknown).fresh, ['data'])
  assert.deepEqual(evaluateAlternatives(unknown).provenInvalidNodes, ['main'])
  // Another member that still stands is not affected by it.
  const other = run(g, [del('mirror')], [reappear('mirror')])
  assert.deepEqual(evaluateAlternatives(other).preserved.map((p) => p.id), ['dash'])
})

test('EG-14b: an approval that a tombstone remembers cannot match a later incarnation of its input', () => {
  // `plot` was approved against data@1 generation 1, then deleted. The stored
  // snapshot forgot `data` and gets it back as a generation 0 tombstone.
  const claim = { ...edge('data'), consumedGeneration: 1 }
  const g = graphOf([
    { scope: S, id: 'data', state: 'deleted', deletedFromVersion: '1', formerInputs: [] },
    { scope: S, id: 'plot', state: 'deleted', deletedFromVersion: '1', formerInputs: [claim] },
    ver('report', 'data'),
  ])
  const back = run(g, [restore('data')], [restore('plot')])
  assert.equal(nodeOf(back, 'data').generation, 2)
  assert.deepEqual(validateSnapshot(back).affected.map((a) => a.id), ['plot', 'report'])
  // The proposal reports the generation that the node really gets.
  assert.equal(validateSnapshot(g, [restore('data')]).affected[1].restoredInputs[0].currentGeneration, 2)
  const asAlt = graphOf([
    { ...g.nodes[0], formerInputs: undefined, formerGroups: [] },
    { ...LEGACY, formerGroups: [{ mode: 'all-of', inputs: [claim] }] },
    alt('report', allOf('data')),
  ])
  const proposed = evaluateAlternatives(asAlt, [restore('data')])
  assert.equal(proposed.fresh.length, 0)
  assert.equal(nodeOf(run(asAlt, [restore('data')]), 'data').generation, 2)
})

test('EG-14b: on an incomplete manifest the record survives and unresolved lineage is still named', () => {
  const g = { ...run(SHAPES.alternatives.lab(), [del('plot')]), complete: false }
  const back = run(g, [restore('plot')])
  assert.deepEqual(nodeOf(back, 'plot').groups, [allOf('data')])
  const res = evaluateAlternatives(run(g, [reappear('plot')]))
  assert.deepEqual([res.fresh, res.unresolvedLineageNodes], [[], ['plot']])
  assert.deepEqual(res.affected.map((a) => [a.id, a.reasons]), [
    ['plot', ['unresolvedLineage']],
    ['report', ['restoredInput', 'unsatisfiedGroup']],
  ])
  assert.deepEqual(res.uncertifiedNodes, ['data'])
})

// ---------------------------------------------------------------------------
// Boundaries
// ---------------------------------------------------------------------------

test('EG-14b: contradictory lineage is rejected with fixed errors', () => {
  const live = [
    { ...ver('a'), lineage: 'known' },
    { ...ver('a'), lineage: null },
    { ...ver('a', 'b'), lineage: 'unresolved' }, // it does declare dependencies
    { ...ver('a'), formerInputs: [] },
    { ...ver('a'), formerGroups: [] },
    { ...LEGACY, id: 'a', lineage: 'unresolved' }, // absence already says that
    { ...LEGACY, id: 'a', formerInputs: [], formerGroups: [] },
    { ...LEGACY, id: 'a', formerInputs: 'SECRET' },
    { ...LEGACY, id: 'a', formerInputs: null },
    { ...LEGACY, id: 'a', formerInputs: [edge('b'), edge('b')] },
  ]
  for (const node of live) {
    const g = graphOf([node, ver('b')])
    assert.equal(messageOf(() => validateSnapshot(g)), 'invalid node')
    assert.equal(messageOf(() => applyChanges(g, [])), 'invalid node')
    const { inputs, ...rest } = node
    const n = node.state === 'deleted' ? node : { ...rest, groups: inputs.length ? [{ mode: 'all-of', inputs }] : [] }
    assert.equal(messageOf(() => evaluateAlternatives(graphOf([n, alt('b')]))), 'invalid node')
    const p = node.state === 'deleted' ? node : { ...node, inputs: inputs.map((i) => i.id) }
    assert.equal(messageOf(() => impact(graphOf([p, std('b')]), [])), 'invalid node')
  }
  assert.equal(messageOf(() => validateSnapshot(graphOf([{ ...LEGACY, formerInputs: [{ id: '' }] }]))), 'invalid edge')
  assert.equal(messageOf(() => evaluateAlternatives(graphOf([{ ...LEGACY, formerGroups: [{ mode: 'x', inputs: [] }] }]))), 'invalid group')
  // A record in another shape cannot become live edges of this snapshot.
  const wrong = graphOf([ver('data'), ver('plot2', 'data'), { ...LEGACY, formerGroups: [allOf('data')] }])
  assert.equal(messageOf(() => applyChanges(wrong, [])), 'invalid node')
  assert.equal(messageOf(() => validateSnapshot(wrong)), 'invalid node')
  // A record that names an undeclared node cannot come back, and nothing is applied.
  const lost = graphOf([ver('data'), { ...LEGACY, formerInputs: [edge('SECRET')] }])
  assert.equal(messageOf(() => applyChanges(lost, [upd('data'), restore('plot')])), 'unresolved edge')
  const reported = applyChanges({ ...lost, danglingReferences: 'report' }, [restore('plot')])
  assert.deepEqual(validateSnapshot(reported).danglingReferences.map((e) => e.to), ['plot'])
})

test('EG-14b: the record alone settles the shape of a snapshot, and results never alias it', () => {
  // The only remaining live node is a source, so no live edge names the shape.
  const bare = run(graphOf([std('data'), std('plot', 'data')]), [del('plot')], [reappear('plot')])
  assert.deepEqual(nodeOf(rewireInputs(bare, { id: 'plot', inputs: ['data'] }), 'plot').inputs, ['data'])
  const s = run(graphOf([std('data'), std('plot', 'data')]), [del('plot')])
  assert.deepEqual(nodeOf(run(s, [restore('plot')]), 'plot').inputs, ['data'])
  assert.equal(createHistoryLedger(s).shape, 'standard')
  const onlyTombstones = run(graphOf([alt('data'), alt('plot', allOf('data'))]), [del('data'), del('plot')])
  assert.deepEqual(nodeOf(run(onlyTombstones, [restore('plot')]), 'plot').groups, [allOf('data')])
  const first = applyDeletion(SHAPES.versioned.lab(), [del('plot')])
  const second = applyChanges(first, [])
  second.nodes[1].formerInputs[0].consumedVersion = 'changed'
  assert.equal(first.nodes[1].formerInputs[0].consumedVersion, '1')
})

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

test('EG-14b: a ledger records, reinstates, rewires and compares lineage', () => {
  let ledger = createHistoryLedger(SHAPES.alternatives.lab(), { checkpointInterval: 2 })
  ledger = appendHistory(ledger, [
    { type: 'change', changes: [del('plot')] },
    { type: 'change', changes: [upd('data')] },
    { type: 'change', changes: [restore('plot')] },
    { type: 'change', changes: [del('plot')] },
    { type: 'change', changes: [reappear('plot')] },
    { type: 'rewire', id: 'plot', groups: [] },
  ])
  assert.deepEqual([3, 5, 6].map((r) => reconstructAsOf(ledger, r).impact.fresh), [['data'], ['data'], ['data', 'plot']])
  assert.deepEqual([3, 5, 6].map((r) => reconstructAsOf(ledger, r).impact.unresolvedLineage), [undefined, ['plot'], undefined])
  assert.deepEqual(compareHistoryPoints(ledger, 0, 3).nodes.dependenciesChanged, [])
  // Declaring a source changes no edge, but it does change what is known.
  assert.deepEqual(compareHistoryPoints(ledger, 5, 6).nodes.dependenciesChanged, ['plot'])
  const revived = json(ledger)
  for (let r = 0; r <= 6; r++) assert.deepEqual(reconstructAsOf(revived, r), reconstructAsOf(ledger, r))
  assert.equal(verifyHistoryLedger(ledger).ok, true)
  // `migration` is not an event a caller can append.
  assert.equal(messageOf(() => appendHistory(ledger, [{ type: 'migration', from: 'open-evidence-graph/history@1' }])), 'invalid event')
  assert.equal(migrateHistoryLedger(ledger), ledger)
})

test('EG-14b: a ledger recorded by 0.2 keeps every answer 0.2 gave and is not trusted from the migration on', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(cases), ['versioned', 'alternatives', 'standard'])
  for (const [name, { ledger, answers }] of Object.entries(cases)) {
    // Never read as if 0.3 had recorded it.
    for (const call of [
      () => reconstructAsOf(ledger, 0),
      () => appendHistory(ledger, []),
      () => compareHistoryPoints(ledger, 0, 1),
      () => verifyHistoryLedger(ledger),
      () => replayCorrections(ledger, []),
    ]) {
      assert.equal(messageOf(call), 'ledger needs migration', name)
    }
    const before = JSON.stringify(ledger)
    const migrated = migrateHistoryLedger(ledger)
    assert.equal(JSON.stringify(ledger), before)
    const head = ledger.events.length
    assert.deepEqual(migrated.events.slice(0, head), ledger.events)
    assert.deepEqual(migrated.events[head], { revision: head + 1, type: 'migration', from: 'open-evidence-graph/history@1' })

    // Byte for byte, for every view 0.2 could give. Each one says where it is from.
    for (const source of [migrated, json(migrated)]) {
      for (const answer of answers) {
        const { recordedUnder, ...point } = reconstructAsOf(source, answer.revision, { knownAt: answer.knownAt })
        assert.equal(JSON.stringify({ ...point, head }), JSON.stringify(answer), `${name} r=${answer.revision}`)
        assert.equal(recordedUnder, 'open-evidence-graph/history@1')
      }
    }
    // Known today, the same history differs only by the marks: no version, no
    // edge and no generation moved.
    for (let r = 0; r <= head; r++) {
      const now = reconstructAsOf(migrated, r, { knownAt: head + 1 })
      assert.equal('recordedUnder' in now, false)
      // Only corrections known by then can differ, so compare with that 0.2 view.
      const then = answers.find((a) => a.revision === r && a.knownAt === head)
      const unmarked = json(now.snapshot)
      for (const n of unmarked.nodes) delete n.lineage
      assert.deepEqual(unmarked, then.snapshot, `${name} r=${r}`)
      for (const n of now.snapshot.nodes) {
        const lost = n.state !== 'deleted' && n.restoration !== undefined && (n.groups ?? n.inputs).length === 0
        assert.equal(n.lineage === 'unresolved', lost, `${name} r=${r} ${n.id}`)
      }
      // 0.2 cleared some of these nodes. The migrated view clears none of them.
      for (const id of now.impact.unresolvedLineage ?? []) {
        assert.ok(now.impact.affected.includes(id))
        assert.equal((now.impact.fresh ?? []).includes(id), false)
      }
    }
    assert.equal(verifyHistoryLedger(migrated).ok, true)
    assert.equal(migrateHistoryLedger(migrated), migrated)
  }
  // The defect itself: 0.2 called the restored `dash` and the restored `old` fresh.
  const { ledger, answers } = cases.alternatives
  assert.ok(answers.at(-1).impact.fresh.includes('old') && answers.at(-1).impact.fresh.includes('dash'))
  let grown = migrateHistoryLedger(ledger)
  assert.deepEqual(reconstructAsOf(grown, 12).impact.fresh, ['data', 'mirror'])
  // From here on the current rules apply, and the reviewer can resolve each one.
  grown = appendHistory(grown, [
    { type: 'rewire', id: 'old', groups: [] },
    { type: 'change', changes: [del('sum')] },
    { type: 'change', changes: [restore('sum')] },
  ])
  assert.deepEqual(nodeOf(reconstructAsOf(grown, 15).snapshot, 'sum').groups, [allOf('dash')])
  assert.equal(reconstructAsOf(grown, 15).impact.unresolvedLineage.includes('old'), false)
  // An old event can still be corrected; the migration itself cannot.
  const corrected = replayCorrections(grown, [{ corrects: 11, replacement: null }]).ledger
  assert.deepEqual(reconstructAsOf(corrected, 12, { knownAt: 16 }).impact.tombstones, ['dash'])
  assert.equal(verifyHistoryLedger(corrected).ok, true)
  assert.equal(messageOf(() => replayCorrections(grown, [{ corrects: 12, replacement: null }])), 'invalid correction')
  // Altered ledgers fail closed.
  for (const edit of [
    (l) => (l.events[11].from = 'other'),
    (l) => (l.events[12] = { revision: 13, type: 'migration', from: 'open-evidence-graph/history@1' }),
    (l) => l.events.push({ revision: 16, type: 'correction', corrects: 12, replacement: null }),
  ]) {
    const tampered = json(grown)
    edit(tampered)
    assert.equal(messageOf(() => reconstructAsOf(tampered, 15)), 'invalid ledger')
  }
  for (const bad of [null, {}, { format: 'open-evidence-graph/history@1' }, { ...ledger, events: [{ revision: 1, type: 'change', changes: [del('nope')] }] }, { ...ledger, events: [{ revision: 1, type: 'migration', from: 'open-evidence-graph/history@1' }] }]) {
    assert.equal(messageOf(() => migrateHistoryLedger(bad)), 'invalid ledger')
  }
})

test('EG-14b: the explorer names an unresolved lineage and migrates a pasted 0.2 ledger', () => {
  // Built-in scenario: something reappears under the id of the vendor feed.
  const view = buildView(createSession('restore'), { revision: 3, select: 'vendor-feed' })
  assert.equal(view.explanation.status, 'unknown')
  assert.deepEqual(view.explanation.reasons.map((r) => r.code), ['unresolvedLineage'])
  assert.equal(view.explanation.reasons[0].text.includes('Reported by the library as'), false)
  assert.deepEqual(view.explanation.facts.find((f) => f.label === 'Depends on'), { label: 'Depends on', value: 'not known' })
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8'))
  const pasted = createSessionFromText(JSON.stringify(cases.versioned.ledger))
  assert.equal(pasted.head, 6)
  assert.equal(buildView(pasted, { revision: 5, select: 'plot' }).explanation.status, 'fresh') // as 0.2 recorded it
  assert.equal(buildView(pasted, { revision: 6, select: 'plot' }).explanation.status, 'unknown')
  assert.equal(buildView(pasted, { revision: 5, mode: 'corrected', select: 'plot' }).explanation.status, 'unknown')
})

// ---------------------------------------------------------------------------
// Independent oracle with its own full history
// ---------------------------------------------------------------------------

// The model shares nothing with `src/`. It never stores a tombstone: it keeps
// every version of every node with the dependencies that version really had, and
// gives each incarnation its own number. An approval names an incarnation.
function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

class Model {
  constructor() {
    this.nodes = new Map()
    this.incarnations = 0
  }

  add(id, version, groups) {
    this.nodes.set(id, { alive: true, version, inc: ++this.incarnations, deps: groups, real: groups, last: null })
  }

  // An approval of what is there now, or of a version that never matches.
  approve(id, wrong = false) {
    const n = this.nodes.get(id)
    return { id, version: wrong ? 'never' : n.version, inc: n.inc }
  }

  stands(e) {
    const n = this.nodes.get(e.id)
    return n.alive && n.version === e.version && n.inc === e.inc
  }

  fresh() {
    let set = new Set()
    for (;;) {
      const next = new Set()
      for (const [id, n] of this.nodes) {
        if (!n.alive || n.deps === null) continue
        const ok = (e) => this.stands(e) && set.has(e.id)
        if (n.deps.every((g) => (g.mode === 'all-of' ? g.inputs.every(ok) : g.inputs.some(ok)))) next.add(id)
      }
      if (next.size === set.size) return next
      set = next
    }
  }

  consumers(ids, deps) {
    const out = new Set(ids)
    for (let grew = true; grew; ) {
      grew = false
      for (const [id, n] of this.nodes) {
        if (out.has(id) || !n.alive || n[deps] === null) continue
        if (n[deps].some((g) => g.inputs.some((e) => out.has(e.id)))) grew = out.add(id) && true
      }
    }
    return out
  }

  // What `validateSnapshot` must flag, where every input is mandatory.
  needsReview() {
    const seeds = []
    for (const [id, n] of this.nodes) {
      if (!n.alive) continue
      if (n.deps === null || n.deps.some((g) => g.inputs.some((e) => !this.stands(e)))) seeds.push(id)
    }
    const out = this.consumers(seeds, 'deps')
    for (const [id, n] of this.nodes) {
      if (!n.alive && [...this.nodes.values()].some((m) => m.alive && m.deps?.some((g) => g.inputs.some((e) => e.id === id)))) out.add(id)
    }
    return out
  }
}

function randomWalk(rng, shape, steps, visit) {
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const names = Array.from({ length: 3 + Math.floor(rng() * 4) }, (_, i) => `n${i}`)
  const model = new Model()
  const flat = (groups) => {
    const seen = new Set()
    return groups.flatMap((g) => g.inputs).filter((e) => !seen.has(e.id) && seen.add(e.id))
  }
  // Snapshot edges use generations; the model uses incarnations. The generation
  // is read from the snapshot under test only to write a new approval down.
  const generation = (g, id) => (g === null ? 0 : (nodeOf(g, id)?.generation ?? 0))
  const toEdge = (g, e) => {
    const gen = generation(g, e.id)
    return gen > 0 ? { ...edge(e.id, e.version), consumedGeneration: gen } : edge(e.id, e.version)
  }
  const write = (g, groups) =>
    shape === 'alternatives'
      ? { groups: groups.map((x) => ({ mode: x.mode, inputs: x.inputs.map((e) => toEdge(g, e)) })) }
      : { inputs: flat(groups).map((e) => (shape === 'standard' ? e.id : toEdge(g, e))) }
  const randomGroups = (candidates) => {
    if (candidates.length === 0) return []
    const approvals = new Map()
    const groups = Array.from({ length: Math.floor(rng() * 3) }, () => {
      const members = new Set(Array.from({ length: 1 + Math.floor(rng() * 2) }, () => pick(candidates)))
      return {
        mode: shape === 'alternatives' && rng() < 0.5 ? 'any-of' : 'all-of',
        inputs: [...members].map((id) => {
          if (!approvals.has(id)) approvals.set(id, model.approve(id, rng() < 0.1))
          return approvals.get(id)
        }),
      }
    })
    return groups
  }
  const nodes = names.map((id, i) => {
    model.add(id, '1', randomGroups(names.slice(0, i)))
    return { scope: S, id, version: '1', ...write(null, model.nodes.get(id).deps) }
  })
  let g = graphOf(nodes)
  const stats = { reinstated: 0, unresolved: 0 }
  for (let step = 0; step < steps; step++) {
    const alive = names.filter((id) => model.nodes.get(id).alive)
    const dead = names.filter((id) => !model.nodes.get(id).alive)
    const roll = rng()
    if (roll < 0.62) {
      // One batch of changes to different nodes.
      const batch = []
      for (const id of names) {
        const n = model.nodes.get(id)
        const r = rng()
        if (n.alive && r < 0.15) batch.push(upd(id, n.version, pick(['1', '2', '3'].filter((v) => v !== n.version))))
        else if (n.alive && r < 0.35) batch.push(del(id, n.version))
        else if (!n.alive && r < 0.55) batch.push(restore(id, rng() < 0.75 ? n.last.version : pick(['1', '2', '3'])))
        else if (!n.alive && r < 0.65) batch.push(reappear(id, pick(['1', n.last.version])))
      }
      g = applyChanges(g, batch.sort(() => rng() - 0.5))
      for (const c of batch) {
        const n = model.nodes.get(c.id)
        if (c.kind === 'delete') {
          n.last = { version: n.version, deps: n.deps, real: n.real }
          n.alive = false
        } else if (c.kind === undefined) {
          n.version = c.to
        } else {
          n.alive = true
          n.version = c.to
          n.inc = ++model.incarnations
          n.deps = c.kind === 'restore' && c.to === n.last.version ? n.last.deps : null
          // Worst case: whatever came back really depends on what it did before.
          n.real = n.last.real
          if (n.deps === null) stats.unresolved++
          else if (n.deps.length > 0) stats.reinstated++
        }
      }
    } else if (roll < 0.8 && alive.length > 0 && shape !== 'standard') {
      const id = pick(alive)
      g = reverifyInputs(g, { id })
      for (const e of model.nodes.get(id).deps?.flatMap((x) => x.inputs) ?? []) {
        const input = model.nodes.get(e.id)
        if (input.alive) Object.assign(e, { version: input.version, inc: input.inc })
      }
    } else if (alive.length > 0) {
      const id = pick(alive)
      const groups = randomGroups(alive)
      g = rewireInputs(g, { id, ...write(g, groups) })
      const n = model.nodes.get(id)
      n.deps = groups
      n.real = groups
    }
    g = json(g)
    visit(g, model, dead)
  }
  return stats
}

const sorted = (list) => [...list].sort()

test('EG-14b oracle: freshness after any delete, restore, reappear, rewire and re-verify matches a model with full history (800 walks)', () => {
  const rng = makeRng(0x14b)
  let points = 0
  let unresolved = 0
  let reinstated = 0
  for (let i = 0; i < 800; i++) {
    const stats = randomWalk(rng, 'alternatives', 12, (g, model) => {
      const res = evaluateAlternatives({ ...g, lifecycle: true })
      const label = `walk ${i}: ${JSON.stringify(g)}`
      assert.deepEqual(sorted(res.fresh), sorted(model.fresh()), label)
      const lost = [...model.nodes].filter(([, n]) => n.alive && n.deps === null).map(([id]) => id)
      assert.deepEqual(sorted(res.unresolvedLineageNodes ?? []), sorted(lost), label)
      for (const id of lost) assert.ok(res.possibleImpactNodes.includes(id), label)
      points++
    })
    reinstated += stats.reinstated
    unresolved += stats.unresolved
  }
  assert.equal(points, 9600)
  assert.ok(reinstated > 800, `reinstated: ${reinstated}`)
  assert.ok(unresolved > 800, `unresolved: ${unresolved}`)
})

test('EG-14b oracle: an edit reaches everything that really depends on it, or the lineage is exposed (300 walks, two shapes)', () => {
  const rng = makeRng(0x14b2)
  let edits = 0
  for (let i = 0; i < 300; i++) {
    const shape = i % 2 === 0 ? 'versioned' : 'standard'
    randomWalk(rng, shape, 10, (g, model) => {
      const label = `${shape} walk ${i}: ${JSON.stringify(g)}`
      if (shape === 'versioned') {
        assert.deepEqual(sorted(ids(validateSnapshot(g).affected)), sorted(model.needsReview()), label)
      }
      for (const [id, n] of model.nodes) {
        if (!n.alive) continue
        const change = upd(id, n.version, 'edited')
        const reached = new Set(ids((shape === 'versioned' ? validateSnapshot : impact)(g, [change]).affected))
        for (const x of model.consumers([id], 'real')) assert.ok(reached.has(x), `${x} missed after ${id}; ${label}`)
        edits++
      }
    })
  }
  assert.ok(edits > 6000, `edits: ${edits}`)
})

test('EG-14b: a compact check recorded by 0.2 still supports a comparison after migration', () => {
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/history-v1.json', import.meta.url), 'utf8'))
  const ledger = migrateHistoryLedger(cases.versioned.ledger)
  for (const to of [5, 6]) {
    assert.deepEqual(compareHistoryPoints(ledger, 3, to).impact.approvalReverified, ['report'])
  }
})
