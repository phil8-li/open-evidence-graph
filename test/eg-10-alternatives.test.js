// EG-10: evaluateAlternatives on complex topologies.
// Part 1 pins named topologies. Part 2 is an independent oracle sweep that adds
// generations, restorations and the grounding witness to the EG-08 oracle's
// subset-enumeration approach (no code is shared with `src/` or with the EG-08
// oracle file).
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyChanges, evaluateAlternatives, reverifyInputs } from '../index.js'

const S = 'demo'
const edge = (id, consumedVersion = '1') => ({ id, consumedVersion })
const allOf = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((i) => (typeof i === 'string' ? edge(i) : i)) })
const anyOf = (...inputs) => ({ mode: 'any-of', inputs: inputs.map((i) => (typeof i === 'string' ? edge(i) : i)) })
const node = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const tomb = (id) => ({ scope: S, id, state: 'deleted', deletedFromVersion: '1' })
const graphOf = (nodes, extra = {}) => ({ scope: S, complete: true, lifecycle: true, nodes, ...extra })
const upd = (id, to = '2') => ({ scope: S, id, from: '1', to })
const del = (id) => ({ scope: S, id, kind: 'delete', from: '1' })
const ids = (list) => list.map((x) => x.id)

// Every declared node is in exactly one class.
function assertPartition(graph, res) {
  const all = graph.nodes.map((n) => n.id)
  const classes = [res.fresh, res.possibleImpactNodes, res.provenInvalidNodes, res.uncertifiedNodes]
  const seen = new Map()
  classes.forEach((list, index) => {
    for (const id of list) {
      assert.equal(seen.has(id), false, `node in two classes: ${id}`)
      seen.set(id, index)
    }
  })
  assert.deepEqual([...seen.keys()].sort(), [...all].sort())
  for (const a of res.affected) {
    assert.equal(a.provenInvalid, res.provenInvalidNodes.includes(a.id))
    assert.equal(a.assessment, a.provenInvalid ? 'provenInvalid' : 'possibleImpact')
    if (!a.provenInvalid) assert.ok(res.possibleImpactNodes.includes(a.id))
  }
}

// Follow the grounding witness of a fresh node down to a node with no dependencies.
function groundedPath(res, id) {
  const byId = new Map(res.grounding.map((g) => [g.id, g]))
  const path = [id]
  let cur = byId.get(id)
  assert.ok(cur, 'fresh node without grounding')
  const seen = new Set([id])
  while (cur.via !== null) {
    assert.equal(seen.has(cur.via), false, 'grounding must not loop')
    seen.add(cur.via)
    path.push(cur.via)
    cur = byId.get(cur.via)
    assert.ok(cur, 'grounding must stay within fresh nodes')
  }
  assert.equal(byId.get(id).depth, path.length - 1)
  return path
}

// ---------------------------------------------------------------------------
// Named topologies
// ---------------------------------------------------------------------------

test('EG-10: all-of and any-of groups combine on one node', () => {
  // report needs BOTH (schema AND rules) and ONE OF (feedA, feedB).
  const g = graphOf([
    node('schema'),
    node('rules'),
    node('feedA'),
    node('feedB'),
    node('report', allOf('schema', 'rules'), anyOf('feedA', 'feedB')),
  ])
  const base = evaluateAlternatives(g)
  assert.deepEqual(base.fresh, ['schema', 'rules', 'feedA', 'feedB', 'report'])
  assert.deepEqual(base.preserved, [])

  // Losing one alternative: preserved by the other.
  const oneFeed = evaluateAlternatives(g, [del('feedA')])
  assert.deepEqual(oneFeed.fresh, ['schema', 'rules', 'feedB', 'report'])
  assert.deepEqual(oneFeed.preserved, [
    { id: 'report', disturbedInputs: ['feedA'], preservedBy: [{ groupIndex: 1, mode: 'any-of', freshInputs: ['feedB'] }] },
  ])
  // Losing both alternatives: proven invalid through the any-of group.
  const noFeed = evaluateAlternatives(g, [del('feedA'), del('feedB')])
  assert.deepEqual(noFeed.provenInvalidNodes, ['feedA', 'feedB', 'report'])
  assert.deepEqual(noFeed.affected[2].unsatisfiedGroups, [1])
  // One alternative deleted, the other only updated: affected, not proven.
  const mixed = evaluateAlternatives(g, [del('feedA'), upd('feedB')])
  assert.deepEqual(mixed.provenInvalidNodes, ['feedA'])
  assert.deepEqual(mixed.possibleImpactNodes, ['feedB', 'report'])
  // A mandatory input updated: no alternative can help, but nothing is proven.
  const mandatory = evaluateAlternatives(g, [upd('schema')])
  assert.deepEqual(mandatory.possibleImpactNodes, ['schema', 'report'])
  assert.deepEqual(mandatory.provenInvalidNodes, [])
  assert.deepEqual(mandatory.affected[1].unsatisfiedGroups, [0])
  // A mandatory input deleted: proven, whatever the alternatives say.
  const gone = evaluateAlternatives(g, [del('rules')])
  assert.deepEqual(gone.provenInvalidNodes, ['rules', 'report'])
  for (const res of [base, oneFeed, noFeed, mixed, mandatory, gone]) assertPartition(g, res)
})

test('EG-10: consumers that approved different versions of one input are judged separately', () => {
  // `data` is at 2. `old` approved 1, `current` approved 2, `mixed` has one alternative of each.
  const g = graphOf([
    { ...node('data'), version: '2' },
    { ...node('other'), version: '1' },
    node('old', allOf(edge('data', '1'))),
    node('current', allOf(edge('data', '2'))),
    node('either', anyOf(edge('data', '1'), edge('other', '1'))),
    node('downstreamOld', allOf('old')),
    node('downstreamCurrent', allOf('current')),
  ])
  const res = evaluateAlternatives(g)
  assert.deepEqual(res.fresh, ['data', 'other', 'current', 'either', 'downstreamCurrent'])
  assert.deepEqual(res.staleEdges.map((e) => [e.from, e.to]), [
    ['data', 'old'],
    ['data', 'either'],
  ])
  assert.deepEqual(res.possibleImpactNodes, ['old', 'downstreamOld'])
  assert.deepEqual(res.provenInvalidNodes, [])
  assert.deepEqual(ids(res.preserved), ['either'])
  assertPartition(g, res)

  // Within one node the same input cannot be approved at two versions.
  const split = graphOf([node('data'), node('x', anyOf(edge('data', '1')), allOf(edge('data', '2')))])
  assert.throws(() => evaluateAlternatives(split), { message: 'invalid group' })
})

test('EG-10: overlapping alternatives share inputs without double counting', () => {
  // `shared` appears in both any-of groups of `report`, next to a private alternative each.
  const g = graphOf([
    node('shared'),
    node('left'),
    node('right'),
    node('report', anyOf('shared', 'left'), anyOf('shared', 'right')),
  ])
  // Losing the shared input: each group falls back on its private alternative.
  const noShared = evaluateAlternatives(g, [del('shared')])
  assert.deepEqual(noShared.fresh, ['left', 'right', 'report'])
  assert.deepEqual(noShared.preserved[0].preservedBy, [
    { groupIndex: 0, mode: 'any-of', freshInputs: ['left'] },
    { groupIndex: 1, mode: 'any-of', freshInputs: ['right'] },
  ])
  assert.deepEqual(noShared.deletedInputEdges ?? [], [])
  // Losing both private alternatives: the shared input carries both groups.
  const onlyShared = evaluateAlternatives(g, [del('left'), del('right')])
  assert.deepEqual(onlyShared.fresh, ['shared', 'report'])
  // Losing the shared input and one private alternative: one group is dead.
  const oneDead = evaluateAlternatives(g, [del('shared'), del('left')])
  assert.deepEqual(oneDead.provenInvalidNodes, ['shared', 'left', 'report'])
  assert.deepEqual(oneDead.affected.find((a) => a.id === 'report').unsatisfiedGroups, [0])
  for (const res of [noShared, onlyShared, oneDead]) assertPartition(g, res)

  // The post-delete snapshot lists the shared edge once.
  const post = evaluateAlternatives(applyChanges(g, [del('shared')]))
  assert.deepEqual(post.deletedInputEdges.map((e) => [e.from, e.to]), [['shared', 'report']])
})

test('EG-10: missing and unknown inputs are never usable alternatives', () => {
  // Complete manifest, dangling alternative.
  const dangling = graphOf(
    [node('live'), node('kept', anyOf('nowhere', 'live')), node('lost', anyOf('nowhere')), node('strict', allOf('nowhere', 'live'))],
    { danglingReferences: 'report' },
  )
  const d = evaluateAlternatives(dangling)
  assert.deepEqual(d.fresh, ['live', 'kept'])
  assert.deepEqual(d.provenInvalidNodes, ['lost', 'strict'])
  assert.deepEqual(d.preserved, [
    { id: 'kept', disturbedInputs: ['nowhere'], preservedBy: [{ groupIndex: 0, mode: 'any-of', freshInputs: ['live'] }] },
  ])
  assertPartition(dangling, d)

  // Incomplete manifest: the same edges prove nothing and certify nothing.
  const partial = { ...dangling, complete: false }
  const p = evaluateAlternatives(partial)
  assert.deepEqual(p.fresh, [])
  assert.deepEqual(p.provenInvalidNodes, [])
  assert.deepEqual(p.preserved, [])
  assert.deepEqual(p.possibleImpactNodes, ['kept', 'lost', 'strict'])
  // `live` is neither affected nor certified.
  assert.deepEqual(p.uncertifiedNodes, ['live'])
  assert.deepEqual(p.grounding, [])
  assertPartition(partial, p)

  // Unknown current version, unknown consumed version.
  const unknown = {
    scope: S,
    complete: false,
    lifecycle: true,
    nodes: [
      { ...node('hidden'), version: null },
      node('seen'),
      node('a', anyOf('hidden', 'seen')),
      node('b', anyOf(edge('seen', null))),
    ],
  }
  const u = evaluateAlternatives(unknown)
  assert.deepEqual(u.unknownVersionEdges.map((e) => [e.from, e.to, e.reason]), [
    ['hidden', 'a', 'missingCurrentVersion'],
    ['seen', 'b', 'missingConsumedVersion'],
  ])
  assert.deepEqual(u.fresh, [])
  assert.deepEqual(u.possibleImpactNodes, ['a', 'b'])
  assert.deepEqual(u.uncertifiedNodes, ['hidden', 'seen'])
  assertPartition(unknown, u)
})

test('EG-10: diamonds — a surviving branch preserves an any-of join; an all-of join needs every branch', () => {
  const diamond = (join) =>
    graphOf([node('src'), node('left', allOf('src')), node('right', allOf('src')), node('join', join('left', 'right')), node('sink', allOf('join'))])

  const anyJoin = diamond(anyOf)
  const oneBranch = evaluateAlternatives(anyJoin, [del('left')])
  assert.deepEqual(oneBranch.fresh, ['src', 'right', 'join', 'sink'])
  assert.deepEqual(ids(oneBranch.preserved), ['join'])
  assert.deepEqual(groundedPath(oneBranch, 'sink'), ['sink', 'join', 'right', 'src'])
  // The shared source feeds both branches, so nothing survives it.
  const source = evaluateAlternatives(anyJoin, [del('src')])
  assert.deepEqual(source.fresh, [])
  assert.deepEqual(source.provenInvalidNodes, ['src', 'left', 'right', 'join', 'sink'])
  // An update of the shared source is only possible impact, all the way down.
  const moved = evaluateAlternatives(anyJoin, [upd('src')])
  assert.deepEqual(moved.provenInvalidNodes, [])
  assert.deepEqual(moved.possibleImpactNodes, ['src', 'left', 'right', 'join', 'sink'])

  const allJoin = diamond(allOf)
  const broken = evaluateAlternatives(allJoin, [del('left')])
  assert.deepEqual(broken.fresh, ['src', 'right'])
  assert.deepEqual(broken.provenInvalidNodes, ['left', 'join', 'sink'])
  assert.deepEqual(broken.preserved, [])
  for (const [g, res] of [[anyJoin, oneBranch], [anyJoin, source], [anyJoin, moved], [allJoin, broken]]) assertPartition(g, res)
})

test('EG-10: a cycle cannot justify itself', () => {
  // x and y only support each other. Nothing is stale, nothing changed.
  const selfSupport = graphOf([node('x', anyOf('y')), node('y', anyOf('x')), node('user', allOf('x'))])
  const res = evaluateAlternatives(selfSupport)
  assert.deepEqual(res.fresh, [])
  assert.deepEqual(res.grounding, [])
  assert.deepEqual(res.unresolvedCycleNodes, ['x', 'y', 'user'])
  assert.deepEqual(res.possibleImpactNodes, ['x', 'y', 'user'])
  assert.deepEqual(res.provenInvalidNodes, [])
  assert.deepEqual(res.affected.map((a) => [a.id, a.reasons]), [
    ['x', ['unresolvedCycle', 'unsatisfiedGroup']],
    ['y', ['unresolvedCycle', 'unsatisfiedGroup']],
    ['user', ['unresolvedCycle', 'unsatisfiedGroup']],
  ])
  assertPartition(selfSupport, res)

  // A self-loop is the smallest such cycle.
  const loop = evaluateAlternatives(graphOf([node('x', anyOf('x'))]))
  assert.deepEqual(loop.fresh, [])
  assert.deepEqual(loop.unresolvedCycleNodes, ['x'])

  // One grounded way in from outside grounds the whole cycle, and the witness
  // of every node on it leads out to that ground, never around the cycle.
  const grounded = graphOf([node('ground'), node('x', anyOf('y', 'ground')), node('y', anyOf('x')), node('user', allOf('x'))])
  const ok = evaluateAlternatives(grounded)
  assert.deepEqual(ok.fresh, ['ground', 'x', 'y', 'user'])
  assert.deepEqual(ok.unresolvedCycleNodes, [])
  assert.deepEqual(groundedPath(ok, 'y'), ['y', 'x', 'ground'])
  assert.deepEqual(ok.grounding, [
    { id: 'ground', via: null, groupIndex: null, depth: 0 },
    { id: 'x', via: 'ground', groupIndex: 0, depth: 1 },
    { id: 'y', via: 'x', groupIndex: 0, depth: 2 },
    { id: 'user', via: 'x', groupIndex: 0, depth: 2 },
  ])

  // Take the ground away and the cycle is back to supporting only itself. The
  // dead alternative proves nothing about the live one, so this is possible
  // impact, not proven invalid.
  const cut = evaluateAlternatives(grounded, [del('ground')])
  assert.deepEqual(cut.fresh, [])
  assert.deepEqual(cut.provenInvalidNodes, ['ground'])
  assert.deepEqual(cut.possibleImpactNodes, ['x', 'y', 'user'])
  assert.deepEqual(cut.unresolvedCycleNodes, ['x', 'y', 'user'])
  assertPartition(grounded, cut)

  // An all-of cycle is ungrounded in the same way.
  const strict = evaluateAlternatives(graphOf([node('ground'), node('x', allOf('y', 'ground')), node('y', allOf('x'))]))
  assert.deepEqual(strict.fresh, ['ground'])
  assert.deepEqual(strict.unresolvedCycleNodes, ['x', 'y'])
})

test('EG-10: the grounding witness is deterministic and survives restoration only after re-verification', () => {
  const g = graphOf([node('a'), node('b'), node('c', anyOf('a', 'b')), node('d', allOf('c', 'b'))])
  const first = evaluateAlternatives(g)
  assert.deepEqual(first, evaluateAlternatives(g))
  // `a` is declared first, so it grounds `c`, and `c` is what completes `d`.
  assert.deepEqual(groundedPath(first, 'd'), ['d', 'c', 'a'])

  // `a` is deleted and restored at the same version: `c` is carried by `b` alone.
  const back = applyChanges(applyChanges(g, [del('a')]), [{ scope: S, id: 'a', kind: 'restore', to: '1' }])
  const res = evaluateAlternatives(back)
  assert.deepEqual(res.fresh, ['a', 'b', 'c', 'd'])
  assert.deepEqual(res.grounding.find((s) => s.id === 'c'), { id: 'c', via: 'b', groupIndex: 0, depth: 1 })
  assert.deepEqual(res.preserved[0].preservedBy[0].freshInputs, ['b'])
  // If `b` then moves, the un-reverified restored alternative cannot take over.
  const bMoved = evaluateAlternatives(back, [upd('b')])
  assert.deepEqual(bMoved.fresh, ['a'])
  assert.equal(bMoved.affected.find((x) => x.id === 'c').approvalInvalidated, true)
  // After re-verification it can.
  const reverified = evaluateAlternatives(reverifyInputs(back, { id: 'c', inputs: ['a'] }), [upd('b')])
  assert.deepEqual(reverified.fresh, ['a', 'c'])
  assert.deepEqual(reverified.grounding.find((s) => s.id === 'c'), { id: 'c', via: 'a', groupIndex: 0, depth: 1 })
})

test('EG-10: a 20,000-node alternating chain grounds iteratively and reports one witness per node', () => {
  const n = 20000
  const nodes = [node('0')]
  for (let i = 1; i < n; i++) nodes.push(node(String(i), i % 2 ? allOf(String(i - 1)) : anyOf(String(i - 1))))
  const g = graphOf(nodes)
  const res = evaluateAlternatives(g)
  assert.equal(res.fresh.length, n)
  assert.equal(res.grounding.length, n)
  assert.equal(res.grounding[n - 1].depth, n - 1)
  const cut = evaluateAlternatives(g, [del('10000')])
  assert.equal(cut.fresh.length, 10000)
  assert.equal(cut.provenInvalidNodes.length, 10000)
  assert.deepEqual(cut.possibleImpactNodes, [])
})

// ---------------------------------------------------------------------------
// Independent oracle sweep
// ---------------------------------------------------------------------------

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function randomGraph(rng, complete) {
  const n = 3 + Math.floor(rng() * 4)
  const names = Array.from({ length: n }, (_, i) => `n${i}`)
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const plan = names.map(() => {
    if (rng() < 0.15) return { dead: true, generation: rng() < 0.3 ? 1 : 0 }
    const generation = rng() < 0.25 ? 1 + Math.floor(rng() * 2) : 0
    return { dead: false, generation, version: !complete && rng() < 0.12 ? null : pick(['1', '1', '2']) }
  })
  const nodes = names.map((id, index) => {
    const p = plan[index]
    if (p.dead) return { ...tomb(id), ...(p.generation ? { generation: p.generation } : {}) }
    const approved = new Map()
    const groups = []
    for (let g = 0; g < Math.floor(rng() * 3); g++) {
      const mode = rng() < 0.55 ? 'any-of' : 'all-of'
      const inputs = []
      const seen = new Set()
      for (let k = 0; k < (mode === 'any-of' ? 2 : 1) + Math.floor(rng() * 2); k++) {
        const j = index > 0 && rng() < 0.75 ? Math.floor(rng() * index) : Math.floor(rng() * n)
        const target = names[j]
        if (seen.has(target)) continue
        seen.add(target)
        if (!approved.has(target)) {
          const t = plan[j]
          const consumedVersion = rng() < 0.06 ? null : !t.dead && t.version && rng() < 0.85 ? t.version : pick(['1', '2'])
          // Mostly approved against the current incarnation, sometimes an older one.
          const consumedGeneration = rng() < 0.75 ? t.generation : Math.max(0, t.generation - 1)
          approved.set(target, { id: target, consumedVersion, ...(consumedGeneration ? { consumedGeneration } : {}) })
        }
        inputs.push(approved.get(target))
      }
      groups.push({ mode, inputs })
    }
    const out = { scope: S, id, version: p.version, groups }
    if (p.generation) {
      out.generation = p.generation
      if (rng() < 0.7) out.restoration = pick(['restore', 'reappear'])
    }
    return out
  })
  const changes = []
  for (const nd of nodes) {
    const roll = rng()
    if (nd.state === 'deleted') {
      if (roll < 0.3) changes.push({ scope: S, id: nd.id, kind: pick(['restore', 'reappear']), to: pick(['1', '2']) })
    } else if (nd.version !== null) {
      if (roll < 0.1) changes.push({ scope: S, id: nd.id, from: nd.version, to: '9' })
      else if (complete && roll < 0.22) changes.push({ scope: S, id: nd.id, kind: 'delete', from: nd.version })
    }
  }
  return { graph: { scope: S, complete, lifecycle: true, nodes }, changes }
}

// Subset-enumeration reference. `usable(consumer, input, set)` says whether the
// edge is approved against the current incarnation and version AND the input
// is in the candidate set.
function oracle(graph, changes) {
  const order = graph.nodes.map((n) => n.id)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const restoredNow = new Set(changes.filter((c) => c.kind === 'restore' || c.kind === 'reappear').map((c) => c.id))
  const changed = new Set(changes.map((c) => c.id))
  const deleted = new Set([
    ...changes.filter((c) => c.kind === 'delete').map((c) => c.id),
    ...graph.nodes.filter((n) => n.state === 'deleted' && !restoredNow.has(n.id)).map((n) => n.id),
  ])
  const gen = (n) => n.generation ?? 0
  const approvedNow = (inp) => {
    const t = byId.get(inp.id)
    if (t.state === 'deleted') return false
    if ((inp.consumedGeneration ?? 0) !== gen(t)) return false
    return t.version !== null && inp.consumedVersion !== null && inp.consumedVersion === t.version
  }
  const subsets = []
  for (let mask = 0; mask < 1 << order.length; mask++) {
    subsets.push(new Set(order.filter((_, i) => mask & (1 << i))))
  }
  const freshStep = (set) =>
    new Set(
      order.filter((id) => {
        const n = byId.get(id)
        if (n.state === 'deleted' || n.version === null || changed.has(id)) return false
        return n.groups.every((g) => {
          const ok = (inp) => approvedNow(inp) && set.has(inp.id)
          return g.mode === 'all-of' ? g.inputs.every(ok) : g.inputs.some(ok)
        })
      }),
    )
  const invalidStep = (set) =>
    new Set(
      order.filter((id) => {
        if (deleted.has(id)) return true
        const n = byId.get(id)
        if (n.state === 'deleted') return false
        return n.groups.some((g) => (g.mode === 'all-of' ? g.inputs.some((i) => set.has(i.id)) : g.inputs.every((i) => set.has(i.id))))
      }),
    )
  const subsetOf = (a, b) => [...a].every((x) => b.has(x))
  const least = (step) => {
    let acc = new Set(order)
    for (const s of subsets) if (subsetOf(step(s), s)) acc = new Set([...acc].filter((x) => s.has(x)))
    return acc
  }
  const lfp = least(freshStep)
  const fresh = graph.complete ? lfp : new Set()
  const invalid = graph.complete ? least(invalidStep) : new Set()
  // An approval is invalidated when an input came back since it was recorded,
  // or is proposed to come back in this call.
  const invalidated = new Set(
    order.filter((id) => {
      const n = byId.get(id)
      if (n.state === 'deleted') return false
      return n.groups.some((g) =>
        g.inputs.some((inp) => {
          const t = byId.get(inp.id)
          if (restoredNow.has(inp.id)) return true
          return t.state !== 'deleted' && (inp.consumedGeneration ?? 0) !== gen(t)
        }),
      )
    }),
  )
  return { order, byId, fresh, invalid, invalidated, approvedNow, lfp }
}

test('EG-10 oracle: restorations, generations and grounding match the subset-enumeration oracle (500 graphs)', () => {
  const rng = makeRng(0x0e10)
  let restoredCases = 0
  let preservedCases = 0
  let provenCases = 0
  let groundedDepth = 0
  for (let i = 0; i < 500; i++) {
    const complete = i % 5 !== 0
    const { graph, changes } = randomGraph(rng, complete)
    const res = evaluateAlternatives(graph, changes)
    const o = oracle(graph, changes)
    const label = `graph #${i}`
    assert.deepEqual(res.fresh, o.order.filter((id) => o.fresh.has(id)), `${label}: fresh`)
    assert.deepEqual(res.provenInvalidNodes, o.order.filter((id) => o.invalid.has(id)), `${label}: proven`)
    assertPartition(graph, res)

    // A node whose approval is invalidated is never fresh through that input,
    // and the flag appears on exactly the affected entries the oracle expects.
    for (const a of res.affected) {
      assert.equal(a.approvalInvalidated, o.invalidated.has(a.id), `${label}: approvalInvalidated ${a.id}`)
    }
    for (const p of res.preserved) {
      const n = o.byId.get(p.id)
      for (const w of p.preservedBy) {
        for (const f of w.freshInputs) {
          const inp = n.groups[w.groupIndex].inputs.find((x) => x.id === f)
          assert.ok(o.approvedNow(inp) && o.fresh.has(f), `${label}: preserved by an unapproved input`)
        }
      }
    }

    // Grounding: one step per fresh node, each step uses an edge that is
    // approved now, into a fresh node, in the named group; the chain ends at a
    // node with no dependencies and its length is the reported depth.
    assert.deepEqual(res.grounding.map((s) => s.id), res.fresh, `${label}: grounding ids`)
    const step = new Map(res.grounding.map((s) => [s.id, s]))
    for (const s of res.grounding) {
      const n = o.byId.get(s.id)
      if (s.via === null) {
        assert.equal(n.groups.length, 0, `${label}: only a source has no support`)
        assert.equal(s.depth, 0)
        continue
      }
      const inp = n.groups[s.groupIndex].inputs.find((x) => x.id === s.via)
      assert.ok(inp && o.approvedNow(inp) && o.fresh.has(s.via), `${label}: grounding edge`)
      assert.equal(s.depth, step.get(s.via).depth + 1, `${label}: depth`)
      groundedDepth = Math.max(groundedDepth, s.depth)
    }

    if (res.restoredInputEdges.length > 0 || changes.some((c) => c.kind === 'restore' || c.kind === 'reappear')) restoredCases++
    if (res.preserved.length > 0) preservedCases++
    if (res.affected.some((a) => a.provenInvalid && !a.reasons.includes('deletedNode'))) provenCases++
  }
  // The sweep must actually exercise the interesting cases.
  assert.ok(restoredCases > 120, `restoration cases: ${restoredCases}`)
  assert.ok(preservedCases > 35, `preserved cases: ${preservedCases}`)
  assert.ok(provenCases > 70, `proven cases: ${provenCases}`)
  assert.ok(groundedDepth >= 3, `grounding depth: ${groundedDepth}`)
})

test('EG-10 oracle: applying a restoration and evaluating the result agrees with evaluating the proposal (600 graphs)', () => {
  const rng = makeRng(0x1009)
  let compared = 0
  for (let i = 0; i < 600; i++) {
    const { graph, changes } = randomGraph(rng, true)
    const restorations = changes.filter((c) => c.kind === 'restore' || c.kind === 'reappear')
    if (restorations.length === 0) continue
    const proposed = evaluateAlternatives(graph, restorations)
    const applied = evaluateAlternatives(applyChanges(graph, restorations))
    // Whatever was fresh without the restored nodes is fresh afterwards, and no
    // consumer of a restored node becomes fresh through it without re-verification.
    const restoredIds = new Set(restorations.map((c) => c.id))
    assert.deepEqual(
      applied.fresh.filter((id) => !restoredIds.has(id)),
      proposed.fresh,
      `graph #${i}: fresh`,
    )
    assert.deepEqual(applied.provenInvalidNodes, proposed.provenInvalidNodes, `graph #${i}: proven`)
    const flagged = (res) => res.affected.filter((a) => a.approvalInvalidated).map((a) => a.id).sort()
    assert.deepEqual(flagged(applied), flagged(proposed), `graph #${i}: invalidated approvals`)
    compared++
  }
  assert.ok(compared > 60, `compared: ${compared}`)
})
