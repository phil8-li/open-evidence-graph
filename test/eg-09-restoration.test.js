// EG-09: Restoration and reappearance are modelled apart from regained visibility.
// The property that matters: a node that comes back never reinstates an approval
// that was recorded against its earlier incarnation, even when the version
// string is identical. Only an explicit re-verification does.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyChanges,
  applyDeletion,
  evaluateAlternatives,
  explainImpact,
  impact,
  reverifyInputs,
  rewireInputs,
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
const graphOf = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const del = (id, from = '1') => ({ scope: S, id, kind: 'delete', from })
const restore = (id, to = '1') => ({ scope: S, id, kind: 'restore', to })
const reappear = (id, to = '1') => ({ scope: S, id, kind: 'reappear', to })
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
// The acceptance property
// ---------------------------------------------------------------------------

for (const kind of ['restore', 'reappear']) {
  test(`EG-09 acceptance: a ${kind} at the identical version never reinstates the approval (versioned)`, () => {
    const approved = deepFreeze(graphOf([ver('data'), ver('plot', 'data'), ver('report', 'plot')]))
    // Baseline: everything was approved against data@1.
    assert.deepEqual(validateSnapshot({ ...approved, lifecycle: true }).affected, [])

    const deleted = applyChanges(approved, [del('data')])
    assert.deepEqual(
      validateSnapshot(deleted).affected.map((a) => [a.id, a.assessment]),
      [
        ['data', 'provenInvalid'],
        ['plot', 'provenInvalid'],
        ['report', 'provenInvalid'],
      ],
    )

    // The source comes back with exactly the same version string.
    let back = applyChanges(deleted, [{ scope: S, id: 'data', kind, to: '1' }])
    if (kind === 'reappear') {
      // EG-14b: nothing says what the new `data` was built from, so it is not a
      // source until someone declares that it is.
      assert.equal(back.nodes[0].lineage, 'unresolved')
      assert.deepEqual(ids(validateSnapshot(back).affected), ['data', 'plot', 'report'])
      back = rewireInputs(back, { id: 'data', inputs: [] })
    }
    assert.deepEqual(back.nodes[0], {
      scope: S,
      id: 'data',
      version: '1',
      generation: 1,
      restoration: kind,
      inputs: [],
    })
    // The consumer's edge is byte-for-byte what it was when it was approved.
    assert.deepEqual(back.nodes[1], approved.nodes[1])

    const res = validateSnapshot(back)
    assert.deepEqual(res.staleEdges, [])
    assert.deepEqual(res.unknownVersionEdges, [])
    assert.deepEqual(res.deletedInputEdges, [])
    assert.deepEqual(res.restoredInputEdges, [
      {
        from: 'data',
        to: 'plot',
        consumedVersion: '1',
        currentVersion: '1',
        consumedGeneration: 0,
        currentGeneration: 1,
        restoration: kind,
        versionMatches: true,
        status: 'restoredInput',
        approvalInvalidated: true,
        proposed: false,
      },
    ])
    assert.equal(res.hasRestoredInputs, true)
    assert.deepEqual(
      res.affected.map((a) => [a.id, a.via, a.origin, a.causes, a.assessment, a.approvalInvalidated]),
      [
        ['plot', null, { kind: 'restoredInput', from: 'data' }, ['restoredInput'], 'possibleImpact', true],
        ['report', 'plot', null, ['transitive'], 'possibleImpact', false],
      ],
    )

    // Re-verifying something else does not help.
    const wrongOne = reverifyInputs(back, { id: 'report' })
    assert.deepEqual(ids(validateSnapshot(wrongOne).affected), ['plot', 'report'])

    // Only re-verifying the consumer against the restored lineage clears it.
    const reverified = reverifyInputs(back, { id: 'plot', inputs: ['data'] })
    assert.deepEqual(reverified.nodes[1].inputs, [
      { id: 'data', consumedVersion: '1', consumedGeneration: 1 },
    ])
    const clean = validateSnapshot(reverified)
    assert.deepEqual(clean.restoredInputEdges, [])
    assert.deepEqual(clean.affected, [])
  })

  test(`EG-09 acceptance: a ${kind} at the identical version never makes a consumer fresh (alternatives)`, () => {
    const approved = deepFreeze(
      graphOf([
        alt('primary'),
        alt('mirror'),
        alt('dashboard', group('any-of', 'primary', 'mirror')),
        alt('strict', group('all-of', 'primary')),
        alt('summary', group('all-of', 'strict')),
      ]),
    )
    let back = applyChanges(applyChanges(approved, [del('primary')]), [
      { scope: S, id: 'primary', kind, to: '1' },
    ])
    if (kind === 'reappear') {
      // EG-14b: not a grounded artifact until its dependencies are declared.
      assert.deepEqual(evaluateAlternatives(back).fresh, ['mirror', 'dashboard'])
      back = rewireInputs(back, { id: 'primary', groups: [] })
    }
    const res = evaluateAlternatives(back)
    // The restored node itself is a current, grounded artifact.
    assert.deepEqual(res.fresh, ['primary', 'mirror', 'dashboard'])
    // Nothing is proven invalid any more, and nothing is silently cleared either.
    assert.deepEqual(res.provenInvalidNodes, [])
    assert.deepEqual(res.possibleImpactNodes, ['strict', 'summary'])
    assert.deepEqual(
      res.affected.map((a) => [a.id, a.via, a.origin, a.reasons, a.assessment, a.approvalInvalidated]),
      [
        ['strict', null, { kind: 'restoredInput', from: 'primary' }, ['restoredInput', 'unsatisfiedGroup'], 'possibleImpact', true],
        ['summary', 'strict', null, ['unsatisfiedGroup'], 'possibleImpact', false],
      ],
    )
    assert.deepEqual(
      res.restoredInputEdges.map((e) => [e.from, e.to, e.versionMatches, e.approvalInvalidated, e.restoration]),
      [
        ['primary', 'dashboard', true, true, kind],
        ['primary', 'strict', true, true, kind],
      ],
    )
    // `dashboard` stays fresh only through the independent alternative, and the
    // restored input is not counted as one of its fresh inputs.
    assert.deepEqual(res.preserved, [
      {
        id: 'dashboard',
        disturbedInputs: ['primary'],
        preservedBy: [{ groupIndex: 0, mode: 'any-of', freshInputs: ['mirror'] }],
      },
    ])

    const reverified = reverifyInputs(back, { id: 'strict' })
    const clean = evaluateAlternatives(reverified)
    assert.deepEqual(clean.fresh, ['primary', 'mirror', 'dashboard', 'strict', 'summary'])
    assert.deepEqual(clean.affected, [])
  })
}

test('EG-09: a proposed restoration is evaluated before it happens and already invalidates approvals', () => {
  const tombstoned = applyDeletion(graphOf([ver('data'), ver('plot', 'data'), ver('report', 'plot')]), [
    del('data'),
  ])
  const res = validateSnapshot(tombstoned, [restore('data')])
  assert.deepEqual(res.proposedChanges, [{ scope: S, id: 'data', kind: 'restore', to: '1' }])
  assert.deepEqual(
    res.affected.map((a) => [a.id, a.via, a.causes, a.assessment, a.approvalInvalidated]),
    [
      ['data', null, ['restoredNode', 'proposedChange'], 'possibleImpact', false],
      ['plot', 'data', ['restoredInput', 'transitive'], 'possibleImpact', true],
      ['report', 'plot', ['transitive'], 'possibleImpact', false],
    ],
  )
  assert.deepEqual(res.affected[1].restoredInputs, [
    {
      from: 'data',
      to: 'plot',
      consumedVersion: '1',
      currentVersion: '1',
      consumedGeneration: 0,
      currentGeneration: 1,
      restoration: 'restore',
      versionMatches: true,
      status: 'restoredInput',
      approvalInvalidated: true,
      proposed: true,
    },
  ])
  // The deletion no longer applies to the proposed state, so nothing is proven invalid.
  assert.deepEqual(res.affected[1].deletedInputs, [])
  // The recorded snapshot is still described as it is.
  assert.deepEqual(ids(res.snapshotImpact), ['data', 'plot', 'report'])
  assert.ok(res.snapshotImpact.every((a) => a.provenInvalid))

  const stdTombstoned = applyDeletion(graphOf([std('data'), std('plot', 'data'), std('report', 'plot')]), [
    del('data'),
  ])
  assert.deepEqual(impact(stdTombstoned, [reappear('data', '7')]), {
    complete: true,
    affected: [
      { id: 'data', via: null, cause: 'restoredNode' },
      { id: 'plot', via: 'data', cause: 'restoredInput' },
      { id: 'report', via: 'plot', cause: 'restoredUpstream' },
    ],
    deletions: [
      { id: 'data', source: 'tombstone', deletedFromVersion: '1', tombstoneAt: null, confirmed: true },
    ],
    danglingReferences: [],
    restorations: [
      {
        id: 'data',
        kind: 'reappear',
        to: '7',
        generation: 1,
        deletedFromVersion: '1',
        sameVersionAsDeleted: false,
      },
    ],
  })
  assert.equal(impact(stdTombstoned, [restore('data')]).restorations[0].sameVersionAsDeleted, true)
  assert.deepEqual(
    explainImpact(stdTombstoned, [restore('data')]).paths.map((p) => [p.path.join('>'), p.cause]),
    [
      ['data', 'restoredNode'],
      ['data>plot', 'restoredInput'],
      ['data>plot>report', 'restoredUpstream'],
    ],
  )

  const altTombstoned = applyDeletion(
    graphOf([alt('p'), alt('m'), alt('dash', group('any-of', 'p', 'm')), alt('strict', group('all-of', 'p'))]),
    [del('p')],
  )
  const ares = evaluateAlternatives(altTombstoned, [restore('p')])
  assert.deepEqual(
    ares.affected.map((a) => [a.id, a.via, a.reasons, a.assessment, a.approvalInvalidated]),
    [
      ['p', null, ['restoredNode', 'proposedChange'], 'possibleImpact', false],
      ['strict', 'p', ['restoredInput', 'unsatisfiedGroup'], 'possibleImpact', true],
    ],
  )
  assert.deepEqual(ares.provenInvalidNodes, [])
  assert.deepEqual(ares.fresh, ['m', 'dash'])
})

test('EG-09: every deletion and return is a new incarnation; an old re-verification does not carry over', () => {
  let g = graphOf([ver('data'), ver('plot', 'data')])
  g = applyChanges(g, [del('data')])
  g = applyChanges(g, [restore('data')])
  g = reverifyInputs(g, { id: 'plot' })
  assert.deepEqual(validateSnapshot(g).affected, [])

  // Deleted and restored a second time, again at the same version.
  g = applyChanges(g, [del('data')])
  assert.deepEqual(g.nodes[0], {
    scope: S,
    id: 'data',
    state: 'deleted',
    deletedFromVersion: '1',
    generation: 1,
    inputs: [],
    formerInputs: [],
  })
  assert.deepEqual(validateSnapshot(g).tombstones, [
    { id: 'data', deletedFromVersion: '1', tombstoneAt: null, confirmed: true, generation: 1 },
  ])
  g = applyChanges(g, [reappear('data')])
  assert.equal(g.nodes[0].generation, 2)
  assert.equal(g.nodes[0].restoration, 'reappear')
  const res = validateSnapshot(g)
  assert.deepEqual(
    res.restoredInputEdges.map((e) => [e.consumedGeneration, e.currentGeneration, e.restoration]),
    [[1, 2, 'reappear']],
  )
  // EG-14b: `data` itself is listed first, because its lineage is not known.
  assert.deepEqual(res.affected.map((a) => [a.id, a.approvalInvalidated]), [
    ['data', false],
    ['plot', true],
  ])
})

// ---------------------------------------------------------------------------
// Regained visibility is not a restoration
// ---------------------------------------------------------------------------

test('EG-09: regaining visibility keeps the incarnation and an approval whose version still matches', () => {
  // An incomplete manifest lost sight of `feed`.
  let g = {
    scope: S,
    complete: false,
    nodes: [ver('feed'), ver('report', 'feed'), ver('other', 'feed')],
  }
  g = applyChanges(g, [{ scope: S, id: 'feed', kind: 'loseVisibility', from: '1' }])
  assert.equal(g.nodes[0].version, null)
  const lost = validateSnapshot(g)
  assert.deepEqual(
    lost.unknownVersionEdges.map((e) => [e.from, e.to, e.reason]),
    [
      ['feed', 'report', 'missingCurrentVersion'],
      ['feed', 'other', 'missingCurrentVersion'],
    ],
  )
  // Unknown is never reported as deleted or restored.
  assert.deepEqual(lost.deletedInputEdges ?? [], [])
  assert.deepEqual(lost.restoredInputEdges ?? [], [])

  // Seen again at the version the consumers were approved against.
  const same = applyChanges(g, [{ scope: S, id: 'feed', kind: 'regainVisibility', to: '1' }])
  assert.deepEqual(same.nodes[0], { scope: S, id: 'feed', version: '1', inputs: [] })
  const sameRes = validateSnapshot({ ...same, lifecycle: true })
  assert.deepEqual(sameRes.restoredInputEdges, [])
  assert.deepEqual(sameRes.unknownVersionEdges, [])
  assert.deepEqual(sameRes.staleEdges, [])
  assert.deepEqual(sameRes.affected, [])

  // Seen again at a different version: an ordinary stale edge, still not a restoration.
  const moved = applyChanges(g, [{ scope: S, id: 'feed', kind: 'regainVisibility', to: '2' }])
  const movedRes = validateSnapshot({ ...moved, lifecycle: true })
  assert.deepEqual(movedRes.restoredInputEdges, [])
  assert.deepEqual(movedRes.staleEdges.map((e) => [e.from, e.to]), [
    ['feed', 'report'],
    ['feed', 'other'],
  ])
  assert.ok(movedRes.affected.every((a) => a.approvalInvalidated === false))

  // Contrast: the same node deleted and restored at the same version on a complete manifest.
  const complete = graphOf([ver('feed'), ver('report', 'feed')])
  const restored = applyChanges(applyChanges(complete, [del('feed')]), [restore('feed')])
  assert.equal(validateSnapshot(restored).affected[0].approvalInvalidated, true)
})

test('EG-09: proposed visibility changes are change roots that never clear or prove anything', () => {
  const g = {
    scope: S,
    complete: false,
    nodes: [{ ...ver('feed'), version: null }, ver('report', 'feed'), ver('known'), ver('user', 'known')],
  }
  const regain = validateSnapshot(g, [{ scope: S, id: 'feed', kind: 'regainVisibility', to: '1' }])
  assert.deepEqual(regain.proposedChanges, [{ scope: S, id: 'feed', kind: 'regainVisibility', to: '1' }])
  assert.deepEqual(
    regain.affected.map((a) => [a.id, a.via, a.causes, a.provenInvalid]),
    [
      ['feed', null, ['regainedVisibility', 'proposedChange'], false],
      // The recorded unknown edge still seeds `report`: a proposal clears nothing.
      ['report', null, ['unknownVersionEdge', 'transitive'], false],
    ],
  )
  const lose = validateSnapshot(g, [{ scope: S, id: 'known', kind: 'loseVisibility', from: '1' }])
  assert.deepEqual(
    lose.affected.map((a) => [a.id, a.via, a.causes]),
    [
      ['known', null, ['lostVisibility', 'proposedChange']],
      ['report', null, ['unknownVersionEdge']],
      ['user', 'known', ['transitive']],
    ],
  )
  const altG = {
    scope: S,
    complete: false,
    nodes: [{ ...alt('feed'), version: null }, alt('report', group('all-of', 'feed'))],
  }
  const ares = evaluateAlternatives(altG, [{ scope: S, id: 'feed', kind: 'regainVisibility', to: '1' }])
  assert.deepEqual(ares.affected[0].reasons, ['regainedVisibility', 'proposedChange'])
  assert.deepEqual(ares.fresh, [])
})

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

test('EG-09: malformed lifecycle changes are rejected', () => {
  const live = graphOf([ver('data'), ver('plot', 'data')])
  const tombstoned = applyDeletion(live, [del('data')])
  const incomplete = { scope: S, complete: false, nodes: [{ ...ver('feed'), version: null }, ver('known')] }
  const cases = [
    [live, restore('data')], // not deleted
    [live, reappear('data')],
    [tombstoned, restore('plot')], // not deleted
    [tombstoned, { ...restore('data'), to: '' }],
    [tombstoned, { scope: S, id: 'data', kind: 'restore' }],
    [tombstoned, { ...restore('data'), from: '1' }], // a tombstone has no current version
    [tombstoned, { ...restore('data'), scope: 'other' }],
    [tombstoned, restore('missing')],
    [tombstoned, { ...restore('data'), kind: 'restored' }],
    [tombstoned, { ...restore('data'), kind: 'undelete' }],
    [tombstoned, { scope: S, id: 'data', kind: 'regainVisibility', to: '1' }], // deleted, not unknown
    [live, { scope: S, id: 'data', kind: 'regainVisibility', to: '2' }], // version is known
    [live, { scope: S, id: 'data', kind: 'loseVisibility', from: '1' }], // complete manifest
    [incomplete, { scope: S, id: 'feed', kind: 'loseVisibility', from: '1' }], // already unknown
    [incomplete, { scope: S, id: 'known', kind: 'loseVisibility', from: '9' }],
    [incomplete, { scope: S, id: 'known', kind: 'loseVisibility', from: '1', to: '2' }],
    [incomplete, { scope: S, id: 'feed', kind: 'regainVisibility', to: '1', from: '1' }],
    [incomplete, { scope: S, id: 'feed', kind: 'regainVisibility' }],
  ]
  for (const [graph, change] of cases) {
    assert.equal(messageOf(() => validateSnapshot(graph, [change])), 'invalid change')
    assert.equal(messageOf(() => applyChanges(graph, [change])), 'invalid change')
  }
  // One change per node per call.
  assert.equal(messageOf(() => applyChanges(tombstoned, [restore('data'), reappear('data')])), 'invalid change')
  // The standard shape cannot hold an unknown version.
  const stdIncomplete = { scope: S, complete: false, nodes: [std('a'), std('b', 'a')] }
  assert.equal(
    messageOf(() => impact(stdIncomplete, [{ scope: S, id: 'a', kind: 'loseVisibility', from: '1' }])),
    'invalid change',
  )
  assert.equal(
    messageOf(() => applyChanges(stdIncomplete, [{ scope: S, id: 'a', kind: 'loseVisibility', from: '1' }])),
    'invalid change',
  )
  // A restoration is a positive observation, so an incomplete manifest accepts it.
  const incompleteTomb = { scope: S, complete: false, nodes: [{ scope: S, id: 'x', state: 'deleted' }, ver('y', 'x')] }
  assert.equal(applyChanges(incompleteTomb, [restore('x')]).nodes[0].generation, 1)
})

test('EG-09: generation fields are validated and are reserved keys', () => {
  const bad = [
    { ...ver('a'), generation: -1 },
    { ...ver('a'), generation: 1.5 },
    { ...ver('a'), generation: '1' },
    { ...ver('a'), generation: null },
    { ...ver('a'), restoration: 'restore' }, // an original incarnation was never restored
    { ...ver('a'), generation: 0, restoration: 'restore' },
    { ...ver('a'), generation: 1, restoration: 'restored' },
    { scope: S, id: 'a', state: 'deleted', generation: -1 },
    { scope: S, id: 'a', state: 'deleted', restoration: 'restore' },
  ]
  for (const node of bad) {
    assert.equal(messageOf(() => validateSnapshot(graphOf([node]))), 'invalid node')
    const asAlt = { ...node }
    if (asAlt.inputs) {
      delete asAlt.inputs
      asAlt.groups = []
    }
    assert.equal(messageOf(() => evaluateAlternatives(graphOf([asAlt]))), 'invalid node')
    const asStd = node.inputs ? { ...node, inputs: [] } : node
    assert.equal(messageOf(() => impact(graphOf([asStd]), [])), 'invalid node')
    assert.equal(messageOf(() => applyChanges(graphOf([node]), [])), 'invalid node')
  }
  for (const consumedGeneration of [-1, 0.5, '1', null]) {
    const node = { scope: S, id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration }] }
    assert.equal(messageOf(() => validateSnapshot(graphOf([ver('a'), node]))), 'invalid edge')
    assert.equal(messageOf(() => applyChanges(graphOf([ver('a'), node]), [])), 'invalid edge')
  }
  // The same input cannot be approved against two incarnations within one node.
  const split = {
    scope: S,
    id: 'c',
    version: '1',
    groups: [
      { mode: 'any-of', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration: 0 }] },
      { mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration: 1 }] },
    ],
  }
  assert.equal(messageOf(() => evaluateAlternatives(graphOf([alt('a'), split]))), 'invalid group')

  // Explicit zeros are the default and change no classification.
  const explicit = graphOf([
    { ...ver('a'), generation: 0 },
    { scope: S, id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration: 0 }] },
  ])
  const res = validateSnapshot(explicit)
  assert.deepEqual(res.restoredInputEdges, [])
  assert.deepEqual(res.affected, [])
  // An edge that claims a later incarnation than exists is also not an approval.
  const ahead = graphOf([
    ver('a'),
    { scope: S, id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration: 3 }] },
  ])
  assert.equal(validateSnapshot(ahead).affected[0].approvalInvalidated, true)
})

test('EG-09: reverifyInputs only records what can be verified now', () => {
  const g = deepFreeze(
    graphOf([
      { ...ver('data'), generation: 1, restoration: 'restore', version: '5' },
      { scope: S, id: 'gone', state: 'deleted' },
      ver('side'),
      ver('plot', 'data', 'gone', 'side'),
    ]),
  )
  const before = JSON.stringify(g)
  // Default: every input that is live with a known version.
  const all = reverifyInputs(g, { id: 'plot' })
  assert.equal(JSON.stringify(g), before)
  assert.deepEqual(all.nodes[3].inputs, [
    { id: 'data', consumedVersion: '5', consumedGeneration: 1 },
    { id: 'gone', consumedVersion: '1' },
    { id: 'side', consumedVersion: '1' },
  ])
  // Named inputs only.
  const one = reverifyInputs(g, { id: 'plot', inputs: ['side'] })
  assert.deepEqual(one.nodes[3].inputs[0], { id: 'data', consumedVersion: '1' })

  for (const request of [
    null,
    {},
    { id: 'missing' },
    { id: 'gone' }, // a tombstone verifies nothing
    { id: 'plot', inputs: 'data' },
    { id: 'plot', inputs: ['gone'] }, // cannot verify against a deleted input
    { id: 'plot', inputs: ['nope'] },
    { id: 'plot', inputs: ['side', 'side'] },
    { id: 'data', inputs: ['side'] }, // not one of its inputs
    { id: 'plot', extra: true },
  ]) {
    assert.equal(messageOf(() => reverifyInputs(g, request)), 'invalid options')
  }
  // Unknown versions cannot be verified against either.
  const unknown = { scope: S, complete: false, nodes: [{ ...ver('u'), version: null }, ver('c', 'u')] }
  assert.equal(messageOf(() => reverifyInputs(unknown, { id: 'c', inputs: ['u'] })), 'invalid options')
  assert.deepEqual(reverifyInputs(unknown, { id: 'c' }).nodes[1].inputs, [{ id: 'u', consumedVersion: '1' }])
  // The standard shape records no approvals.
  assert.equal(messageOf(() => reverifyInputs(graphOf([std('a'), std('b', 'a')]), { id: 'b' })), 'invalid options')

  // In the alternatives shape every occurrence of the input is updated together.
  const a = graphOf([
    { ...alt('x'), generation: 2, restoration: 'reappear' },
    alt('y', group('any-of', 'x'), group('all-of', 'x')),
  ])
  const out = reverifyInputs(a, { id: 'y' })
  assert.deepEqual(out.nodes[1].groups.map((g2) => g2.inputs[0].consumedGeneration), [2, 2])
  assert.deepEqual(evaluateAlternatives(out).fresh, ['x', 'y'])
})

test('EG-09: applyChanges applies every kind atomically and never mutates', () => {
  const g = deepFreeze(
    graphOf([ver('a'), ver('b', 'a'), { scope: S, id: 'c', state: 'deleted', deletedFromVersion: '3' }, ver('d', 'c')]),
  )
  const before = JSON.stringify(g)
  const out = applyChanges(
    g,
    deepFreeze([{ scope: S, id: 'a', from: '1', to: '2' }, del('b'), restore('c', '3')]),
  )
  assert.equal(JSON.stringify(g), before)
  assert.deepEqual(out, {
    scope: S,
    complete: true,
    nodes: [
      { scope: S, id: 'a', version: '2', inputs: [] },
      {
        scope: S,
        id: 'b',
        state: 'deleted',
        deletedFromVersion: '1',
        inputs: [],
        formerInputs: [{ id: 'a', consumedVersion: '1' }],
      },
      // The hand-written tombstone of `c` says nothing about its dependencies.
      { scope: S, id: 'c', version: '3', generation: 1, restoration: 'restore', lineage: 'unresolved', inputs: [] },
      { scope: S, id: 'd', version: '1', inputs: [{ id: 'c', consumedVersion: '1' }] },
    ],
  })
  // An update leaves consumer edges alone, so they become stale.
  const updated = applyChanges(g, [{ scope: S, id: 'a', from: '1', to: '2' }])
  assert.deepEqual(validateSnapshot(updated).staleEdges.map((e) => [e.from, e.to]), [['a', 'b']])
  // One invalid change means nothing is applied.
  assert.equal(messageOf(() => applyChanges(g, [del('b'), restore('a')])), 'invalid change')
  assert.equal(JSON.stringify(g), before)
  // No-op updates are filtered; the result is still a fresh normalized copy.
  const same = applyChanges(g, [{ scope: S, id: 'a', from: '1', to: '1' }])
  assert.deepEqual(same, JSON.parse(before.replace(',"deletedFromVersion":"3"', ',"deletedFromVersion":"3","inputs":[]')))
  assert.notEqual(same.nodes[0], g.nodes[0])
})

test('EG-09 trust boundary: new errors are fixed strings that never leak caller values', () => {
  const secret = 'SECRET-id-91c2'
  const g = graphOf([{ scope: S, id: secret, state: 'deleted' }, ver('c', secret)])
  const allowed = new Set(['invalid change', 'invalid node', 'invalid edge', 'invalid options', 'invalid graph'])
  for (const call of [
    () => validateSnapshot(g, [{ scope: S, id: secret, kind: 'restore', to: '' }]),
    () => validateSnapshot(g, [{ scope: S, id: secret, kind: 'SECRET-kind', to: '1' }]),
    () => applyChanges(g, [{ scope: S, id: 'SECRET-missing', kind: 'restore', to: '1' }]),
    () => reverifyInputs(g, { id: 'c', inputs: [secret] }),
    () => reverifyInputs(g, { id: 'SECRET-missing' }),
    () => reverifyInputs(g, { id: 'c', 'SECRET-key': 1 }),
    () => validateSnapshot(graphOf([{ ...ver(secret), generation: 'SECRET-generation' }])),
    () => validateSnapshot(graphOf([{ ...ver(secret), generation: 1, restoration: 'SECRET-restoration' }])),
  ]) {
    const message = messageOf(call)
    assert.ok(allowed.has(message), `unexpected message: ${message}`)
    assert.equal(message.includes('SECRET'), false)
  }
})
