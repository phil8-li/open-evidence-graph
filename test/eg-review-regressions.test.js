// Regressions from the independent review of EG-08..EG-13. Each test is the
// minimized reproduction of one finding, with the finding's label.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendHistory,
  applyChanges,
  compareHistoryPoints,
  createHistoryLedger,
  evaluateAlternatives,
  impact,
  migrateToTombstoneSnapshot,
  reconstructAsOf,
  reverifyInputs,
  rewireInputs,
  validateSnapshot,
} from '../index.js'

const S = 's'
const allOf = (id, consumedGeneration) => ({
  mode: 'all-of',
  inputs: [{ id, consumedVersion: '1', ...(consumedGeneration === undefined ? {} : { consumedGeneration }) }],
})
const restore = (id) => ({ scope: S, id, kind: 'restore', to: '1' })
const del = (id) => ({ scope: S, id, kind: 'delete', from: '1' })
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}

test('F1 (high): an edge that claims a later incarnation than the tombstone cannot match the restored node', () => {
  // The edge says generation 1; the tombstone is generation 0. Restoring used to
  // produce generation 1, which matched the edge and certified `c` fresh.
  const g = {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'x', state: 'deleted', deletedFromVersion: '1' },
      { scope: S, id: 'c', version: '1', groups: [allOf('x', 1)] },
    ],
  }
  const proposed = evaluateAlternatives(g, [restore('x')])
  assert.deepEqual(proposed.affected.map((a) => [a.id, a.approvalInvalidated]), [
    ['x', false],
    ['c', true],
  ])
  const applied = applyChanges(g, [restore('x')])
  // The new incarnation is above everything any edge claims.
  assert.equal(applied.nodes[0].generation, 2)
  const res = evaluateAlternatives(applied)
  // EG-14b: the hand-written tombstone does not say that `x` was a source.
  assert.deepEqual(res.fresh, [])
  assert.deepEqual(res.unresolvedLineageNodes, ['x'])
  assert.deepEqual(res.restoredInputEdges.map((e) => [e.consumedGeneration, e.currentGeneration]), [[1, 2]])
  assert.deepEqual(res.affected.map((a) => [a.id, a.approvalInvalidated]), [['x', false], ['c', true]])
  // The proposal reports the generation the node will really get.
  const v = {
    ...g,
    nodes: [g.nodes[0], { scope: S, id: 'c', version: '1', inputs: [{ id: 'x', consumedVersion: '1', consumedGeneration: 1 }] }],
  }
  assert.equal(validateSnapshot(v, [restore('x')]).affected[1].restoredInputs[0].currentGeneration, 2)
  assert.equal(validateSnapshot(applyChanges(v, [restore('x')])).affected[1].approvalInvalidated, true)
  // Only an explicit re-verification clears it.
  const declared = rewireInputs(applied, { id: 'x', groups: [] })
  assert.deepEqual(evaluateAlternatives(declared).fresh, ['x'])
  assert.deepEqual(evaluateAlternatives(reverifyInputs(declared, { id: 'c' })).fresh, ['x', 'c'])
})

test('F1b (high): the same hole through library helpers only (restore, re-verify, omit, migrate, restore)', () => {
  let g = {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'x', version: '1', groups: [] },
      { scope: S, id: 'c', version: '1', groups: [allOf('x')] },
    ],
  }
  g = applyChanges(g, [del('x')])
  g = applyChanges(g, [restore('x')])
  g = reverifyInputs(g, { id: 'c' }) // c now holds consumedGeneration 1
  // The node is deleted again, but the stored snapshot simply omits it.
  const stored = { ...g, nodes: g.nodes.filter((n) => n.id !== 'x') }
  const migrated = migrateToTombstoneSnapshot(stored, { deleted: [{ id: 'x' }] }).graph
  const back = applyChanges(migrated, [restore('x')])
  const res = evaluateAlternatives(back)
  // EG-14b: migration records no lineage, so `x` is not a source either.
  assert.deepEqual(res.fresh, [])
  assert.deepEqual(res.affected.map((a) => [a.id, a.approvalInvalidated]), [['c', true], ['x', false]])
})

test('F3 (low): a snapshot whose only nodes are tombstones keeps its shape through applyChanges', () => {
  const g = { scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', groups: [] }] }
  const back = applyChanges(applyChanges(g, [del('x')]), [restore('x')])
  assert.deepEqual(back.nodes[0], { scope: S, id: 'x', version: '1', generation: 1, restoration: 'restore', groups: [] })
  assert.deepEqual(evaluateAlternatives(back).fresh, ['x'])
})

test('F5 (low): a deeply nested or cyclic event payload is refused with a fixed error, not a stack overflow', () => {
  const ledger = createHistoryLedger({ scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', groups: [] }] })
  let deep = []
  for (let i = 0; i < 20000; i++) deep = [deep]
  const cyclic = { scope: S, id: 'x', from: '1', to: '2' }
  cyclic.self = cyclic
  for (const event of [
    { type: 'change', changes: deep },
    { type: 'rewire', id: 'x', groups: deep },
    { type: 'declare', nodes: deep },
    { type: 'change', changes: [cyclic] },
  ]) {
    assert.equal(messageOf(() => appendHistory(ledger, [event])), 'invalid event')
  }
  assert.equal(
    messageOf(() => appendHistory(ledger, [{ type: 'correction', corrects: 1, replacement: { type: 'change', changes: deep } }])),
    'invalid correction',
  )
})

test('F6 (low): appending to a deserialized ledger neither freezes nor aliases the caller\'s objects', () => {
  const built = appendHistory(
    createHistoryLedger({ scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', groups: [] }] }),
    [{ type: 'change', changes: [{ scope: S, id: 'x', from: '1', to: '2' }] }],
  )
  const raw = JSON.parse(JSON.stringify(built))
  const next = appendHistory(raw, [{ type: 'change', changes: [{ scope: S, id: 'x', from: '2', to: '3' }] }])
  assert.equal(Object.isFrozen(raw.baseline), false)
  assert.equal(Object.isFrozen(raw.events[0]), false)
  assert.notEqual(next.baseline, raw.baseline)
  assert.notEqual(next.events[0], raw.events[0])
  // Editing the caller's copy afterwards cannot reach the new ledger.
  raw.events[0].changes[0].to = 'tampered'
  assert.equal(reconstructAsOf(next, 1).snapshot.nodes[0].version, '2')
  assert.equal(reconstructAsOf(next, 2).snapshot.nodes[0].version, '3')
})

test('F7 (low): the impact summary classifies affected nodes the same way in every shape', () => {
  // Deleting a node nobody consumes affects nothing.
  const versioned = appendHistory(
    createHistoryLedger({ scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', inputs: [] }, { scope: S, id: 'y', version: '1', inputs: [{ id: 'x', consumedVersion: '1' }] }] }),
    [{ type: 'change', changes: [del('y')] }],
  )
  const alternatives = appendHistory(
    createHistoryLedger({ scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', groups: [] }, { scope: S, id: 'y', version: '1', groups: [allOf('x')] }] }),
    [{ type: 'change', changes: [del('y')] }],
  )
  for (const ledger of [versioned, alternatives]) {
    const point = reconstructAsOf(ledger, 1).impact
    assert.deepEqual([point.affected, point.provenInvalid, point.tombstones], [[], [], ['y']])
    assert.deepEqual(compareHistoryPoints(ledger, 0, 1).impact.newlyProvenInvalid, [])
  }
})

test('F8 (low): a generation that cannot be incremented is refused at the boundary', () => {
  const g = { scope: S, complete: true, nodes: [{ scope: S, id: 'x', state: 'deleted', generation: Number.MAX_SAFE_INTEGER }] }
  assert.equal(messageOf(() => applyChanges(g, [restore('x')])), 'invalid node')
  assert.equal(messageOf(() => validateSnapshot(g, [restore('x')])), 'invalid node')
  const edge = { scope: S, complete: true, nodes: [{ scope: S, id: 'x', version: '1', inputs: [] }, { scope: S, id: 'c', version: '1', inputs: [{ id: 'x', consumedVersion: '1', consumedGeneration: Number.MAX_SAFE_INTEGER }] }] }
  assert.equal(messageOf(() => validateSnapshot(edge)), 'invalid edge')
  const ok = { scope: S, complete: true, nodes: [{ scope: S, id: 'x', state: 'deleted', generation: Number.MAX_SAFE_INTEGER - 1 }] }
  assert.equal(applyChanges(ok, [restore('x')]).nodes[0].generation, Number.MAX_SAFE_INTEGER)
})

test('F2 (documented limit), F4 (fixed by EG-14b): the standard shape and a restored derived node', () => {
  // F2: the standard shape records no approvals. A proposed restoration flags the
  // consumer; once applied, nothing in the snapshot can remember it. (The tombstone
  // says that `x` was a source. Without that, EG-14b flags `x` itself.)
  const std = { scope: S, complete: true, nodes: [{ scope: S, id: 'x', state: 'deleted', deletedFromVersion: '1', formerInputs: [] }, { scope: S, id: 'c', version: '1', inputs: ['x'] }] }
  assert.deepEqual(impact(std, [restore('x')]).affected.map((a) => a.cause), ['restoredNode', 'restoredInput'])
  assert.deepEqual(impact(applyChanges(std, [restore('x')]), []).affected, [])
  assert.equal(messageOf(() => reverifyInputs(applyChanges(std, [restore('x')]), { id: 'c' })), 'invalid options')

  // F4: a restored node used to come back with no dependencies, so a stale derived
  // node was a fresh source afterwards. It now comes back with the edge it had.
  const g = {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'y', version: '2', groups: [] },
      { scope: S, id: 'x', version: '1', groups: [allOf('y')] },
    ],
  }
  assert.deepEqual(evaluateAlternatives({ ...g, lifecycle: true }).fresh, ['y'])
  let ledger = createHistoryLedger(g)
  ledger = appendHistory(ledger, [{ type: 'change', changes: [del('x')] }, { type: 'change', changes: [restore('x')] }])
  assert.deepEqual(reconstructAsOf(ledger, 2).impact.fresh, ['y'])
  // Declaring the same dependencies again changes nothing.
  ledger = appendHistory(ledger, [{ type: 'rewire', id: 'x', groups: [allOf('y')] }])
  assert.deepEqual(reconstructAsOf(ledger, 3).impact.fresh, ['y'])
  assert.deepEqual(compareHistoryPoints(ledger, 2, 3).nodes.dependenciesChanged, [])
})

test('Audit (high): only a real re-verification is reported as approvalReverified', () => {
  // A -> B approved, A deleted, A restored at the same version: B is flagged.
  const ver = (id, ...ins) => ({ scope: S, id, version: '1', inputs: ins.map((i) => ({ id: i, consumedVersion: '1' })) })
  const base = appendHistory(createHistoryLedger({ scope: S, complete: true, nodes: [ver('A'), ver('B', 'A')] }), [
    { type: 'change', changes: [del('A')] },
    { type: 'change', changes: [restore('A')] },
  ])
  assert.deepEqual(reconstructAsOf(base, 2).impact.approvalInvalidated, ['B'])
  const impactOf = (event) => compareHistoryPoints(appendHistory(base, [event]), 2, 3).impact

  // The flag disappears three ways without anyone re-checking B.
  const deletedAgain = impactOf({ type: 'change', changes: [del('A')] })
  assert.deepEqual(deletedAgain.approvalReverified, [])
  assert.deepEqual(deletedAgain.approvalEvidenceRemoved, ['B'])
  assert.deepEqual(deletedAgain.newlyProvenInvalid, ['A', 'B'])
  const consumerDeleted = impactOf({ type: 'change', changes: [del('B')] })
  assert.deepEqual([consumerDeleted.approvalReverified, consumerDeleted.approvalEvidenceRemoved], [[], ['B']])
  const edgeDropped = impactOf({ type: 'rewire', id: 'B', inputs: [] })
  assert.deepEqual([edgeDropped.approvalReverified, edgeDropped.approvalEvidenceRemoved], [[], ['B']])

  // Only this is a re-verification.
  const reverified = impactOf({ type: 'reverify', id: 'B' })
  assert.deepEqual([reverified.approvalReverified, reverified.approvalEvidenceRemoved], [['B'], []])
  // A re-verification that is then lost again is not reported across the longer span.
  const longer = appendHistory(base, [{ type: 'reverify', id: 'B' }, { type: 'change', changes: [del('A')] }])
  const span = compareHistoryPoints(longer, 2, 4).impact
  assert.deepEqual([span.approvalReverified, span.approvalEvidenceRemoved], [[], ['B']])
  // Comparing backwards, to the point before the deletion, is not a re-verification either.
  const backwards = compareHistoryPoints(base, 2, 0).impact
  assert.deepEqual([backwards.approvalReverified, backwards.approvalEvidenceRemoved], [[], ['B']])

  // any-of(A, other): A is restored and unverified, `other` carries B. Deleting
  // `other` flags B; voiding that deletion by correction makes `other` carry B
  // again. The edge to A is still unverified, so B was not re-verified.
  const anyOf = { mode: 'any-of', inputs: [{ id: 'A', consumedVersion: '1' }, { id: 'other', consumedVersion: '1' }] }
  const alt = (id, groups = []) => ({ scope: S, id, version: '1', groups })
  let ledger = createHistoryLedger({ scope: S, complete: true, nodes: [alt('A'), alt('other'), alt('B', [anyOf])] })
  ledger = appendHistory(ledger, [
    { type: 'change', changes: [del('A')] },
    { type: 'change', changes: [restore('A')] },
    { type: 'change', changes: [del('other')] },
    { type: 'correction', corrects: 3, replacement: null },
  ])
  assert.deepEqual(reconstructAsOf(ledger, 2).impact.approvalInvalidated, [])
  assert.deepEqual(reconstructAsOf(ledger, 3).impact.approvalInvalidated, ['B'])
  const corrected = compareHistoryPoints(ledger, 3, { revision: 3, knownAt: 4 }).impact
  assert.deepEqual([corrected.resolved, corrected.approvalReverified, corrected.approvalEvidenceRemoved], [['other', 'B'], [], ['B']])
  // The evaluator still reports the unverified edge at the corrected point.
  const now = evaluateAlternatives(reconstructAsOf(ledger, 3, { knownAt: 4 }).snapshot)
  assert.deepEqual(now.restoredInputEdges.map((e) => [e.from, e.to]), [['A', 'B']])
  assert.deepEqual(now.preserved[0].preservedBy[0].freshInputs, ['other'])
})
