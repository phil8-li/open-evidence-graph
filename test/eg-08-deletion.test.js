// EG-08: Deletion is a first-class change.
// The first four tests pin the exact Gate 1 failures found on 0.1 `main`.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyDeletion,
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  migrateToTombstoneSnapshot,
  validateSnapshot,
} from '../index.js'

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

const S = 'demo'
const std = (id, ...inputs) => ({ scope: S, id, version: '1', inputs })
const ver = (id, ...inputs) => ({
  scope: S,
  id,
  version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
const group = (mode, ...inputs) => ({
  mode,
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const tomb = (id, extra = {}) => ({ scope: S, id, state: 'deleted', deletedFromVersion: '1', ...extra })
const del = (id, extra = {}) => ({ scope: S, id, kind: 'delete', from: '1', ...extra })
const upd = (id, to = '2') => ({ scope: S, id, from: '1', to })
const graphOf = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })

const stdGraph = graphOf([std('primaryFeed'), std('report', 'primaryFeed')])
const versionedGraph = graphOf([ver('primaryFeed'), ver('report', 'primaryFeed')])
const altGraph = graphOf([
  alt('primaryFeed'),
  alt('mirrorFeed'),
  alt('dashboard', group('any-of', 'primaryFeed', 'mirrorFeed')),
  alt('strictReport', group('all-of', 'primaryFeed')),
  alt('independentReport', group('all-of', 'mirrorFeed')),
])

const ids = (list) => list.map((x) => x.id)
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}

// ---------------------------------------------------------------------------
// Gate 1 reproductions
// ---------------------------------------------------------------------------

test('EG-08 Gate 1.1: a deletion needs no `to` version; fake or empty `to` is still rejected', () => {
  // On 0.1 every one of these threw `invalid change`, so deletion was inexpressible.
  const deletion = del('primaryFeed')
  assert.deepEqual(ids(impact(stdGraph, [deletion]).affected), ['primaryFeed', 'report'])
  assert.deepEqual(ids(validateSnapshot(versionedGraph, [deletion]).affected), [
    'primaryFeed',
    'report',
  ])
  assert.deepEqual(ids(evaluateAlternatives(altGraph, [deletion]).affected), [
    'primaryFeed',
    'strictReport',
  ])
  assert.deepEqual(
    explainImpact(stdGraph, [deletion]).paths.map((p) => p.path),
    [['primaryFeed'], ['primaryFeed', 'report']],
  )
  assert.equal([...iterateCausalPaths(stdGraph, [deletion])].length, 2)

  // The three sentinel-free spellings that are not a typed deletion stay invalid.
  for (const bad of [
    { scope: S, id: 'primaryFeed', from: '1', to: null },
    { scope: S, id: 'primaryFeed', from: '1', to: undefined },
    { scope: S, id: 'primaryFeed', from: '1', to: '' },
  ]) {
    for (const call of [
      () => impact(stdGraph, [bad]),
      () => validateSnapshot(versionedGraph, [bad]),
      () => evaluateAlternatives(altGraph, [bad]),
      () => explainImpact(stdGraph, [bad]),
      () => iterateCausalPaths(stdGraph, [bad]),
    ]) {
      assert.equal(messageOf(call), 'invalid change')
    }
  }
})

test('EG-08 Gate 1.2: a deletion is distinguishable from an update and a deleted node is never fresh', () => {
  // On 0.1 a `to: '__DELETED__'` sentinel produced output identical to a version bump.
  const deleted = evaluateAlternatives(altGraph, [del('primaryFeed')])
  const updated = evaluateAlternatives(altGraph, [upd('primaryFeed')])
  assert.notDeepEqual(deleted.affected, updated.affected)
  assert.deepEqual(
    deleted.affected.map((a) => [a.id, a.reasons, a.assessment]),
    [
      ['primaryFeed', ['deletedNode', 'proposedChange'], 'provenInvalid'],
      ['strictReport', ['deletedInput', 'unsatisfiedGroup'], 'provenInvalid'],
    ],
  )
  assert.deepEqual(
    updated.affected.map((a) => [a.id, a.reasons, a.assessment]),
    [
      ['primaryFeed', ['proposedChange'], 'possibleImpact'],
      ['strictReport', ['unsatisfiedGroup'], 'possibleImpact'],
    ],
  )

  // On 0.1 a post-deletion snapshot with a sentinel version certified the deleted
  // node as fresh and mislabelled its dangling edges as stale.
  const post = applyDeletion(altGraph, [del('primaryFeed')])
  const res = evaluateAlternatives(post, [])
  assert.equal(res.fresh.includes('primaryFeed'), false)
  assert.deepEqual(res.fresh, ['mirrorFeed', 'dashboard', 'independentReport'])
  assert.deepEqual(res.staleEdges, [])
  assert.deepEqual(res.unknownVersionEdges, [])
  assert.deepEqual(
    res.deletedInputEdges.map((e) => [e.from, e.to, e.status]),
    [
      ['primaryFeed', 'dashboard', 'deletedInput'],
      ['primaryFeed', 'strictReport', 'deletedInput'],
    ],
  )
  assert.deepEqual(res.tombstones, [
    { id: 'primaryFeed', deletedFromVersion: '1', tombstoneAt: null, confirmed: true },
  ])

  // The sentinel workaround itself is unchanged 0.1 behaviour: an ordinary version string.
  const sentinel = graphOf([
    { ...alt('primaryFeed'), version: '__DELETED__' },
    alt('strictReport', group('all-of', 'primaryFeed')),
  ])
  const legacy = evaluateAlternatives(sentinel, [])
  assert.deepEqual(legacy.fresh, ['primaryFeed'])
  assert.equal(legacy.staleEdges.length, 1)
  assert.equal('tombstones' in legacy, false)
})

test('EG-08 Gate 1.3: a deleted node no longer has to be omitted; omission still fails unless reported', () => {
  const omittedStd = { scope: S, complete: false, nodes: [std('report', 'primaryFeed')] }
  const omittedVer = { scope: S, complete: false, nodes: [ver('report', 'primaryFeed')] }
  const omittedAlt = graphOf([
    alt('mirrorFeed'),
    alt('dashboard', group('any-of', 'primaryFeed', 'mirrorFeed')),
  ])

  // 0.1 contract preserved: an unresolved edge fails the whole call.
  assert.equal(messageOf(() => impact(omittedStd, [])), 'unresolved edge')
  assert.equal(messageOf(() => validateSnapshot(omittedVer, [])), 'unresolved edge')
  assert.equal(messageOf(() => evaluateAlternatives(omittedAlt, [])), 'unresolved edge')
  assert.equal(messageOf(() => explainImpact(omittedStd, [])), 'unresolved edge')
  assert.equal(
    messageOf(() => impact({ ...omittedStd, danglingReferences: 'reject' }, [])),
    'unresolved edge',
  )

  // A tombstone keeps the reference resolvable and the surviving alternative usable.
  const withTombstone = graphOf([
    tomb('primaryFeed'),
    alt('mirrorFeed'),
    alt('dashboard', group('any-of', 'primaryFeed', 'mirrorFeed')),
  ])
  const res = evaluateAlternatives(withTombstone, [])
  assert.deepEqual(res.fresh, ['mirrorFeed', 'dashboard'])
  // Nothing needs review: the only consumer is preserved, so the tombstone is
  // history. It is still reported, just not as affected and never as fresh.
  assert.deepEqual(res.affected, [])
  assert.deepEqual(ids(res.tombstones), ['primaryFeed'])
  assert.deepEqual(res.provenInvalidNodes, ['primaryFeed'])
  assert.deepEqual(res.preserved, [
    {
      id: 'dashboard',
      disturbedInputs: ['primaryFeed'],
      preservedBy: [{ groupIndex: 0, mode: 'any-of', freshInputs: ['mirrorFeed'] }],
    },
  ])

  // Opting in reports the omission instead of failing, and never calls it a deletion.
  const reported = validateSnapshot({ ...omittedVer, danglingReferences: 'report' }, [])
  assert.deepEqual(reported.danglingReferences, [
    {
      from: 'primaryFeed',
      to: 'report',
      consumedVersion: '1',
      status: 'dangling',
      resolution: 'unobserved',
    },
  ])
  assert.deepEqual(reported.deletedInputEdges, [])
  assert.deepEqual(reported.tombstones, [])
  assert.equal(reported.affected[0].provenInvalid, false)
  assert.deepEqual(reported.affected[0].origin, { kind: 'danglingReference', from: 'primaryFeed' })
})

test('EG-08 Gate 1.4: an incomplete manifest or unknown-after version never asserts deletion or a clean graph', () => {
  const unknownAfter = {
    scope: S,
    complete: false,
    nodes: [
      { scope: S, id: 'primaryFeed', version: null, groups: [] },
      alt('mirrorFeed'),
      alt('dashboard', group('any-of', 'primaryFeed', 'mirrorFeed')),
      alt('independentReport', group('all-of', 'mirrorFeed')),
    ],
  }
  // Still exactly the 0.1 answer: unknown, not deleted, nothing certified.
  const res = evaluateAlternatives(unknownAfter, [])
  assert.equal(res.complete, false)
  assert.deepEqual(res.fresh, [])
  assert.deepEqual(res.preserved, [])
  assert.deepEqual(ids(res.affected), ['dashboard'])
  assert.deepEqual(res.affected[0].origin, { kind: 'unknownVersionEdge', from: 'primaryFeed' })
  assert.equal('tombstones' in res, false)
  assert.equal(
    messageOf(() =>
      validateSnapshot(
        { ...unknownAfter, complete: true, nodes: [{ ...unknownAfter.nodes[0], inputs: [] }] },
        [],
      ),
    ),
    'invalid node',
  )

  // A clean subgraph on an incomplete manifest is still not certified.
  const cleanIncomplete = {
    scope: S,
    complete: false,
    nodes: [alt('mirrorFeed'), alt('independentReport', group('all-of', 'mirrorFeed'))],
  }
  assert.deepEqual(evaluateAlternatives(cleanIncomplete, []).fresh, [])

  // A deletion asserts confirmed removal, so an incomplete manifest refuses it.
  const incompleteStd = { ...stdGraph, complete: false }
  const incompleteVer = { ...versionedGraph, complete: false }
  const incompleteAlt = { ...altGraph, complete: false }
  for (const call of [
    () => impact(incompleteStd, [del('primaryFeed')]),
    () => validateSnapshot(incompleteVer, [del('primaryFeed')]),
    () => evaluateAlternatives(incompleteAlt, [del('primaryFeed')]),
    () => explainImpact(incompleteStd, [del('primaryFeed')]),
    () => iterateCausalPaths(incompleteStd, [del('primaryFeed')]),
    () => applyDeletion(incompleteAlt, [del('primaryFeed')]),
  ]) {
    assert.equal(messageOf(call), 'unconfirmed deletion')
  }

  // The fix: a complete manifest with a tombstone asserts the deletion AND
  // certifies everything the deletion does not touch.
  const confirmed = evaluateAlternatives(applyDeletion(altGraph, [del('primaryFeed')]), [])
  assert.equal(confirmed.complete, true)
  assert.deepEqual(confirmed.fresh, ['mirrorFeed', 'dashboard', 'independentReport'])
  assert.deepEqual(ids(confirmed.preserved), ['dashboard'])
  assert.deepEqual(confirmed.provenInvalidNodes, ['primaryFeed', 'strictReport'])
})

// ---------------------------------------------------------------------------
// Deletion change contract
// ---------------------------------------------------------------------------

test('EG-08: malformed deletion changes are rejected before any result', () => {
  const calls = (change) => [
    () => impact(stdGraph, [change]),
    () => validateSnapshot(versionedGraph, [change]),
    () => evaluateAlternatives(altGraph, [change]),
    () => explainImpact(stdGraph, [change]),
    () => iterateCausalPaths(stdGraph, [change]),
  ]
  const malformed = [
    del('primaryFeed', { to: '2' }), // a deletion has no target version
    del('primaryFeed', { to: null }),
    del('primaryFeed', { to: '' }),
    del('primaryFeed', { from: '' }), // empty from
    del('primaryFeed', { from: '   ' }),
    del('primaryFeed', { from: undefined }),
    del('primaryFeed', { from: '0' }), // stale precondition
    del('primaryFeed', { scope: 'other' }),
    del('missing'),
    del('primaryFeed', { tombstoneAt: '' }),
    del('primaryFeed', { tombstoneAt: 7 }),
    { ...del('primaryFeed'), kind: 'deleted' }, // unknown discriminator
    { ...del('primaryFeed'), kind: 'remove' },
    { ...upd('primaryFeed'), kind: 'DELETE' },
    { ...upd('primaryFeed'), kind: null },
    { ...upd('primaryFeed'), kind: 1 },
  ]
  for (const change of malformed) {
    for (const call of calls(change)) assert.equal(messageOf(call), 'invalid change')
  }
  // A node cannot be both updated and deleted, or deleted twice, in one call.
  for (const call of [
    () => impact(stdGraph, [del('primaryFeed'), del('primaryFeed')]),
    () => impact(stdGraph, [upd('primaryFeed'), del('primaryFeed')]),
    () => validateSnapshot(versionedGraph, [del('primaryFeed'), upd('primaryFeed')]),
  ]) {
    assert.equal(messageOf(call), 'invalid change')
  }
  // Malformed input is reported before the incomplete-manifest refusal.
  assert.equal(
    messageOf(() => impact({ ...stdGraph, complete: false }, [del('primaryFeed', { to: '2' })])),
    'invalid change',
  )
  // An explicit `to: undefined` is the same as no `to`.
  assert.equal(impact(stdGraph, [del('primaryFeed', { to: undefined })]).affected.length, 2)
})

test('EG-08: `lifecycle: true` opts a snapshot with no tombstone into lifecycle-aware results', () => {
  const plain = graphOf([alt('a'), alt('b', group('all-of', 'a'))])
  const legacy = evaluateAlternatives(plain, [])
  const opted = evaluateAlternatives({ ...plain, lifecycle: true }, [])
  assert.equal('tombstones' in legacy, false)
  assert.deepEqual(opted.tombstones, [])
  assert.deepEqual(opted.deletedInputEdges, [])
  assert.deepEqual(opted.danglingReferences, [])
  assert.deepEqual(opted.provenInvalidNodes, [])
  assert.deepEqual(opted.fresh, legacy.fresh)
  // `lifecycle: false` is the default, and the key only accepts a boolean.
  assert.deepEqual(evaluateAlternatives({ ...plain, lifecycle: false }, []), legacy)
  assert.deepEqual(impact({ ...graphOf([std('a')]), lifecycle: true }, []), {
    complete: true,
    affected: [],
    deletions: [],
    danglingReferences: [],
  })
  assert.deepEqual(validateSnapshot({ ...graphOf([ver('a')]), lifecycle: true }, []).tombstones, [])
  assert.deepEqual(explainImpact({ ...graphOf([std('a')]), lifecycle: true }, []).deletedRoots, [])
  for (const bad of ['yes', 1, null]) {
    assert.equal(messageOf(() => impact({ ...graphOf([std('a')]), lifecycle: bad }, [])), 'invalid graph')
  }
  // The opt-in survives the snapshot helpers.
  assert.equal(applyDeletion({ ...plain, lifecycle: true }, []).lifecycle, true)
})

test('EG-08: explicit `kind: "update"` is the 0.1 update with lifecycle-aware output', () => {
  const g = graphOf([std('a'), std('b', 'a')])
  const legacy = impact(g, [upd('a')])
  const explicit = impact(g, [{ ...upd('a'), kind: 'update' }])
  assert.deepEqual(legacy, { complete: true, affected: [{ id: 'a', via: null }, { id: 'b', via: 'a' }] })
  assert.deepEqual(explicit, {
    complete: true,
    affected: [
      { id: 'a', via: null, cause: 'proposedChange' },
      { id: 'b', via: 'a', cause: 'transitive' },
    ],
    deletions: [],
    danglingReferences: [],
  })
  // A no-op explicit update is still filtered.
  assert.deepEqual(impact(g, [{ ...upd('a', '1'), kind: 'update' }]).affected, [])
})

// ---------------------------------------------------------------------------
// Pre-delete impact semantics
// ---------------------------------------------------------------------------

test('EG-08 acceptance: data -> plot -> report; deleting data exposes both downstream witnesses with a deletion cause', () => {
  const g = deepFreeze(graphOf([std('data'), std('plot', 'data'), std('report', 'plot')]))
  const changes = deepFreeze([del('data', { tombstoneAt: 'rev-7' })])

  assert.deepEqual(impact(g, changes), {
    complete: true,
    affected: [
      { id: 'data', via: null, cause: 'deletedNode' },
      { id: 'plot', via: 'data', cause: 'deletedInput' },
      { id: 'report', via: 'plot', cause: 'deletedUpstream' },
    ],
    deletions: [
      {
        id: 'data',
        source: 'change',
        deletedFromVersion: '1',
        tombstoneAt: 'rev-7',
        confirmed: true,
      },
    ],
    danglingReferences: [],
  })

  assert.deepEqual(explainImpact(g, changes), {
    complete: true,
    roots: ['data'],
    omittedRoots: [],
    deletedRoots: ['data'],
    paths: [
      { root: 'data', target: 'data', path: ['data'], depth: 0, cause: 'deletedNode' },
      { root: 'data', target: 'plot', path: ['data', 'plot'], depth: 1, cause: 'deletedInput' },
      {
        root: 'data',
        target: 'report',
        path: ['data', 'plot', 'report'],
        depth: 2,
        cause: 'deletedUpstream',
      },
    ],
    truncated: false,
    reasons: [],
    stats: { visitedSteps: 3, emittedPaths: 3, cyclesSkipped: 0, examinedEdges: 2 },
  })

  // The post-delete snapshot gives the same answer: the edges into the tombstone
  // are kept, so nothing downstream is lost when the node is removed.
  const post = applyDeletion(g, changes)
  assert.deepEqual(post, {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'data', state: 'deleted', deletedFromVersion: '1', tombstoneAt: 'rev-7', inputs: [], formerInputs: [] },
      { scope: S, id: 'plot', version: '1', inputs: ['data'] },
      { scope: S, id: 'report', version: '1', inputs: ['plot'] },
    ],
  })
  const after = impact(post, [])
  assert.deepEqual(after.affected, impact(g, changes).affected)
  assert.deepEqual(after.deletions, [
    { id: 'data', source: 'tombstone', deletedFromVersion: '1', tombstoneAt: 'rev-7', confirmed: true },
  ])
  assert.deepEqual(
    explainImpact(post, [], { targets: ['report'] }).paths,
    [{ root: 'data', target: 'report', path: ['data', 'plot', 'report'], depth: 2, cause: 'deletedUpstream' }],
  )
})

test('EG-08 acceptance: validateSnapshot evaluates a proposed deletion against the pre-delete snapshot', () => {
  const g = deepFreeze(graphOf([ver('data'), ver('plot', 'data'), ver('report', 'plot'), ver('other')]))
  const res = validateSnapshot(g, [del('data')])
  assert.deepEqual(res.snapshotImpact, [])
  assert.deepEqual(res.proposedChanges, [
    { scope: S, id: 'data', kind: 'delete', from: '1', tombstoneAt: null },
  ])
  assert.deepEqual(
    res.affected.map((a) => [a.id, a.via, a.causes, a.assessment, a.provenInvalid]),
    [
      ['data', null, ['deletedNode', 'proposedChange'], 'provenInvalid', true],
      ['plot', 'data', ['deletedInput', 'transitive'], 'provenInvalid', true],
      ['report', 'plot', ['deletedUpstream', 'transitive'], 'provenInvalid', true],
    ],
  )
  assert.deepEqual(res.affected[1].deletedInputs, [
    {
      from: 'data',
      to: 'plot',
      consumedVersion: '1',
      deletedFromVersion: '1',
      tombstoneAt: null,
      status: 'deletedInput',
      confirmed: true,
      proposed: true,
    },
  ])
  // Snapshot-level edge lists describe the recorded snapshot only.
  assert.deepEqual(res.deletedInputEdges, [])
  assert.equal(res.hasDeletedInputs, false)

  // An update of the same node is only ever possible impact.
  const updated = validateSnapshot(g, [upd('data')])
  assert.deepEqual(
    updated.affected.map((a) => [a.id, a.assessment, a.provenInvalid]),
    [
      ['data', 'possibleImpact', false],
      ['plot', 'possibleImpact', false],
      ['report', 'possibleImpact', false],
    ],
  )
})

test('EG-08: a deletion witness outranks an update witness and roots at the deleted node', () => {
  // `plot` is one hop from the update root `style` and one hop from deleted `data`.
  const g = graphOf([std('style'), std('data'), std('plot', 'style', 'data'), std('report', 'plot')])
  const res = impact(g, [upd('style'), del('data')])
  assert.deepEqual(res.affected, [
    { id: 'data', via: null, cause: 'deletedNode' },
    { id: 'plot', via: 'data', cause: 'deletedInput' },
    { id: 'report', via: 'plot', cause: 'deletedUpstream' },
    { id: 'style', via: null, cause: 'proposedChange' },
  ])

  const vg = graphOf([ver('style'), ver('data'), ver('plot', 'style', 'data'), ver('report', 'plot')])
  const vres = validateSnapshot(vg, [upd('style'), del('data')])
  assert.deepEqual(
    vres.affected.map((a) => [a.id, a.via]),
    [
      ['data', null],
      ['plot', 'data'],
      ['report', 'plot'],
      ['style', null],
    ],
  )
})

test('EG-08: a node being deleted starts a path and never appears inside one', () => {
  // a -> b -> c with `a` updated and `b` deleted: `a` cannot reach `c` through `b`.
  const g = graphOf([std('a'), std('b', 'a'), std('c', 'b'), std('d', 'a')])
  const res = explainImpact(g, [upd('a'), del('b')])
  assert.deepEqual(res.roots, ['b', 'a'])
  assert.deepEqual(res.deletedRoots, ['b'])
  assert.deepEqual(
    res.paths.map((p) => [p.path.join('>'), p.cause]),
    [
      ['b', 'deletedNode'],
      ['b>c', 'deletedInput'],
      ['a', 'proposedChange'],
      ['a>d', 'transitive'],
    ],
  )
  assert.equal(res.truncated, false)

  // Target pruning does not walk backwards through the deleted node either.
  const targeted = explainImpact(g, [upd('a'), del('b')], { targets: ['c'] })
  assert.deepEqual(targeted.paths.map((p) => p.path), [['b', 'c']])
  assert.equal(targeted.truncated, false)

  const it = iterateCausalPaths(g, [upd('a'), del('b')], { roots: ['b'] })
  assert.deepEqual(it.deletedRoots, ['b'])
  assert.deepEqual([...it].map((p) => p.target), ['b', 'c'])
  assert.throws(() => iterateCausalPaths(g, [upd('a'), del('b')], { roots: ['c'] }), {
    message: 'invalid options',
  })
})

// ---------------------------------------------------------------------------
// Tombstones in snapshots
// ---------------------------------------------------------------------------

test('EG-08: validateSnapshot reports deleted, dangling, stale and unknown edges in disjoint lists', () => {
  const g = deepFreeze({
    scope: S,
    complete: true,
    danglingReferences: 'report',
    nodes: [
      tomb('gone', { tombstoneAt: '2026-01-01' }),
      { scope: S, id: 'moved', version: '2', inputs: [] },
      ver('same'),
      {
        scope: S,
        id: 'report',
        version: '1',
        inputs: [
          { id: 'gone', consumedVersion: '1' },
          { id: 'moved', consumedVersion: '1' },
          { id: 'same', consumedVersion: '1' },
          { id: 'never', consumedVersion: '1' },
        ],
      },
      ver('summary', 'report'),
      ver('clean', 'same'),
    ],
  })
  const res = validateSnapshot(g, [])
  assert.deepEqual(res.staleEdges, [
    { from: 'moved', to: 'report', consumedVersion: '1', currentVersion: '2', status: 'stale' },
  ])
  assert.deepEqual(res.unknownVersionEdges, [])
  assert.deepEqual(res.deletedInputEdges, [
    {
      from: 'gone',
      to: 'report',
      consumedVersion: '1',
      deletedFromVersion: '1',
      tombstoneAt: '2026-01-01',
      status: 'deletedInput',
      confirmed: true,
      proposed: false,
    },
  ])
  assert.deepEqual(res.danglingReferences, [
    { from: 'never', to: 'report', consumedVersion: '1', status: 'dangling', resolution: 'missingNode' },
  ])
  assert.deepEqual(
    [res.hasStaleEdges, res.hasUnknownVersions, res.hasDeletedInputs, res.hasDanglingReferences],
    [true, false, true, true],
  )
  assert.deepEqual(res.tombstones, [
    { id: 'gone', deletedFromVersion: '1', tombstoneAt: '2026-01-01', confirmed: true },
  ])
  assert.deepEqual(
    res.snapshotImpact.map((a) => [a.id, a.via, a.causes, a.provenInvalid]),
    [
      ['gone', null, ['deletedNode'], true],
      ['report', 'gone', ['deletedInput', 'danglingReference', 'staleEdge', 'transitive'], true],
      ['summary', 'report', ['deletedUpstream', 'transitive'], true],
    ],
  )
  assert.deepEqual(res.affected, res.snapshotImpact)
  // `clean` and `same` are untouched.
  assert.equal(ids(res.affected).includes('clean'), false)
})

test('EG-08: a missing prerequisite on a complete manifest is proven; a version change is only possible impact', () => {
  const dangling = graphOf([ver('report', 'never'), ver('summary', 'report')], {
    danglingReferences: 'report',
  })
  const proven = validateSnapshot(dangling, [])
  assert.deepEqual(
    proven.affected.map((a) => [a.id, a.via, a.origin, a.causes, a.assessment]),
    [
      ['report', null, { kind: 'danglingReference', from: 'never' }, ['danglingReference'], 'provenInvalid'],
      ['summary', 'report', null, ['transitive'], 'provenInvalid'],
    ],
  )
  const unobserved = validateSnapshot({ ...dangling, complete: false }, [])
  assert.deepEqual(
    unobserved.affected.map((a) => [a.id, a.assessment, a.provenInvalid]),
    [
      ['report', 'possibleImpact', false],
      ['summary', 'possibleImpact', false],
    ],
  )
  assert.equal(unobserved.danglingReferences[0].resolution, 'unobserved')

  const stdDangling = { ...graphOf([std('report', 'never'), std('summary', 'report')]), danglingReferences: 'report' }
  assert.deepEqual(impact(stdDangling, []), {
    complete: true,
    affected: [
      { id: 'report', via: null, cause: 'danglingReference' },
      { id: 'summary', via: 'report', cause: 'transitive' },
    ],
    deletions: [],
    danglingReferences: [{ from: 'never', to: 'report', status: 'dangling', resolution: 'missingNode' }],
  })
  assert.deepEqual(
    explainImpact(stdDangling, []).paths.map((p) => [p.path.join('>'), p.cause]),
    [
      ['report', 'danglingReference'],
      ['report>summary', 'transitive'],
    ],
  )
})

test('EG-08 acceptance: a surviving any-of alternative preserves its consumer; a deleted shared prerequisite affects every dependent', () => {
  // `shared` feeds both alternatives of `dashboard`; `primary` is only one alternative.
  const g = deepFreeze(
    graphOf([
      alt('shared'),
      alt('primary', group('all-of', 'shared')),
      alt('mirror', group('all-of', 'shared')),
      alt('independent'),
      alt('dashboard', group('any-of', 'primary', 'mirror')),
      alt('audit', group('any-of', 'primary', 'independent')),
      alt('strict', group('all-of', 'primary', 'independent')),
    ]),
  )

  const onePath = evaluateAlternatives(g, [del('primary')])
  assert.deepEqual(onePath.fresh, ['shared', 'mirror', 'independent', 'dashboard', 'audit'])
  assert.deepEqual(ids(onePath.preserved), ['dashboard', 'audit'])
  assert.deepEqual(onePath.provenInvalidNodes, ['primary', 'strict'])
  assert.deepEqual(
    onePath.affected.map((a) => [a.id, a.via, a.reasons]),
    [
      ['primary', null, ['deletedNode', 'proposedChange']],
      ['strict', 'primary', ['deletedInput', 'unsatisfiedGroup']],
    ],
  )

  const sharedGone = evaluateAlternatives(g, [del('shared')])
  // Both alternatives of `dashboard` need `shared`, so nothing preserves it.
  assert.deepEqual(sharedGone.fresh, ['independent', 'audit'])
  assert.deepEqual(ids(sharedGone.preserved), ['audit'])
  assert.deepEqual(sharedGone.provenInvalidNodes, ['shared', 'primary', 'mirror', 'dashboard', 'strict'])
  assert.deepEqual(
    sharedGone.affected.map((a) => [a.id, a.via, a.reasons, a.assessment]),
    [
      ['shared', null, ['deletedNode', 'proposedChange'], 'provenInvalid'],
      ['primary', 'shared', ['deletedInput', 'unsatisfiedGroup'], 'provenInvalid'],
      ['mirror', 'shared', ['deletedInput', 'unsatisfiedGroup'], 'provenInvalid'],
      ['dashboard', 'primary', ['deletedUpstream', 'unsatisfiedGroup'], 'provenInvalid'],
      ['strict', 'primary', ['deletedUpstream', 'unsatisfiedGroup'], 'provenInvalid'],
    ],
  )

  // The post-delete snapshot agrees.
  const post = evaluateAlternatives(applyDeletion(g, [del('shared')]), [])
  assert.deepEqual(post.fresh, sharedGone.fresh)
  assert.deepEqual(post.provenInvalidNodes, sharedGone.provenInvalidNodes)
  assert.deepEqual(ids(post.affected), ids(sharedGone.affected))
})

test('EG-08: provenInvalid needs a confirmed absent prerequisite on every alternative', () => {
  // any-of(deleted, stale): the stale alternative may still be usable after review.
  const g = graphOf([
    tomb('gone'),
    { scope: S, id: 'moved', version: '2', groups: [] },
    alt('consumer', group('any-of', 'gone', 'moved')),
    alt('both', group('any-of', 'gone'), group('all-of', 'moved')),
  ])
  const res = evaluateAlternatives(g, [])
  assert.deepEqual(
    res.affected.map((a) => [a.id, a.via, a.reasons, a.assessment]),
    [
      ['gone', null, ['deletedNode'], 'provenInvalid'],
      ['consumer', 'gone', ['deletedInput', 'staleEdge', 'unsatisfiedGroup'], 'possibleImpact'],
      ['both', 'gone', ['deletedInput', 'staleEdge', 'unsatisfiedGroup'], 'provenInvalid'],
    ],
  )
  assert.deepEqual(res.provenInvalidNodes, ['gone', 'both'])
  assert.deepEqual(res.fresh, ['moved'])

  // A cycle cannot prove itself invalid, just as it cannot prove itself fresh.
  const cycle = graphOf([
    tomb('gone'),
    alt('x', group('any-of', 'gone', 'y')),
    alt('y', group('any-of', 'x')),
  ])
  const cyc = evaluateAlternatives(cycle, [])
  assert.deepEqual(cyc.provenInvalidNodes, ['gone'])
  assert.deepEqual(cyc.fresh, [])
  assert.deepEqual(cyc.unresolvedCycleNodes, ['x', 'y'])
  assert.deepEqual(
    cyc.affected.map((a) => [a.id, a.assessment]),
    [
      ['gone', 'provenInvalid'],
      ['x', 'possibleImpact'],
      ['y', 'possibleImpact'],
    ],
  )

  // Dangling alternatives on a complete manifest count as absent.
  const missing = graphOf(
    [alt('live'), alt('kept', group('any-of', 'never', 'live')), alt('lost', group('any-of', 'never'))],
    { danglingReferences: 'report' },
  )
  const miss = evaluateAlternatives(missing, [])
  assert.deepEqual(miss.fresh, ['live', 'kept'])
  assert.deepEqual(miss.provenInvalidNodes, ['lost'])
  assert.deepEqual(miss.danglingReferences.map((d) => [d.from, d.to, d.resolution]), [
    ['never', 'kept', 'missingNode'],
    ['never', 'lost', 'missingNode'],
  ])
  assert.deepEqual(miss.affected[0].origin, { kind: 'danglingReference', from: 'never' })
})

test('EG-08: a tombstone on an incomplete manifest is reported unconfirmed and never proves anything', () => {
  const g = {
    scope: S,
    complete: false,
    nodes: [tomb('gone'), ver('plot', 'gone'), ver('report', 'plot'), ver('other')],
  }
  const res = validateSnapshot(g, [])
  assert.deepEqual(res.tombstones, [
    { id: 'gone', deletedFromVersion: '1', tombstoneAt: null, confirmed: false },
  ])
  assert.equal(res.deletedInputEdges[0].confirmed, false)
  assert.deepEqual(
    res.affected.map((a) => [a.id, a.causes, a.assessment, a.provenInvalid]),
    [
      ['gone', ['deletedNode'], 'possibleImpact', false],
      ['plot', ['deletedInput', 'transitive'], 'possibleImpact', false],
      ['report', ['deletedUpstream', 'transitive'], 'possibleImpact', false],
    ],
  )

  const a = {
    scope: S,
    complete: false,
    nodes: [tomb('gone'), alt('mirror'), alt('dash', group('any-of', 'gone', 'mirror'))],
  }
  const ares = evaluateAlternatives(a, [])
  assert.deepEqual(ares.fresh, [])
  assert.deepEqual(ares.preserved, [])
  assert.deepEqual(ares.provenInvalidNodes, [])
  assert.deepEqual(ares.tombstones[0].confirmed, false)
  assert.deepEqual(
    ares.affected.map((x) => [x.id, x.provenInvalid]),
    [
      ['gone', false],
      ['dash', false],
    ],
  )
  assert.equal(impact({ scope: S, complete: false, nodes: [tomb('gone'), std('plot', 'gone')] }, []).deletions[0].confirmed, false)
})

test('EG-08: tombstone shape is validated and a tombstone cannot be changed', () => {
  const base = [std('plot', 'gone')]
  const bad = [
    { ...tomb('gone'), version: '1' }, // a tombstone has no current version
    { ...tomb('gone'), inputs: ['plot'] }, // or dependencies
    { ...tomb('gone'), groups: [{ mode: 'all-of', inputs: [] }] },
    { ...tomb('gone'), inputs: 'none' },
    { ...tomb('gone'), deletedFromVersion: '' },
    { ...tomb('gone'), deletedFromVersion: 3 },
    { ...tomb('gone'), tombstoneAt: '' },
    { ...tomb('gone'), scope: 'other' },
    { ...tomb('gone'), id: '' },
    { ...std('gone'), state: 'removed' }, // unknown discriminator
    { ...std('gone'), state: null },
    { ...std('gone'), state: 'DELETED' },
  ]
  for (const node of bad) {
    assert.equal(messageOf(() => impact(graphOf([node, ...base]), [])), 'invalid node')
  }
  assert.equal(messageOf(() => impact(graphOf([tomb('gone'), tomb('gone'), ...base]), [])), 'invalid node')
  assert.equal(messageOf(() => impact(graphOf([std('gone'), tomb('gone')]), [])), 'invalid node')

  // Accepted spellings: explicit live state, null version, empty arrays, unknown last version.
  const ok = graphOf([
    { ...std('live'), state: 'live' },
    { scope: S, id: 'gone', state: 'deleted', version: null, inputs: [], groups: [], deletedFromVersion: null },
    std('plot', 'gone', 'live'),
  ])
  assert.deepEqual(impact(ok, []).affected, [
    { id: 'gone', via: null, cause: 'deletedNode' },
    { id: 'plot', via: 'gone', cause: 'deletedInput' },
  ])
  assert.deepEqual(impact(ok, []).deletions[0].deletedFromVersion, null)

  // No change of any kind may target a tombstone.
  const g = graphOf([tomb('gone'), ver('plot', 'gone')])
  for (const change of [del('gone'), upd('gone'), { ...upd('gone'), kind: 'update' }]) {
    assert.equal(messageOf(() => validateSnapshot(g, [change])), 'invalid change')
  }
})

test('EG-08: a recorded tombstone is listed as affected only while it explains an affected consumer', () => {
  // Unreferenced tombstone: pure history in every API.
  const orphanStd = graphOf([tomb('gone'), std('a'), std('b', 'a')])
  assert.deepEqual(impact(orphanStd, []).affected, [])
  assert.deepEqual(ids(impact(orphanStd, []).deletions), ['gone'])
  assert.deepEqual(explainImpact(orphanStd, []).roots, [])
  const orphanVer = validateSnapshot(graphOf([tomb('gone'), ver('a'), ver('b', 'a')]), [])
  assert.deepEqual(orphanVer.affected, [])
  assert.deepEqual(ids(orphanVer.tombstones), ['gone'])
  const orphanAlt = evaluateAlternatives(graphOf([tomb('gone'), alt('a'), alt('b', group('all-of', 'a'))]), [])
  assert.deepEqual(orphanAlt.affected, [])
  assert.deepEqual(orphanAlt.fresh, ['a', 'b'])

  // A proposed deletion is a change root and is always listed, as in 0.1.
  assert.deepEqual(impact(graphOf([std('a'), std('b')]), [del('a')]).affected, [
    { id: 'a', via: null, cause: 'deletedNode' },
  ])

  // One preserved consumer and one affected consumer: the tombstone is listed
  // because it roots the affected consumer's witness.
  const mixed = evaluateAlternatives(
    graphOf([
      tomb('gone'),
      alt('mirror'),
      alt('kept', group('any-of', 'gone', 'mirror')),
      alt('lost', group('all-of', 'gone')),
    ]),
    [],
  )
  assert.deepEqual(
    mixed.affected.map((a) => [a.id, a.via]),
    [
      ['gone', null],
      ['lost', 'gone'],
    ],
  )
  assert.deepEqual(ids(mixed.preserved), ['kept'])
})

// ---------------------------------------------------------------------------
// Helpers and migration
// ---------------------------------------------------------------------------

test('EG-08: applyDeletion keeps declaration order, drops the deleted node\'s own inputs, and never mutates', () => {
  const g = deepFreeze(
    graphOf([alt('src'), alt('mid', group('all-of', 'src')), alt('leaf', group('any-of', 'mid', 'src'))]),
  )
  const before = JSON.stringify(g)
  const out = applyDeletion(g, deepFreeze([del('mid', { tombstoneAt: 't1' })]))
  assert.equal(JSON.stringify(g), before)
  assert.deepEqual(out, {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'src', version: '1', groups: [] },
      {
        scope: S,
        id: 'mid',
        state: 'deleted',
        deletedFromVersion: '1',
        tombstoneAt: 't1',
        groups: [],
        formerGroups: [{ mode: 'all-of', inputs: [{ id: 'src', consumedVersion: '1' }] }],
      },
      {
        scope: S,
        id: 'leaf',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'mid', consumedVersion: '1' },
              { id: 'src', consumedVersion: '1' },
            ],
          },
        ],
      },
    ],
  })
  // The result shares no structure with the input.
  out.nodes[2].groups[0].inputs[0].consumedVersion = 'changed'
  assert.equal(g.nodes[2].groups[0].inputs[0].consumedVersion, '1')

  // Only deletions are accepted, each against a live node at the stated version.
  for (const bad of [[upd('src')], [del('src', { from: '9' })], [del('nope')], [del('mid'), del('mid')], [null]]) {
    assert.equal(messageOf(() => applyDeletion(g, bad)), 'invalid change')
  }
  assert.equal(messageOf(() => applyDeletion(out, [del('mid')])), 'invalid change')
  assert.equal(messageOf(() => applyDeletion(g, null)), 'invalid change')
  assert.equal(messageOf(() => applyDeletion(null, [])), 'invalid graph')

  // Deletions compose: the second call sees the first tombstone.
  const twice = applyDeletion(out, [del('src')])
  assert.deepEqual(evaluateAlternatives(twice, []).provenInvalidNodes, ['src', 'mid', 'leaf'])
  assert.deepEqual(applyDeletion(g, []), JSON.parse(before))
})

test('EG-08 migration: a pre-tombstone snapshot upgrades without guessing', () => {
  // 0.1 callers either stored a sentinel version or omitted the deleted node.
  const legacy = deepFreeze(
    graphOf([
      { ...ver('primaryFeed'), version: '__DELETED__' },
      ver('report', 'primaryFeed'),
      ver('chart', 'rawData'),
      ver('table', 'unknownThing'),
    ]),
  )
  assert.equal(messageOf(() => validateSnapshot(legacy, [])), 'unresolved edge')

  const migrated = migrateToTombstoneSnapshot(legacy, {
    sentinelVersions: ['__DELETED__'],
    deleted: [{ id: 'rawData', deletedFromVersion: '4', tombstoneAt: 'rev-9' }],
  })
  assert.deepEqual(migrated.tombstones, [
    { id: 'primaryFeed', deletedFromVersion: null, tombstoneAt: null, origin: 'sentinelVersion' },
    { id: 'rawData', deletedFromVersion: '4', tombstoneAt: 'rev-9', origin: 'danglingReference' },
  ])
  // A reference nobody declared deleted is returned, not converted.
  assert.deepEqual(migrated.unresolvedReferences, [{ from: 'unknownThing', to: 'table' }])
  assert.deepEqual(migrated.graph.nodes.map((n) => [n.id, n.state ?? 'live']), [
    ['primaryFeed', 'deleted'],
    ['report', 'live'],
    ['chart', 'live'],
    ['table', 'live'],
    ['rawData', 'deleted'],
  ])
  assert.equal(messageOf(() => validateSnapshot(migrated.graph, [])), 'unresolved edge')

  const res = validateSnapshot({ ...migrated.graph, danglingReferences: 'report' }, [])
  assert.deepEqual(res.staleEdges, [])
  assert.deepEqual(res.deletedInputEdges.map((e) => [e.from, e.to, e.deletedFromVersion]), [
    ['primaryFeed', 'report', null],
    ['rawData', 'chart', '4'],
  ])
  assert.deepEqual(res.danglingReferences.map((e) => [e.from, e.to]), [['unknownThing', 'table']])

  // A declared deletion of a node that is still present replaces it in place.
  const present = migrateToTombstoneSnapshot(graphOf([std('a'), std('b', 'a')]), {
    deleted: [{ id: 'a' }],
  })
  assert.deepEqual(present.graph.nodes[0], {
    scope: S,
    id: 'a',
    state: 'deleted',
    deletedFromVersion: '1',
    inputs: [],
  })
  assert.deepEqual(present.tombstones[0].origin, 'declared')

  // Nothing to migrate is a normalized copy; an incomplete manifest cannot confirm anything.
  assert.deepEqual(migrateToTombstoneSnapshot(graphOf([std('a')])).tombstones, [])
  assert.equal(
    messageOf(() =>
      migrateToTombstoneSnapshot({ ...graphOf([std('a')]), complete: false }, { deleted: [{ id: 'a' }] }),
    ),
    'unconfirmed deletion',
  )
  for (const options of [
    null,
    [],
    { deleted: 'a' },
    { deleted: [{ id: 'zzz' }] }, // neither present nor referenced
    { deleted: [{ id: 'a' }, { id: 'a' }] },
    { deleted: [{ id: '' }] },
    { sentinelVersions: [''] },
    { sentinelVersions: ['x', 'x'] },
    { typo: true },
  ]) {
    assert.equal(messageOf(() => migrateToTombstoneSnapshot(graphOf([std('a')]), options)), 'invalid options')
  }
})

// ---------------------------------------------------------------------------
// Compatibility, trust boundary and scale
// ---------------------------------------------------------------------------

test('EG-08 compatibility: 0.1-shaped calls return exactly the 0.1 result keys', () => {
  const change = upd('primaryFeed')
  assert.deepEqual(Object.keys(impact(stdGraph, [change])), ['complete', 'affected'])
  assert.deepEqual(Object.keys(impact(stdGraph, [change]).affected[0]), ['id', 'via'])
  const v = validateSnapshot(versionedGraph, [change])
  assert.deepEqual(Object.keys(v), [
    'complete',
    'hasStaleEdges',
    'hasUnknownVersions',
    'staleEdges',
    'unknownVersionEdges',
    'snapshotImpact',
    'proposedChanges',
    'affected',
  ])
  assert.deepEqual(Object.keys(v.affected[0]), [
    'id',
    'via',
    'origin',
    'assessment',
    'provenInvalid',
    'causes',
    'staleInputs',
    'unknownVersionInputs',
  ])
  assert.deepEqual(v.proposedChanges, [change])
  const a = evaluateAlternatives(altGraph, [change])
  assert.deepEqual(Object.keys(a), [
    'complete',
    'cycleSemantics',
    'staleEdges',
    'unknownVersionEdges',
    'affected',
    'preserved',
    'fresh',
    'unresolvedCycleNodes',
  ])
  assert.ok(a.affected.every((x) => x.assessment === 'possibleImpact' && x.provenInvalid === false))
  const e = explainImpact(stdGraph, [change])
  assert.deepEqual(Object.keys(e), ['complete', 'roots', 'omittedRoots', 'paths', 'truncated', 'reasons', 'stats'])
  assert.deepEqual(Object.keys(e.paths[0]), ['root', 'target', 'path', 'depth'])
})

test('EG-08 trust boundary: lifecycle errors are fixed strings that never leak caller values', () => {
  const secret = 'SECRET-node-7f3a'
  const g = graphOf([std(secret), std('consumer', secret)])
  const cases = [
    () => impact(g, [{ scope: S, id: secret, kind: 'delete', from: 'SECRET-version' }]),
    () => impact(g, [{ scope: S, id: secret, kind: 'SECRET-kind', from: '1' }]),
    () => impact({ ...g, complete: false }, [{ scope: S, id: secret, kind: 'delete', from: '1' }]),
    () => impact({ ...g, danglingReferences: 'SECRET-policy' }, []),
    () => impact(graphOf([{ ...std(secret), state: 'SECRET-state' }]), []),
    () => impact(graphOf([{ scope: S, id: secret, state: 'deleted', version: 'SECRET-version' }]), []),
    () => validateSnapshot(graphOf([ver('consumer', secret)]), []),
    () => applyDeletion(g, [{ scope: S, id: secret, kind: 'delete', from: 'SECRET-version' }]),
    () => migrateToTombstoneSnapshot(g, { deleted: [{ id: 'SECRET-missing' }] }),
    () => migrateToTombstoneSnapshot(g, { 'SECRET-option': 1 }),
  ]
  const allowed = new Set([
    'invalid change',
    'invalid graph',
    'invalid node',
    'invalid options',
    'unresolved edge',
    'unconfirmed deletion',
  ])
  for (const call of cases) {
    const message = messageOf(call)
    assert.ok(allowed.has(message), `unexpected message: ${message}`)
    assert.equal(message.includes('SECRET'), false)
  }
})

test('EG-08: prototype-key IDs, accessor inputs and frozen snapshots are safe with tombstones', () => {
  const g = deepFreeze(
    graphOf([
      { scope: S, id: '__proto__', state: 'deleted', deletedFromVersion: '1' },
      alt('constructor', group('all-of', '__proto__')),
      alt('toString', group('any-of', 'constructor', 'hasOwnProperty')),
      alt('hasOwnProperty'),
    ]),
  )
  const res = evaluateAlternatives(g, [])
  assert.deepEqual(res.fresh, ['toString', 'hasOwnProperty'])
  assert.deepEqual(res.provenInvalidNodes, ['__proto__', 'constructor'])
  assert.deepEqual(evaluateAlternatives(g, []), res)

  // A tombstone's fields are read once, so an accessor cannot change its answer mid-call.
  let reads = 0
  const sneaky = {
    scope: S,
    id: 'gone',
    get state() {
      reads++
      return reads === 1 ? 'deleted' : 'live'
    },
    deletedFromVersion: '1',
  }
  assert.deepEqual(ids(impact(graphOf([sneaky, std('plot', 'gone')]), []).affected), ['gone', 'plot'])
  assert.equal(reads, 1)
})

test('EG-08: deleting the head of a 20,000-node chain is iterative in every API', () => {
  const n = 20000
  const stdNodes = Array.from({ length: n }, (_, i) => (i ? std(String(i), String(i - 1)) : std('0')))
  const verNodes = Array.from({ length: n }, (_, i) => (i ? ver(String(i), String(i - 1)) : ver('0')))
  const altNodes = Array.from({ length: n }, (_, i) =>
    i ? alt(String(i), group('all-of', String(i - 1))) : alt('0'),
  )
  const change = [del('0')]

  const r1 = impact(graphOf(stdNodes), change)
  assert.equal(r1.affected.length, n)
  assert.equal(r1.affected[n - 1].cause, 'deletedUpstream')

  const r2 = validateSnapshot(graphOf(verNodes), change)
  assert.equal(r2.affected.length, n)
  assert.ok(r2.affected.every((a) => a.provenInvalid))

  const r3 = evaluateAlternatives(graphOf(altNodes), change)
  assert.equal(r3.provenInvalidNodes.length, n)
  assert.deepEqual(r3.fresh, [])

  const post = applyDeletion(graphOf(altNodes), change)
  assert.equal(evaluateAlternatives(post, []).provenInvalidNodes.length, n)

  const r4 = explainImpact(graphOf(stdNodes), change, {
    targets: [String(n - 1)],
    maxDepth: n,
    maxSteps: n + 1,
  })
  assert.equal(r4.truncated, false)
  assert.equal(r4.paths.length, 1)
  assert.equal(r4.paths[0].depth, n - 1)
  assert.equal(r4.paths[0].cause, 'deletedUpstream')
})
