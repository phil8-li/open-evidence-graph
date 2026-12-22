import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_EXPLAIN_LIMITS,
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  validateSnapshot,
} from './index.js'

const node = (id, ...inputs) => ({ scope: 's', id, inputs, version: '1' })
const graph = {
  scope: 's',
  complete: true,
  nodes: [node('a'), node('b', 'a'), node('c', 'a'), node('d', 'b', 'c'), node('e')],
}
const change = { scope: 's', id: 'a', from: '1', to: '2' }

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

// ---------------------------------------------------------------------------
// EG-01..EG-04: Reference core regression suite
// ---------------------------------------------------------------------------

test('EG-02: diamond records one shortest witness; unrelated node untouched', () =>
  assert.deepEqual(impact(graph, [change]).affected, [
    { id: 'a', via: null },
    { id: 'b', via: 'a' },
    { id: 'c', via: 'a' },
    { id: 'd', via: 'b' },
  ]))

test('EG-02: multiple roots retain null witnesses', () =>
  assert.equal(impact(graph, [change, { ...change, id: 'd' }]).affected[1].via, null))

test('EG-03: cycles terminate', () =>
  assert.equal(
    impact({ ...graph, nodes: [node('a', 'b'), node('b', 'a')] }, [change]).affected.length,
    2,
  ))

test('EG-04: unknown coverage survives no-op', () =>
  assert.deepEqual(impact({ ...graph, complete: false }, [{ ...change, to: '1' }]), {
    complete: false,
    affected: [],
  }))

test('EG-01: reject stale, dangling, cross-scope and repeated changes', () => {
  for (const c of [{ from: '0' }, { id: 'oops' }, { scope: 'other' }]) {
    assert.throws(() => impact(graph, [{ ...change, ...c }]))
  }
  assert.throws(() => impact(graph, [change, change]))
  assert.throws(() => impact({ ...graph, nodes: [node('a', 'x')] }, [change]))
  assert.throws(() =>
    impact({ ...graph, nodes: [{ ...node('a'), scope: 'other' }] }, [change]),
  )
  assert.throws(() => impact(null, []))
  assert.throws(() => impact({ ...graph, nodes: [null] }, []))
  assert.throws(() => impact(graph, [null]))
})

test('EG-03: long chain is iterative (20,000 nodes)', () => {
  const nodes = Array.from({ length: 20000 }, (_, i) =>
    i ? node(String(i), String(i - 1)) : node('0'),
  )
  assert.equal(
    impact({ ...graph, nodes }, [{ ...change, id: '0' }]).affected.length,
    nodes.length,
  )
})

test('EG-04: frozen inputs are never mutated and prototype-key IDs are safe', () => {
  const protoGraph = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      node('__proto__'),
      node('constructor', '__proto__'),
      node('toString', 'constructor'),
      node('hasOwnProperty'),
    ],
  })
  const protoChanges = deepFreeze([{ scope: 's', id: '__proto__', from: '1', to: '2' }])
  const first = impact(protoGraph, protoChanges)
  const second = impact(protoGraph, protoChanges)
  assert.deepEqual(first, second)
  assert.deepEqual(first.affected, [
    { id: '__proto__', via: null },
    { id: 'constructor', via: '__proto__' },
    { id: 'toString', via: 'constructor' },
  ])
})

// ---------------------------------------------------------------------------
// EG-05: Versioned edges and pre-change snapshot validation
// ---------------------------------------------------------------------------

test('EG-05 acceptance: report built against A1 when snapshot has A2 is stale with empty change list', () => {
  const snapshot = deepFreeze({
    scope: 'demo',
    complete: true,
    nodes: [
      { scope: 'demo', id: 'A', version: 'A2', inputs: [] },
      {
        scope: 'demo',
        id: 'report',
        version: 'R1',
        inputs: [{ id: 'A', consumedVersion: 'A1' }],
      },
      { scope: 'demo', id: 'appendix', version: 'X1', inputs: [] },
    ],
  })

  const res = validateSnapshot(snapshot, [])
  assert.equal(res.complete, true)
  assert.equal(res.hasStaleEdges, true)
  assert.equal(res.hasUnknownVersions, false)
  assert.deepEqual(res.staleEdges, [
    {
      from: 'A',
      to: 'report',
      consumedVersion: 'A1',
      currentVersion: 'A2',
      status: 'stale',
    },
  ])
  assert.deepEqual(res.unknownVersionEdges, [])
  assert.equal(res.snapshotImpact.length, 1)
  assert.equal(res.snapshotImpact[0].id, 'report')
  assert.equal(res.snapshotImpact[0].via, null)
  assert.deepEqual(res.snapshotImpact[0].origin, { kind: 'staleEdge', from: 'A' })
  assert.equal(res.snapshotImpact[0].assessment, 'possibleImpact')
  assert.equal(res.snapshotImpact[0].provenInvalid, false)
  assert.deepEqual(res.snapshotImpact[0].causes, ['staleEdge'])
  assert.deepEqual(res.affected, res.snapshotImpact)
  // Default omitted changes behaves identically
  assert.deepEqual(validateSnapshot(snapshot), res)
})

test('EG-05: explains stale edges before proposed changes and propagates downstream transitively', () => {
  const snapshot = deepFreeze({
    scope: 'demo',
    complete: true,
    nodes: [
      { scope: 'demo', id: 'data', version: 'A2', inputs: [] },
      {
        scope: 'demo',
        id: 'plot',
        version: 'P1',
        inputs: [{ id: 'data', consumedVersion: 'A1' }],
      },
      {
        scope: 'demo',
        id: 'report',
        version: 'R1',
        inputs: [{ id: 'plot', consumedVersion: 'P1' }],
      },
    ],
  })

  // Without proposed changes: plot is stale root (via: null, origin: staleEdge from data),
  // report is transitively possibleImpact (via: 'plot', origin: null), data untouched.
  const preOnly = validateSnapshot(snapshot, [])
  assert.deepEqual(
    preOnly.snapshotImpact.map((n) => ({
      id: n.id,
      via: n.via,
      origin: n.origin,
      causes: n.causes,
      assessment: n.assessment,
      provenInvalid: n.provenInvalid,
    })),
    [
      {
        id: 'plot',
        via: null,
        origin: { kind: 'staleEdge', from: 'data' },
        causes: ['staleEdge'],
        assessment: 'possibleImpact',
        provenInvalid: false,
      },
      {
        id: 'report',
        via: 'plot',
        origin: null,
        causes: ['transitive'],
        assessment: 'possibleImpact',
        provenInvalid: false,
      },
    ],
  )

  // Combined with proposed change data: A2 -> A3
  const combined = validateSnapshot(snapshot, [
    { scope: 'demo', id: 'data', from: 'A2', to: 'A3' },
  ])
  assert.deepEqual(combined.snapshotImpact, preOnly.snapshotImpact)
  assert.deepEqual(
    combined.affected.map((n) => ({
      id: n.id,
      via: n.via,
      origin: n.origin,
      causes: n.causes,
    })),
    [
      { id: 'data', via: null, origin: null, causes: ['proposedChange'] },
      {
        id: 'plot',
        via: null,
        origin: { kind: 'staleEdge', from: 'data' },
        causes: ['staleEdge', 'transitive'],
      },
      { id: 'report', via: 'plot', origin: null, causes: ['transitive'] },
    ],
  )

  // Ambiguous case: reverting data A2 -> A1 still flags stale snapshot edge and possibleImpact
  const reverted = validateSnapshot(snapshot, [
    { scope: 'demo', id: 'data', from: 'A2', to: 'A1' },
  ])
  assert.equal(reverted.hasStaleEdges, true)
  assert.deepEqual(
    reverted.affected.map((n) => n.id),
    ['data', 'plot', 'report'],
  )
})

test('EG-05: distinguishes stale from unknownVersion across all missing-version reasons', () => {
  const incompleteSnapshot = deepFreeze({
    scope: 's',
    complete: false,
    nodes: [
      { scope: 's', id: 'known', version: '2', inputs: [] },
      { scope: 's', id: 'unobserved', version: null, inputs: [] },
      {
        scope: 's',
        id: 'staleNode',
        version: '1',
        inputs: [{ id: 'known', consumedVersion: '1' }],
      },
      {
        scope: 's',
        id: 'missingConsumed',
        version: '1',
        inputs: [{ id: 'known', consumedVersion: null }],
      },
      {
        scope: 's',
        id: 'missingCurrent',
        version: '1',
        inputs: [{ id: 'unobserved', consumedVersion: '1' }],
      },
      {
        scope: 's',
        id: 'missingBoth',
        version: '1',
        inputs: [{ id: 'unobserved' }],
      },
      {
        scope: 's',
        id: 'cleanLeaf',
        version: '1',
        inputs: [{ id: 'known', consumedVersion: '2' }],
      },
    ],
  })

  const res = validateSnapshot(incompleteSnapshot, [])
  assert.equal(res.complete, false)
  assert.equal(res.hasStaleEdges, true)
  assert.equal(res.hasUnknownVersions, true)
  assert.deepEqual(
    res.staleEdges.map((e) => [e.from, e.to, e.status]),
    [['known', 'staleNode', 'stale']],
  )
  assert.deepEqual(
    res.unknownVersionEdges.map((e) => [e.from, e.to, e.status, e.reason]),
    [
      ['known', 'missingConsumed', 'unknownVersion', 'missingConsumedVersion'],
      ['unobserved', 'missingCurrent', 'unknownVersion', 'missingCurrentVersion'],
      ['unobserved', 'missingBoth', 'unknownVersion', 'missingBothVersions'],
    ],
  )
  assert.deepEqual(
    res.affected.map((n) => ({ id: n.id, causes: n.causes })),
    [
      { id: 'staleNode', causes: ['staleEdge'] },
      { id: 'missingConsumed', causes: ['unknownVersionEdge'] },
      { id: 'missingCurrent', causes: ['unknownVersionEdge'] },
      { id: 'missingBoth', causes: ['unknownVersionEdge'] },
    ],
  )
})

test('EG-05: rejects invalid boundaries including missing version on complete:true and change on unknown version', () => {
  // complete:true with missing current version must reject
  assert.throws(() =>
    validateSnapshot({
      scope: 's',
      complete: true,
      nodes: [{ scope: 's', id: 'a', version: null, inputs: [] }],
    }),
  )
  // proposed change on node with unknown current version must reject
  assert.throws(() =>
    validateSnapshot(
      {
        scope: 's',
        complete: false,
        nodes: [{ scope: 's', id: 'a', version: null, inputs: [] }],
      },
      [{ scope: 's', id: 'a', from: '1', to: '2' }],
    ),
  )
  // empty/whitespace consumedVersion must reject
  assert.throws(() =>
    validateSnapshot({
      scope: 's',
      complete: true,
      nodes: [
        { scope: 's', id: 'a', version: '1', inputs: [] },
        { scope: 's', id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '  ' }] },
      ],
    }),
  )
  // duplicate input IDs on same node must reject
  assert.throws(() =>
    validateSnapshot({
      scope: 's',
      complete: true,
      nodes: [
        { scope: 's', id: 'a', version: '1', inputs: [] },
        {
          scope: 's',
          id: 'b',
          version: '1',
          inputs: [
            { id: 'a', consumedVersion: '1' },
            { id: 'a', consumedVersion: '1' },
          ],
        },
      ],
    }),
  )
  // dangling edge must reject
  assert.throws(() =>
    validateSnapshot({
      scope: 's',
      complete: true,
      nodes: [
        { scope: 's', id: 'a', version: '1', inputs: [{ id: 'missing', consumedVersion: '1' }] },
      ],
    }),
  )
})

test('EG-05: 20,000-node versioned chain is iterative without recursion', () => {
  const nodes = Array.from({ length: 20000 }, (_, i) => ({
    scope: 's',
    id: String(i),
    version: i === 0 ? '2' : '1',
    inputs: i === 0 ? [] : [{ id: String(i - 1), consumedVersion: '1' }],
  }))
  const res = validateSnapshot({ scope: 's', complete: true, nodes }, [])
  assert.equal(res.staleEdges.length, 1)
  assert.equal(res.affected.length, 19999)
  assert.equal(res.affected[0].id, '1')
  assert.equal(res.affected[res.affected.length - 1].id, '19999')
})

test('EG-05 oracle: matches independent reachability oracle on 60 random versioned graphs', () => {
  const rng = makeRng(202605)
  for (let trial = 0; trial < 60; trial++) {
    const n = 4 + Math.floor(rng() * 6)
    const complete = rng() < 0.5
    const ids = Array.from({ length: n }, (_, i) => `n${i}`)
    const versionMap = new Map()
    const nodes = ids.map((id) => {
      const v = !complete && rng() < 0.25 ? null : rng() < 0.5 ? 'v1' : 'v2'
      versionMap.set(id, v)
      return { scope: 's', id, version: v, inputs: [] }
    })
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (rng() < 0.25) {
          const r = rng()
          const consumedVersion = r < 0.25 ? null : r < 0.65 ? 'v1' : 'v2'
          nodes[i].inputs.push({ id: ids[j], consumedVersion })
        }
      }
    }
    const changes = []
    for (const id of ids) {
      const v = versionMap.get(id)
      if (v !== null && rng() < 0.25) {
        changes.push({ scope: 's', id, from: v, to: rng() < 0.2 ? v : 'v3' })
      }
    }

    const res = validateSnapshot({ scope: 's', complete, nodes }, changes)

    // Independent naive fixed-point reachability oracle
    const directSnapshot = new Set()
    const expectedStale = []
    const expectedUnknown = []
    for (const nd of nodes) {
      for (const inp of nd.inputs) {
        const cur = versionMap.get(inp.id)
        if (inp.consumedVersion === null || cur === null) {
          expectedUnknown.push(`${inp.id}->${nd.id}`)
          directSnapshot.add(nd.id)
        } else if (inp.consumedVersion !== cur) {
          expectedStale.push(`${inp.id}->${nd.id}`)
          directSnapshot.add(nd.id)
        }
      }
    }
    const closure = (seeds) => {
      const set = new Set(seeds)
      let changed = true
      while (changed) {
        changed = false
        for (const nd of nodes) {
          if (set.has(nd.id)) continue
          if (nd.inputs.some((inp) => set.has(inp.id))) {
            set.add(nd.id)
            changed = true
          }
        }
      }
      return set
    }
    const expectedSnapAffected = closure(directSnapshot)
    const combinedSeeds = new Set(directSnapshot)
    for (const c of changes) {
      if (c.to !== c.from) combinedSeeds.add(c.id)
    }
    const expectedCombined = closure(combinedSeeds)

    assert.deepEqual(
      res.staleEdges.map((e) => `${e.from}->${e.to}`),
      expectedStale,
    )
    assert.deepEqual(
      res.unknownVersionEdges.map((e) => `${e.from}->${e.to}`),
      expectedUnknown,
    )
    assert.deepEqual(
      new Set(res.snapshotImpact.map((x) => x.id)),
      expectedSnapAffected,
    )
    assert.deepEqual(new Set(res.affected.map((x) => x.id)), expectedCombined)
  }
})

// ---------------------------------------------------------------------------
// EG-06: Independent alternatives (all-of / any-of) & unresolved cycles
// ---------------------------------------------------------------------------

test('EG-06 acceptance: fresh alternative in any-of preserves derived item when coverage is complete', () => {
  const altGraph = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'primary', version: '1', groups: [] },
      { scope: 's', id: 'backup', version: '1', groups: [] },
      {
        scope: 's',
        id: 'report',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'primary', consumedVersion: '1' },
              { id: 'backup', consumedVersion: '1' },
            ],
          },
        ],
      },
      {
        scope: 's',
        id: 'summary',
        version: '1',
        groups: [{ mode: 'all-of', inputs: [{ id: 'report', consumedVersion: '1' }] }],
      },
    ],
  })

  const res = evaluateAlternatives(altGraph, [
    { scope: 's', id: 'primary', from: '1', to: '2' },
  ])
  assert.equal(res.complete, true)
  assert.equal(res.cycleSemantics, 'least-fixed-point-grounding')
  assert.deepEqual(
    res.affected.map((n) => n.id),
    ['primary'],
  )
  assert.deepEqual(res.preserved, [
    {
      id: 'report',
      disturbedInputs: ['primary'],
      preservedBy: [{ groupIndex: 0, mode: 'any-of', freshInputs: ['backup'] }],
    },
  ])
  assert.deepEqual(res.fresh, ['backup', 'report', 'summary'])
  assert.deepEqual(res.unresolvedCycleNodes, [])
})

test('EG-06 acceptance: missing coverage (complete:false or unknown input version) MUST NOT count as fresh alternative', () => {
  const baseNodes = [
    { scope: 's', id: 'primary', version: '1', groups: [] },
    { scope: 's', id: 'backup', version: '1', groups: [] },
    { scope: 's', id: 'unrelated', version: '1', groups: [] },
    {
      scope: 's',
      id: 'report',
      version: '1',
      groups: [
        {
          mode: 'any-of',
          inputs: [
            { id: 'primary', consumedVersion: '1' },
            { id: 'backup', consumedVersion: '1' },
          ],
        },
      ],
    },
  ]

  // Case 1: complete: false -> backup cannot preserve report; unrelated stays unaffected
  const partialRes = evaluateAlternatives(
    deepFreeze({ scope: 's', complete: false, nodes: baseNodes }),
    [{ scope: 's', id: 'primary', from: '1', to: '2' }],
  )
  assert.equal(partialRes.complete, false)
  assert.deepEqual(partialRes.preserved, [])
  assert.deepEqual(partialRes.fresh, [])
  assert.deepEqual(
    partialRes.affected.map((n) => ({ id: n.id, via: n.via, reasons: n.reasons })),
    [
      { id: 'primary', via: null, reasons: ['proposedChange'] },
      {
        id: 'report',
        via: 'primary',
        reasons: ['unsatisfiedGroup', 'incompleteCoverage'],
      },
    ],
  )

  // Case 2: complete: true, but backup edge has unknown consumedVersion -> cannot preserve
  const unknownBackupGraph = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'primary', version: '1', groups: [] },
      { scope: 's', id: 'backup', version: '1', groups: [] },
      {
        scope: 's',
        id: 'report',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'primary', consumedVersion: '1' },
              { id: 'backup', consumedVersion: null },
            ],
          },
        ],
      },
    ],
  })
  const unknownRes = evaluateAlternatives(unknownBackupGraph, [
    { scope: 's', id: 'primary', from: '1', to: '2' },
  ])
  assert.deepEqual(unknownRes.preserved, [])
  assert.deepEqual(
    unknownRes.affected.map((n) => n.id),
    ['primary', 'report'],
  )
  assert.ok(unknownRes.affected[1].reasons.includes('unknownVersionEdge'))

  // Case 3: complete: true, but backup edge is stale -> cannot preserve
  const staleBackupGraph = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'primary', version: '1', groups: [] },
      { scope: 's', id: 'backup', version: '2', groups: [] },
      {
        scope: 's',
        id: 'report',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'primary', consumedVersion: '1' },
              { id: 'backup', consumedVersion: '1' },
            ],
          },
        ],
      },
    ],
  })
  const staleRes = evaluateAlternatives(staleBackupGraph, [
    { scope: 's', id: 'primary', from: '1', to: '2' },
  ])
  assert.deepEqual(staleRes.preserved, [])
  assert.deepEqual(
    staleRes.affected.map((n) => n.id),
    ['primary', 'report'],
  )
  assert.ok(staleRes.affected[1].reasons.includes('staleEdge'))
})

test('EG-06: unresolved cycles cannot self-justify freshness; grounded escapes resolve cycles', () => {
  // Pure mutual any-of cycle with no external escape
  const pureCycle = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      {
        scope: 's',
        id: 'a',
        version: '1',
        groups: [{ mode: 'any-of', inputs: [{ id: 'b', consumedVersion: '1' }] }],
      },
      {
        scope: 's',
        id: 'b',
        version: '1',
        groups: [{ mode: 'any-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
      },
    ],
  })
  const pureRes = evaluateAlternatives(pureCycle, [])
  assert.deepEqual(pureRes.fresh, [])
  assert.deepEqual(pureRes.unresolvedCycleNodes, ['a', 'b'])
  assert.deepEqual(
    pureRes.affected.map((n) => n.id),
    ['a', 'b'],
  )
  assert.ok(pureRes.affected.every((n) => n.reasons.includes('unresolvedCycle')))

  // Cycle with an escape: fresh when escape is unchanged; ungrounded when escape changes!
  const escapedCycle = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'src', version: '1', groups: [] },
      {
        scope: 's',
        id: 'a',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: 'b', consumedVersion: '1' },
              { id: 'src', consumedVersion: '1' },
            ],
          },
        ],
      },
      {
        scope: 's',
        id: 'b',
        version: '1',
        groups: [{ mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
      },
    ],
  })

  const groundedRes = evaluateAlternatives(escapedCycle, [])
  assert.deepEqual(groundedRes.affected, [])
  assert.deepEqual(groundedRes.fresh, ['src', 'a', 'b'])
  assert.deepEqual(groundedRes.unresolvedCycleNodes, [])

  const brokenEscapeRes = evaluateAlternatives(escapedCycle, [
    { scope: 's', id: 'src', from: '1', to: '2' },
  ])
  assert.deepEqual(brokenEscapeRes.fresh, [])
  assert.deepEqual(brokenEscapeRes.unresolvedCycleNodes, ['a', 'b'])
  assert.deepEqual(
    brokenEscapeRes.affected.map((n) => n.id),
    ['src', 'a', 'b'],
  )
})

test('EG-06: rejects invalid groups (empty inputs, duplicates, conflicting versions, bad mode)', () => {
  const mk = (groups) => ({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'a', version: '1', groups: [] },
      { scope: 's', id: 'b', version: '1', groups },
    ],
  })
  assert.throws(() => evaluateAlternatives(mk([{ mode: 'any-of', inputs: [] }])))
  assert.throws(() =>
    evaluateAlternatives(mk([{ mode: 'xor', inputs: [{ id: 'a', consumedVersion: '1' }] }])),
  )
  assert.throws(() =>
    evaluateAlternatives(
      mk([
        {
          mode: 'any-of',
          inputs: [
            { id: 'a', consumedVersion: '1' },
            { id: 'a', consumedVersion: '1' },
          ],
        },
      ]),
    ),
  )
  assert.throws(() =>
    evaluateAlternatives(
      mk([
        { mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1' }] },
        { mode: 'any-of', inputs: [{ id: 'a', consumedVersion: '2' }] },
      ]),
    ),
  )
})

test('EG-06: 20,000-node alternatives chain is iterative without recursion', () => {
  const nodes = Array.from({ length: 20000 }, (_, i) => ({
    scope: 's',
    id: String(i),
    version: '1',
    groups:
      i === 0
        ? []
        : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  const res = evaluateAlternatives(
    { scope: 's', complete: true, nodes },
    [{ scope: 's', id: '0', from: '1', to: '2' }],
  )
  assert.equal(res.affected.length, 20000)
  assert.equal(res.fresh.length, 0)
})

test('EG-06 oracle: matches independent brute-force recursive oracle on 100 small acyclic graphs', () => {
  const rng = makeRng(20260601)
  for (let trial = 0; trial < 100; trial++) {
    const n = 3 + Math.floor(rng() * 5) // 3..7 nodes, DAG ordered 0..n-1
    const ids = Array.from({ length: n }, (_, i) => `v${i}`)
    const versionMap = new Map()
    const nodes = []

    for (let i = 0; i < n; i++) {
      const id = ids[i]
      const version = rng() < 0.5 ? '1' : '2'
      versionMap.set(id, version)
      const groups = []
      if (i > 0) {
        const chosenVersion = new Map()
        const numGroups = Math.floor(rng() * 3) // 0..2 groups
        for (let g = 0; g < numGroups; g++) {
          const mode = rng() < 0.5 ? 'all-of' : 'any-of'
          const inputs = []
          for (let j = 0; j < i; j++) {
            if (rng() < 0.45) {
              const upId = ids[j]
              let cv
              if (chosenVersion.has(upId)) {
                cv = chosenVersion.get(upId)
              } else {
                const r = rng()
                cv = r < 0.15 ? null : r < 0.6 ? '1' : '2'
                chosenVersion.set(upId, cv)
              }
              inputs.push({ id: upId, consumedVersion: cv })
            }
          }
          if (inputs.length > 0) groups.push({ mode, inputs })
        }
      }
      nodes.push({ scope: 's', id, version, groups })
    }

    const changes = []
    for (const nd of nodes) {
      if (rng() < 0.3) {
        changes.push({ scope: 's', id: nd.id, from: nd.version, to: '3' })
      }
    }

    const res = evaluateAlternatives({ scope: 's', complete: true, nodes }, changes)

    // Independent brute-force recursive DAG boolean evaluator
    const nodeById = new Map(nodes.map((nd) => [nd.id, nd]))
    const changedSet = new Set(changes.map((c) => c.id))
    const isFreshOracle = (id) => {
      if (changedSet.has(id)) return false
      const nd = nodeById.get(id)
      for (const g of nd.groups) {
        const inputFresh = (inp) =>
          inp.consumedVersion !== null &&
          inp.consumedVersion === versionMap.get(inp.id) &&
          isFreshOracle(inp.id)
        if (g.mode === 'all-of') {
          if (!g.inputs.every(inputFresh)) return false
        } else {
          if (!g.inputs.some(inputFresh)) return false
        }
      }
      return true
    }

    const expectedFresh = new Set(ids.filter(isFreshOracle))
    const expectedAffected = new Set(ids.filter((id) => !expectedFresh.has(id)))

    assert.deepEqual(new Set(res.fresh), expectedFresh)
    assert.deepEqual(new Set(res.affected.map((x) => x.id)), expectedAffected)
    assert.deepEqual(res.unresolvedCycleNodes, [])
  }
})

test('EG-06 oracle: matches independent finite derivation-tree proof-search oracle on 80 cyclic graphs', () => {
  const rng = makeRng(20260602)
  for (let trial = 0; trial < 80; trial++) {
    const n = 3 + Math.floor(rng() * 4) // 3..6 nodes, arbitrary directed cycles allowed
    const ids = Array.from({ length: n }, (_, i) => `c${i}`)
    const versionMap = new Map()
    const nodes = []

    for (let i = 0; i < n; i++) {
      const id = ids[i]
      const version = rng() < 0.7 ? '1' : '2'
      versionMap.set(id, version)
      const chosenVersion = new Map()
      const groups = []
      const numGroups = Math.floor(rng() * 3)
      for (let g = 0; g < numGroups; g++) {
        const mode = rng() < 0.5 ? 'all-of' : 'any-of'
        const inputs = []
        for (let j = 0; j < n; j++) {
          if (rng() < 0.35) {
            const upId = ids[j]
            let cv
            if (chosenVersion.has(upId)) {
              cv = chosenVersion.get(upId)
            } else {
              const r = rng()
              cv = r < 0.1 ? null : r < 0.8 ? '1' : '2'
              chosenVersion.set(upId, cv)
            }
            inputs.push({ id: upId, consumedVersion: cv })
          }
        }
        if (inputs.length > 0) groups.push({ mode, inputs })
      }
      nodes.push({ scope: 's', id, version, groups })
    }

    const changes = []
    for (const nd of nodes) {
      if (rng() < 0.2) {
        changes.push({ scope: 's', id: nd.id, from: nd.version, to: '3' })
      }
    }

    const res = evaluateAlternatives({ scope: 's', complete: true, nodes }, changes)

    // Independent brute-force finite simple derivation-tree oracle:
    // v has a grounded proof iff there is an acyclic proof tree (no repeated node on any path)
    // rooted at v with unchanged nodes and locally version-fresh edges.
    const nodeById = new Map(nodes.map((nd) => [nd.id, nd]))
    const changedSet = new Set(changes.map((c) => c.id))
    const hasFiniteProof = (id, ancestors) => {
      if (changedSet.has(id) || ancestors.has(id)) return false
      const nd = nodeById.get(id)
      const nextAnc = new Set(ancestors)
      nextAnc.add(id)
      for (const g of nd.groups) {
        const edgeOk = (inp) =>
          inp.consumedVersion !== null &&
          inp.consumedVersion === versionMap.get(inp.id) &&
          hasFiniteProof(inp.id, nextAnc)
        if (g.mode === 'all-of') {
          if (!g.inputs.every(edgeOk)) return false
        } else {
          if (!g.inputs.some(edgeOk)) return false
        }
      }
      return true
    }

    // Independent brute-force iterative GFP oracle for unresolvedCycleNodes = GFP \ LFP
    let gfp = new Set(ids)
    while (true) {
      const next = new Set()
      for (const nd of nodes) {
        if (!gfp.has(nd.id) || changedSet.has(nd.id)) continue
        const ok = nd.groups.every((g) => {
          const edgeOk = (inp) =>
            inp.consumedVersion !== null &&
            inp.consumedVersion === versionMap.get(inp.id) &&
            gfp.has(inp.id)
          return g.mode === 'all-of' ? g.inputs.every(edgeOk) : g.inputs.some(edgeOk)
        })
        if (ok) next.add(nd.id)
      }
      if (next.size === gfp.size) break
      gfp = next
    }

    const expectedFresh = new Set(ids.filter((id) => hasFiniteProof(id, new Set())))
    const expectedUnresolved = new Set([...gfp].filter((id) => !expectedFresh.has(id)))

    assert.deepEqual(new Set(res.fresh), expectedFresh)
    assert.deepEqual(new Set(res.unresolvedCycleNodes), expectedUnresolved)
  }
})

// ---------------------------------------------------------------------------
// EG-07: Bounded explanations (iterateCausalPaths & explainImpact)
// ---------------------------------------------------------------------------

test('EG-07 acceptance: diamond yields two distinct simple causal witnesses when requested', () => {
  const frozenGraph = deepFreeze(graph)
  const frozenChanges = deepFreeze([change])
  const res = explainImpact(frozenGraph, frozenChanges, { targets: ['d'] })
  assert.equal(res.complete, true)
  assert.deepEqual(res.roots, ['a'])
  assert.deepEqual(res.omittedRoots, [])
  assert.equal(res.truncated, false)
  assert.deepEqual(res.reasons, [])
  assert.deepEqual(res.paths, [
    { root: 'a', target: 'd', path: ['a', 'b', 'd'], depth: 2 },
    { root: 'a', target: 'd', path: ['a', 'c', 'd'], depth: 2 },
  ])
})

test('EG-07 acceptance: stops deterministically on cycles (simple paths only) without false truncation', () => {
  const cyclic = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [node('a', 'c', 'a'), node('b', 'a'), node('c', 'b')],
  })
  const res = explainImpact(cyclic, [change])
  assert.equal(res.truncated, false)
  assert.deepEqual(res.reasons, [])
  assert.ok(res.stats.cyclesSkipped >= 2)
  assert.deepEqual(
    res.paths.map((p) => p.path),
    [['a'], ['a', 'b'], ['a', 'b', 'c']],
  )
})

test('EG-07 acceptance: exposes truncation explicitly for every budget and never falsely truncates exact fit', () => {
  // maxPaths: 1 truncates diamond; maxPaths: 2 is exact fit (not truncated)
  const cutPath = explainImpact(graph, [change], { targets: ['d'], maxPaths: 1 })
  assert.equal(cutPath.paths.length, 1)
  assert.equal(cutPath.truncated, true)
  assert.deepEqual(cutPath.reasons, ['maxPaths'])

  const exactPath = explainImpact(graph, [change], { targets: ['d'], maxPaths: 2 })
  assert.equal(exactPath.paths.length, 2)
  assert.equal(exactPath.truncated, false)
  assert.deepEqual(exactPath.reasons, [])

  // maxDepth: 1 truncates diamond (d is at depth 2); maxDepth: 2 is exact fit
  const cutDepth = explainImpact(graph, [change], { maxDepth: 1 })
  assert.equal(cutDepth.truncated, true)
  assert.deepEqual(cutDepth.reasons, ['maxDepth'])
  assert.deepEqual(
    cutDepth.paths.map((p) => p.path),
    [['a'], ['a', 'b'], ['a', 'c']],
  )

  const exactDepth = explainImpact(graph, [change], { maxDepth: 2 })
  assert.equal(exactDepth.truncated, false)
  assert.deepEqual(exactDepth.reasons, [])

  // maxRoots: 1 of 2 roots truncates; explicit roots subset selects requested order
  const twoChanges = [change, { scope: 's', id: 'd', from: '1', to: '2' }]
  const cutRoots = explainImpact(graph, twoChanges, { maxRoots: 1 })
  assert.deepEqual(cutRoots.roots, ['a'])
  assert.deepEqual(cutRoots.omittedRoots, ['d'])
  assert.equal(cutRoots.truncated, true)
  assert.deepEqual(cutRoots.reasons, ['maxRoots'])

  const pickedRoot = explainImpact(graph, twoChanges, { roots: ['d'] })
  assert.deepEqual(pickedRoot.roots, ['d'])
  assert.deepEqual(pickedRoot.omittedRoots, [])
  assert.equal(pickedRoot.truncated, false)
  assert.deepEqual(pickedRoot.paths, [{ root: 'd', target: 'd', path: ['d'], depth: 0 }])

  // maxSteps truncation
  const cutSteps = explainImpact(graph, [change], { maxSteps: 2 })
  assert.equal(cutSteps.truncated, true)
  assert.deepEqual(cutSteps.reasons, ['maxSteps'])

  // Early consumer break on iterateCausalPaths marks consumerStopped
  const iter = iterateCausalPaths(graph, [change])
  const seen = []
  for (const w of iter) {
    seen.push(w)
    break
  }
  assert.equal(seen.length, 1)
  assert.equal(iter.done, true)
  assert.equal(iter.truncated, true)
  assert.deepEqual(iter.reasons, ['consumerStopped'])

  // Partial graph preserves complete:false even when exhaustive
  const partial = explainImpact({ ...graph, complete: false }, [change], { targets: ['d'] })
  assert.equal(partial.complete, false)
  assert.equal(partial.truncated, false)
})

test('EG-07: handles 20,000-node chain iteratively without stack overflow', () => {
  const nodes = Array.from({ length: 20000 }, (_, i) =>
    i ? node(String(i), String(i - 1)) : node('0'),
  )
  const chainGraph = { scope: 's', complete: true, nodes }

  // Default limits bound depth cleanly with explicit truncation
  const bounded = explainImpact(chainGraph, [{ ...change, id: '0' }])
  assert.equal(bounded.truncated, true)
  assert.ok(bounded.reasons.includes('maxDepth'))
  assert.equal(bounded.paths.length, DEFAULT_EXPLAIN_LIMITS.maxDepth + 1)

  // Deep iterative walk reaching leaf 19999 with zero recursion
  const deep = explainImpact(chainGraph, [{ ...change, id: '0' }], {
    targets: ['19999'],
    maxDepth: 20000,
    maxPaths: 1,
    maxSteps: 25000,
  })
  assert.equal(deep.truncated, false)
  assert.deepEqual(deep.reasons, [])
  assert.equal(deep.paths.length, 1)
  assert.equal(deep.paths[0].depth, 19999)
  assert.equal(deep.paths[0].path[0], '0')
  assert.equal(deep.paths[0].path[19999], '19999')
})

test('EG-07: rejects invalid options eagerly', () => {
  assert.throws(() => iterateCausalPaths(graph, [change], null), { message: 'invalid options' })
  assert.throws(() => iterateCausalPaths(graph, [change], { maxDepth: -1 }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { maxPaths: 1.5 }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { maxSteps: Number.POSITIVE_INFINITY }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { maxRoots: NaN }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { roots: ['b'] }), {
    message: 'invalid options',
  }) // not a changed root
  assert.throws(() => iterateCausalPaths(graph, [change], { roots: ['a', 'a'] }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { targets: ['missing'] }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { targets: ['d', 'd'] }), {
    message: 'invalid options',
  })
  // Regression: unknown / misspelled option keys must reject eagerly without leaking key name
  assert.throws(() => explainImpact(graph, [change], { maxdepth: 0 }), {
    message: 'invalid options',
  })
  assert.throws(() => iterateCausalPaths(graph, [change], { SECRET_KEY_99: 1 }), {
    message: 'invalid options',
  })
})

test('EG-07 oracle: matches independent recursive simple-path enumerator on 60 random cyclic graphs', () => {
  const rng = makeRng(202607)
  for (let trial = 0; trial < 60; trial++) {
    const n = 3 + Math.floor(rng() * 4) // 3..6 nodes
    const ids = Array.from({ length: n }, (_, i) => `p${i}`)
    const nodes = ids.map((id) => ({ scope: 's', id, version: '1', inputs: [] }))
    const children = new Map(ids.map((id) => [id, []]))
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (rng() < 0.35) {
          nodes[i].inputs.push(ids[j])
          children.get(ids[j]).push(ids[i])
        }
      }
    }
    const rootId = ids[0]
    const changes = [{ scope: 's', id: rootId, from: '1', to: '2' }]

    const res = explainImpact(
      { scope: 's', complete: true, nodes },
      changes,
      { maxDepth: 20, maxPaths: 5000, maxSteps: 50000 },
    )
    assert.equal(res.truncated, false)

    // Independent recursive simple-path enumerator oracle
    const expected = []
    const walk = (curr, path, seen) => {
      expected.push(path.join('->'))
      for (const nxt of children.get(curr)) {
        if (seen.has(nxt)) continue
        seen.add(nxt)
        path.push(nxt)
        walk(nxt, path, seen)
        path.pop()
        seen.delete(nxt)
      }
    }
    walk(rootId, [rootId], new Set([rootId]))

    assert.deepEqual(
      res.paths.map((w) => w.path.join('->')),
      expected,
    )
  }
})

// ---------------------------------------------------------------------------
// Trust boundary: Error messages must NEVER leak caller identifiers or values
// ---------------------------------------------------------------------------

test('Trust boundary: error messages never leak caller IDs, scopes, or versions', () => {
  const secrets = ['SECRET_SCOPE_99', 'SECRET_NODE_88', 'SECRET_VER_77', 'SECRET_MISSING_66']
  const badCalls = [
    () =>
      impact(
        {
          scope: 'SECRET_SCOPE_99',
          complete: true,
          nodes: [
            {
              scope: 'OTHER_SECRET',
              id: 'SECRET_NODE_88',
              version: 'SECRET_VER_77',
              inputs: [],
            },
          ],
        },
        [],
      ),
    () =>
      impact(
        {
          scope: 'SECRET_SCOPE_99',
          complete: true,
          nodes: [
            {
              scope: 'SECRET_SCOPE_99',
              id: 'SECRET_NODE_88',
              version: 'SECRET_VER_77',
              inputs: ['SECRET_MISSING_66'],
            },
          ],
        },
        [],
      ),
    () =>
      validateSnapshot(
        {
          scope: 'SECRET_SCOPE_99',
          complete: true,
          nodes: [
            {
              scope: 'SECRET_SCOPE_99',
              id: 'SECRET_NODE_88',
              version: 'SECRET_VER_77',
              inputs: [{ id: 'SECRET_MISSING_66', consumedVersion: 'SECRET_VER_77' }],
            },
          ],
        },
        [],
      ),
    () =>
      evaluateAlternatives(
        {
          scope: 'SECRET_SCOPE_99',
          complete: true,
          nodes: [
            {
              scope: 'SECRET_SCOPE_99',
              id: 'SECRET_NODE_88',
              version: 'SECRET_VER_77',
              groups: [
                {
                  mode: 'any-of',
                  inputs: [{ id: 'SECRET_MISSING_66', consumedVersion: 'SECRET_VER_77' }],
                },
              ],
            },
          ],
        },
        [],
      ),
    () =>
      explainImpact(
        {
          scope: 'SECRET_SCOPE_99',
          complete: true,
          nodes: [
            {
              scope: 'SECRET_SCOPE_99',
              id: 'SECRET_NODE_88',
              version: 'SECRET_VER_77',
              inputs: [],
            },
          ],
        },
        [{ scope: 'SECRET_SCOPE_99', id: 'SECRET_NODE_88', from: 'SECRET_VER_77', to: 'v2' }],
        { targets: ['SECRET_MISSING_66'] },
      ),
  ]

  for (const fn of badCalls) {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof Error)
      for (const secret of secrets) {
        assert.equal(err.message.includes(secret), false)
      }
      return true
    })
  }
})

test('Zero-budget boundaries and no-op changes behave deterministically in EG-07', () => {
  const noop = explainImpact(graph, [{ ...change, to: '1' }])
  assert.deepEqual(noop, {
    complete: true,
    roots: [],
    omittedRoots: [],
    paths: [],
    truncated: false,
    reasons: [],
    stats: { visitedSteps: 0, emittedPaths: 0, cyclesSkipped: 0, examinedEdges: 0 },
  })

  const zeroRoots = explainImpact(graph, [change], { maxRoots: 0 })
  assert.equal(zeroRoots.truncated, true)
  assert.deepEqual(zeroRoots.reasons, ['maxRoots'])
  assert.deepEqual(zeroRoots.omittedRoots, ['a'])

  const zeroDepth = explainImpact(graph, [change], { maxDepth: 0 })
  assert.equal(zeroDepth.truncated, true)
  assert.deepEqual(zeroDepth.reasons, ['maxDepth'])
  assert.deepEqual(zeroDepth.paths, [{ root: 'a', target: 'a', path: ['a'], depth: 0 }])

  const zeroPaths = explainImpact(graph, [change], { maxPaths: 0 })
  assert.equal(zeroPaths.truncated, true)
  assert.deepEqual(zeroPaths.reasons, ['maxPaths'])
  assert.deepEqual(zeroPaths.paths, [])

  const zeroSteps = explainImpact(graph, [change], { maxSteps: 0 })
  assert.equal(zeroSteps.truncated, true)
  assert.deepEqual(zeroSteps.reasons, ['maxSteps'])
  assert.deepEqual(zeroSteps.paths, [])
})

test('Prototype-key node IDs and frozen inputs work across EG-05, EG-06, and EG-07', () => {
  const vSnap = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: '__proto__', version: '2', inputs: [] },
      {
        scope: 's',
        id: 'constructor',
        version: '1',
        inputs: [{ id: '__proto__', consumedVersion: '1' }],
      },
    ],
  })
  const vRes = validateSnapshot(vSnap, [])
  assert.equal(vRes.hasStaleEdges, true)
  assert.equal(vRes.affected[0].id, 'constructor')

  const aSnap = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: '__proto__', version: '1', groups: [] },
      { scope: 's', id: 'toString', version: '1', groups: [] },
      {
        scope: 's',
        id: 'constructor',
        version: '1',
        groups: [
          {
            mode: 'any-of',
            inputs: [
              { id: '__proto__', consumedVersion: '1' },
              { id: 'toString', consumedVersion: '1' },
            ],
          },
        ],
      },
    ],
  })
  const aRes = evaluateAlternatives(aSnap, [
    { scope: 's', id: '__proto__', from: '1', to: '2' },
  ])
  assert.deepEqual(
    aRes.affected.map((x) => x.id),
    ['__proto__'],
  )
  assert.deepEqual(
    aRes.preserved.map((x) => x.id),
    ['constructor'],
  )

  const eGraph = deepFreeze({
    scope: 's',
    complete: true,
    nodes: [
      node('__proto__'),
      node('constructor', '__proto__'),
      node('toString', '__proto__'),
      node('valueOf', 'constructor', 'toString'),
    ],
  })
  const eRes = explainImpact(
    eGraph,
    deepFreeze([{ scope: 's', id: '__proto__', from: '1', to: '2' }]),
    deepFreeze({ targets: ['valueOf'] }),
  )
  assert.equal(eRes.truncated, false)
  assert.deepEqual(
    eRes.paths.map((p) => p.path),
    [
      ['__proto__', 'constructor', 'valueOf'],
      ['__proto__', 'toString', 'valueOf'],
    ],
  )
})

// ---------------------------------------------------------------------------
// Adversarial review regressions (via/origin forest, CPU bound, targets
// precision, iterator early return, option keys, accessor inputs, changes err)
// ---------------------------------------------------------------------------

function assertViaForest(entries) {
  const indexById = new Map(entries.map((e, i) => [e.id, i]))
  for (const entry of entries) {
    const seen = new Set([entry.id])
    let cur = entry
    while (cur.via !== null) {
      assert.ok(
        indexById.has(cur.via),
        `dangling via: ${cur.id} -> ${cur.via} not in affected`,
      )
      assert.ok(
        indexById.get(cur.via) < indexById.get(cur.id),
        `non-tree via order: ${cur.id} -> ${cur.via}`,
      )
      assert.equal(seen.has(cur.via), false, `cyclic via at ${cur.id} -> ${cur.via}`)
      seen.add(cur.via)
      cur = entries[indexById.get(cur.via)]
    }
  }
}

test('Regression EG-05: via chains terminate at null within affected for mutually stale, self-stale, and cyclic snapshots', () => {
  // Mutually stale 2-cycle
  const mutual = validateSnapshot({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'x', version: 'x2', inputs: [{ id: 'y', consumedVersion: 'y1' }] },
      { scope: 's', id: 'y', version: 'y2', inputs: [{ id: 'x', consumedVersion: 'x1' }] },
    ],
  })
  assertViaForest(mutual.snapshotImpact)
  assertViaForest(mutual.affected)
  assert.deepEqual(
    mutual.affected.map((a) => ({ id: a.id, via: a.via, origin: a.origin })),
    [
      { id: 'x', via: null, origin: { kind: 'staleEdge', from: 'y' } },
      { id: 'y', via: null, origin: { kind: 'staleEdge', from: 'x' } },
    ],
  )

  // Self-stale node
  const selfStale = validateSnapshot({
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'x', version: 'x2', inputs: [{ id: 'x', consumedVersion: 'x1' }] },
    ],
  })
  assertViaForest(selfStale.affected)
  assert.equal(selfStale.affected[0].via, null)
  assert.deepEqual(selfStale.affected[0].origin, { kind: 'staleEdge', from: 'x' })

  // Property check across 200 random cyclic versioned graphs
  const rng = makeRng(20260599)
  for (let trial = 0; trial < 200; trial++) {
    const n = 2 + Math.floor(rng() * 7)
    const complete = rng() < 0.5
    const ids = Array.from({ length: n }, (_, i) => `v${i}`)
    const versionMap = new Map()
    const nodes = ids.map((id) => {
      const v = !complete && rng() < 0.25 ? null : rng() < 0.5 ? '1' : '2'
      versionMap.set(id, v)
      return { scope: 's', id, version: v, inputs: [] }
    })
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (rng() < 0.3) {
          const r = rng()
          const consumedVersion = r < 0.2 ? null : r < 0.6 ? '1' : '2'
          nodes[i].inputs.push({ id: ids[j], consumedVersion })
        }
      }
    }
    const changes = []
    for (const id of ids) {
      const v = versionMap.get(id)
      if (v !== null && rng() < 0.25) {
        changes.push({ scope: 's', id, from: v, to: '3' })
      }
    }
    const res = validateSnapshot({ scope: 's', complete, nodes }, changes)
    assertViaForest(res.snapshotImpact)
    assertViaForest(res.affected)
  }
})

test('Regression EG-06: via chains terminate at null within affected for pure cycles, self-loops, and random cyclic graphs', () => {
  // Pure any-of 2-cycle
  const pureCycle = evaluateAlternatives(
    {
      scope: 's',
      complete: true,
      nodes: [
        {
          scope: 's',
          id: 'a',
          version: '1',
          groups: [{ mode: 'any-of', inputs: [{ id: 'b', consumedVersion: '1' }] }],
        },
        {
          scope: 's',
          id: 'b',
          version: '1',
          groups: [{ mode: 'any-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
        },
      ],
    },
    [],
  )
  assertViaForest(pureCycle.affected)
  assert.deepEqual(
    pureCycle.affected.map((x) => ({ id: x.id, via: x.via, origin: x.origin })),
    [
      { id: 'a', via: null, origin: { kind: 'unresolvedCycle', from: 'b' } },
      { id: 'b', via: 'a', origin: null },
    ],
  )

  // Self-loop node
  const selfLoop = evaluateAlternatives(
    {
      scope: 's',
      complete: true,
      nodes: [
        {
          scope: 's',
          id: 'a',
          version: '1',
          groups: [{ mode: 'any-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
        },
      ],
    },
    [],
  )
  assertViaForest(selfLoop.affected)
  assert.equal(selfLoop.affected[0].via, null)
  assert.deepEqual(selfLoop.affected[0].origin, { kind: 'unresolvedCycle', from: 'a' })

  // Property check across 200 random cyclic alternative graphs
  const rng = makeRng(20260699)
  for (let trial = 0; trial < 200; trial++) {
    const n = 2 + Math.floor(rng() * 6)
    const complete = rng() < 0.5
    const ids = Array.from({ length: n }, (_, i) => `a${i}`)
    const versionMap = new Map()
    const nodes = []
    for (let i = 0; i < n; i++) {
      const id = ids[i]
      const v = !complete && rng() < 0.2 ? null : rng() < 0.6 ? '1' : '2'
      versionMap.set(id, v)
      const chosen = new Map()
      const groups = []
      const numGroups = Math.floor(rng() * 3)
      for (let g = 0; g < numGroups; g++) {
        const mode = rng() < 0.5 ? 'all-of' : 'any-of'
        const inputs = []
        for (let j = 0; j < n; j++) {
          if (rng() < 0.35) {
            const upId = ids[j]
            let cv
            if (chosen.has(upId)) {
              cv = chosen.get(upId)
            } else {
              const r = rng()
              cv = r < 0.15 ? null : r < 0.7 ? '1' : '2'
              chosen.set(upId, cv)
            }
            inputs.push({ id: upId, consumedVersion: cv })
          }
        }
        if (inputs.length > 0) groups.push({ mode, inputs })
      }
      nodes.push({ scope: 's', id, version: v, groups })
    }
    const changes = []
    for (const id of ids) {
      const v = versionMap.get(id)
      if (v !== null && rng() < 0.2) {
        changes.push({ scope: 's', id, from: v, to: '3' })
      }
    }
    const res = evaluateAlternatives({ scope: 's', complete, nodes }, changes)
    assertViaForest(res.affected)
  }
})

test('Regression EG-07: maxDepth pops after first witness so examinedEdges stays bounded regardless of hub out-degree', () => {
  // High-fanout hub at maxDepth reached via 200 distinct paths (200 * 5000 = 1,000,000 child checks if unpopped)
  const B = 200
  const M = 5000
  const nodes = [node('a')]
  for (let i = 0; i < B; i++) nodes.push(node(`b${i}`, 'a'))
  nodes.push(node('hub', ...Array.from({ length: B }, (_, i) => `b${i}`)))
  for (let j = 0; j < M; j++) nodes.push(node(`d${j}`, 'hub'))
  const hubGraph = { scope: 's', complete: true, nodes }
  const hubChange = [{ scope: 's', id: 'a', from: '1', to: '2' }]

  // Without targets: stops scanning hub children after 1 witness per visit
  const noTargetRes = explainImpact(hubGraph, hubChange, {
    maxDepth: 2,
    maxPaths: 1000,
    maxSteps: 1000,
  })
  assert.equal(noTargetRes.truncated, true)
  assert.deepEqual(noTargetRes.reasons, ['maxDepth'])
  assert.equal(noTargetRes.stats.visitedSteps, 1 + 2 * B) // a + 200*(b_i + hub)
  assert.equal(noTargetRes.stats.examinedEdges, 3 * B) // 200 a->b_i + 200 b_i->hub + 200 single hub->d0 witnesses
  assert.ok(noTargetRes.stats.examinedEdges < M)
  assert.equal(noTargetRes.paths.length, 1 + 2 * B)

  // With targets: ['hub']: prunes dead d_j branch completely, exhaustive with truncated: false
  const targetedRes = explainImpact(hubGraph, hubChange, {
    targets: ['hub'],
    maxDepth: 2,
    maxPaths: 1000,
    maxSteps: 1000,
  })
  assert.equal(targetedRes.truncated, false)
  assert.deepEqual(targetedRes.reasons, [])
  assert.equal(targetedRes.paths.length, B)
  assert.equal(targetedRes.stats.visitedSteps, 1 + 2 * B)
  assert.equal(targetedRes.stats.examinedEdges, 2 * B)
})

test('Regression EG-07: targets prune dead branches so exact fit does not falsely report maxDepth', () => {
  // Linear chain a -> b -> c with targets: ['b'], maxDepth: 1
  const chain = {
    scope: 's',
    complete: true,
    nodes: [node('a'), node('b', 'a'), node('c', 'b')],
  }
  const res = explainImpact(chain, [change], { targets: ['b'], maxDepth: 1 })
  assert.equal(res.truncated, false)
  assert.deepEqual(res.reasons, [])
  assert.deepEqual(res.paths, [{ root: 'a', target: 'b', path: ['a', 'b'], depth: 1 }])

  // Cyclic graph a -> b -> c -> b with targets: ['b'], maxDepth: 1 (all targets already on path)
  const cyclic = {
    scope: 's',
    complete: true,
    nodes: [node('a'), node('b', 'a', 'c'), node('c', 'b')],
  }
  const cycRes = explainImpact(cyclic, [change], { targets: ['b'], maxDepth: 1 })
  assert.equal(cycRes.truncated, false)
  assert.deepEqual(cycRes.reasons, [])
  assert.deepEqual(cycRes.paths, [{ root: 'a', target: 'b', path: ['a', 'b'], depth: 1 }])

  // Empty targets list yields 0 paths and is not falsely truncated
  const emptyTargets = explainImpact(chain, [change], { targets: [], maxDepth: 0 })
  assert.equal(emptyTargets.truncated, false)
  assert.deepEqual(emptyTargets.reasons, [])
  assert.deepEqual(emptyTargets.paths, [])
})

test('Regression EG-07: iterator return()/throw() before first next() and truncated while !done', () => {
  // Unstarted iterator reports done:false and truncated:true until exhausted
  const it1 = iterateCausalPaths(graph, [change])
  assert.equal(it1.done, false)
  assert.equal(it1.truncated, true)
  const closed = it1.return()
  assert.equal(closed.done, true)
  assert.equal(it1.done, true)
  assert.equal(it1.truncated, true)
  assert.deepEqual(it1.reasons, ['consumerStopped'])
  assert.deepEqual([...it1], [])

  // Unstarted throw() also marks done:true and consumerStopped
  const it2 = iterateCausalPaths(graph, [change])
  assert.throws(() => it2.throw(new Error('abort')), { message: 'abort' })
  assert.equal(it2.done, true)
  assert.equal(it2.truncated, true)
  assert.deepEqual(it2.reasons, ['consumerStopped'])

  // Natural completion followed by return() stays truncated:false
  const it3 = iterateCausalPaths(graph, [change])
  assert.equal(it3.truncated, true)
  const all = [...it3]
  assert.ok(all.length > 0)
  assert.equal(it3.done, true)
  assert.equal(it3.truncated, false)
  assert.deepEqual(it3.reasons, [])
  it3.return()
  assert.equal(it3.truncated, false)
  assert.deepEqual(it3.reasons, [])
})

test('Regression trust boundary: accessor-property inputs are read once and cannot smuggle duplicates', () => {
  // impact(): inputs getter returns [] first, then duplicate ['a', 'a']
  let reads1 = 0
  const sneakyNode1 = {
    scope: 's',
    id: 'b',
    version: '1',
    get inputs() {
      reads1++
      return reads1 === 1 ? [] : ['a', 'a']
    },
  }
  const r1 = impact(
    { scope: 's', complete: true, nodes: [node('a'), sneakyNode1] },
    [change],
  )
  assert.equal(reads1, 1)
  assert.deepEqual(r1.affected, [{ id: 'a', via: null }])

  // validateSnapshot(): inputs getter returns [] first, then conflicting stale entries
  let reads2 = 0
  const sneakyNode2 = {
    scope: 's',
    id: 'b',
    version: '1',
    get inputs() {
      reads2++
      return reads2 === 1
        ? []
        : [
            { id: 'a', consumedVersion: '1' },
            { id: 'a', consumedVersion: '2' },
          ]
    },
  }
  const r2 = validateSnapshot({
    scope: 's',
    complete: true,
    nodes: [{ scope: 's', id: 'a', version: '2', inputs: [] }, sneakyNode2],
  })
  assert.equal(reads2, 1)
  assert.deepEqual(r2.staleEdges, [])
  assert.deepEqual(r2.affected, [])
})

test('Regression trust boundary: non-array changes error messages and array-shaped record rejection', () => {
  // impact() retains baseline 'invalid graph' message when changes is not an array
  assert.throws(() => impact(graph, null), { message: 'invalid graph' })

  // EG-05..EG-07 APIs report 'invalid change' when changes is not an array
  const vGraph = { scope: 's', complete: true, nodes: [] }
  const aGraph = { scope: 's', complete: true, nodes: [] }
  assert.throws(() => validateSnapshot(vGraph, null), { message: 'invalid change' })
  assert.throws(() => evaluateAlternatives(aGraph, null), { message: 'invalid change' })
  assert.throws(() => explainImpact(graph, null), { message: 'invalid change' })
  assert.throws(() => iterateCausalPaths(graph, null), { message: 'invalid change' })

  // Array-shaped node/change records are rejected across APIs
  const arrNode = Object.assign([], { scope: 's', id: 'a', version: '1', inputs: [] })
  assert.throws(() => impact({ scope: 's', complete: true, nodes: [arrNode] }, []), {
    message: 'invalid node',
  })
  const arrChange = Object.assign([], { scope: 's', id: 'a', from: '1', to: '2' })
  assert.throws(() => impact(graph, [arrChange]), { message: 'invalid change' })
})


