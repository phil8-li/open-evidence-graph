// EG-08: Independent small-graph reference oracle.
//
// The oracle shares no code or algorithm with `src/`. The implementation uses
// worklists and breadth-first search; the oracle uses:
//   - subset enumeration for fixed points (Knaster-Tarski: the least fixed point
//     is the intersection of every closed subset, the greatest is the union of
//     every consistent one),
//   - a boolean transitive-closure matrix for reachability and distance,
//   - plain recursion for simple paths.
// Graphs stay small (at most 6 declared nodes) so every subset can be enumerated.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyDeletion,
  evaluateAlternatives,
  explainImpact,
  impact,
  validateSnapshot,
} from '../index.js'

const S = 'o'

// `EG_ORACLE_SCALE=50 npm test` runs a 50x deeper sweep with the same seeds.
const SCALE = Math.max(1, Number(process.env.EG_ORACLE_SCALE) || 1)

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

// --- Random snapshot in the alternatives shape, plus derived shapes ---------

function randomCase(rng, { complete, allowDangling, allowTombstones, allowDeletes }) {
  const n = 2 + Math.floor(rng() * 5)
  const names = Array.from({ length: n }, (_, i) => `n${i}`)
  const pick = (list) => list[Math.floor(rng() * list.length)]
  // Decide every node's state first so edges can be biased towards freshness.
  // Unbiased random graphs are almost never grounded, which would leave the
  // preserved-alternative and surviving-path cases untested.
  const plan = new Map()
  for (const id of names) {
    if (allowTombstones && rng() < 0.18) plan.set(id, { tombstone: true, version: null })
    else plan.set(id, { tombstone: false, version: !complete && rng() < 0.15 ? null : pick(['v1', 'v1', 'v2']) })
  }
  const nodes = []
  names.forEach((id, index) => {
    if (plan.get(id).tombstone) {
      const t = { scope: S, id, state: 'deleted' }
      if (rng() < 0.7) t.deletedFromVersion = pick(['v1', 'v2'])
      if (rng() < 0.3) t.tombstoneAt = 't'
      nodes.push(t)
      return
    }
    const consumedByInput = new Map()
    const groups = []
    const groupCount = Math.floor(rng() * 3)
    for (let g = 0; g < groupCount; g++) {
      const inputs = []
      const seen = new Set()
      const mode = rng() < 0.6 ? 'any-of' : 'all-of'
      const size = (mode === 'any-of' ? 2 : 1) + Math.floor(rng() * 2)
      for (let k = 0; k < size; k++) {
        let target
        if (allowDangling && rng() < 0.12) target = pick(['ghostA', 'ghostB'])
        else if (index > 0 && rng() < 0.7) target = names[Math.floor(rng() * index)]
        else target = pick(names)
        if (seen.has(target)) continue
        seen.add(target)
        if (!consumedByInput.has(target)) {
          const current = plan.get(target)?.version ?? null
          let consumed
          if (rng() < 0.08) consumed = null
          else if (current !== null && rng() < 0.8) consumed = current
          else consumed = pick(['v1', 'v2'])
          consumedByInput.set(target, consumed)
        }
        inputs.push({ id: target, consumedVersion: consumedByInput.get(target) })
      }
      groups.push({ mode, inputs })
    }
    nodes.push({ scope: S, id, version: plan.get(id).version, groups })
  })
  const changes = []
  for (const node of nodes) {
    if (node.state === 'deleted' || node.version === null) continue
    const roll = rng()
    if (roll < 0.12) {
      changes.push({ scope: S, id: node.id, from: node.version, to: rng() < 0.2 ? node.version : 'v9' })
    } else if (allowDeletes && complete && roll < 0.3) {
      changes.push({ scope: S, id: node.id, kind: 'delete', from: node.version })
    }
  }
  const graph = { scope: S, complete, nodes }
  if (allowDangling) graph.danglingReferences = 'report'
  return { graph, changes }
}

function uniqueInputs(node) {
  const out = []
  const seen = new Set()
  for (const g of node.groups ?? []) {
    for (const inp of g.inputs) {
      if (seen.has(inp.id)) continue
      seen.add(inp.id)
      out.push(inp)
    }
  }
  return out
}

function toVersioned(graph) {
  return {
    ...graph,
    nodes: graph.nodes.map((n) =>
      n.state === 'deleted' ? n : { scope: n.scope, id: n.id, version: n.version, inputs: uniqueInputs(n) },
    ),
  }
}

// The standard shape needs a version on every live node.
function toStandard(graph) {
  return {
    ...graph,
    nodes: graph.nodes.map((n) =>
      n.state === 'deleted'
        ? n
        : { scope: n.scope, id: n.id, version: n.version ?? 'v1', inputs: uniqueInputs(n).map((i) => i.id) },
    ),
  }
}

// --- Oracle -----------------------------------------------------------------

function describe(graph, changes) {
  const order = graph.nodes.map((n) => n.id)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const tombstones = new Set(graph.nodes.filter((n) => n.state === 'deleted').map((n) => n.id))
  const proposedDeletes = changes.filter((c) => c.kind === 'delete').map((c) => c.id)
  const updates = changes.filter((c) => c.kind !== 'delete' && c.to !== c.from).map((c) => c.id)
  const deleted = new Set([...tombstones, ...proposedDeletes])
  // Who declares an edge to whom, straight from the input.
  const consumersOf = (id) =>
    graph.nodes.filter((n) => n.state !== 'deleted' && uniqueInputs(n).some((inp) => inp.id === id)).map((n) => n.id)
  // A recorded tombstone only roots a witness while something still references it.
  const listedDeletionRoots = [
    ...proposedDeletes,
    ...graph.nodes.filter((n) => n.state === 'deleted' && consumersOf(n.id).length > 0).map((n) => n.id),
  ]
  const edgeStatus = (consumer, inp) => {
    if (!byId.has(inp.id)) return 'dangling'
    if (tombstones.has(inp.id)) return 'deletedInput'
    const current = byId.get(inp.id).version ?? null
    const consumed = inp.consumedVersion ?? null
    if (current === null || consumed === null) return 'unknownVersion'
    return current === consumed ? 'fresh' : 'stale'
  }
  return { order, byId, tombstones, proposedDeletes, updates, deleted, consumersOf, listedDeletionRoots, edgeStatus }
}

function subsetsOf(order) {
  const out = []
  for (let mask = 0; mask < 1 << order.length; mask++) {
    const set = new Set()
    for (let i = 0; i < order.length; i++) if (mask & (1 << i)) set.add(order[i])
    out.push(set)
  }
  return out
}

// One application of the freshness rule to a candidate set.
function freshStep(d, set) {
  const out = new Set()
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted' || (node.version ?? null) === null) continue
    if (d.deleted.has(id) || d.updates.includes(id)) continue
    const usable = (inp) => d.edgeStatus(id, inp) === 'fresh' && set.has(inp.id)
    const ok = node.groups.every((g) =>
      g.mode === 'all-of' ? g.inputs.every(usable) : g.inputs.some(usable),
    )
    if (ok) out.add(id)
  }
  return out
}

// One application of the "cannot be grounded" rule to a candidate set.
function invalidStep(d, set) {
  const out = new Set()
  for (const id of d.order) {
    if (d.deleted.has(id)) {
      out.add(id)
      continue
    }
    const node = d.byId.get(id)
    const absent = (inp) => d.edgeStatus(id, inp) === 'dangling' || set.has(inp.id)
    const broken = node.groups.some((g) =>
      g.mode === 'all-of' ? g.inputs.some(absent) : g.inputs.every(absent),
    )
    if (broken) out.add(id)
  }
  return out
}

const isSubset = (a, b) => [...a].every((x) => b.has(x))

function leastFixedPoint(d, step) {
  let result = new Set(d.order)
  for (const candidate of subsetsOf(d.order)) {
    if (!isSubset(step(d, candidate), candidate)) continue
    result = new Set([...result].filter((x) => candidate.has(x)))
  }
  return result
}

function greatestFixedPoint(d, step) {
  const result = new Set()
  for (const candidate of subsetsOf(d.order)) {
    if (!isSubset(candidate, step(d, candidate))) continue
    for (const x of candidate) result.add(x)
  }
  return result
}

// dist[a][b]: fewest declared edges from a down to b (Floyd-Warshall), Infinity if none.
function distances(d) {
  const dist = new Map(d.order.map((a) => [a, new Map(d.order.map((b) => [b, a === b ? 0 : Infinity]))]))
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted') continue
    for (const inp of uniqueInputs(node)) {
      if (d.byId.has(inp.id) && inp.id !== id) dist.get(inp.id).set(id, 1)
    }
  }
  for (const k of d.order)
    for (const a of d.order)
      for (const b of d.order) {
        const through = dist.get(a).get(k) + dist.get(k).get(b)
        if (through < dist.get(a).get(b)) dist.get(a).set(b, through)
      }
  return dist
}

function downstreamOf(d, dist, seeds) {
  const out = new Set()
  for (const b of d.order) {
    if ([...seeds].some((a) => dist.get(a).get(b) < Infinity)) out.add(b)
  }
  return out
}

const inOrder = (d, set) => d.order.filter((id) => set.has(id))

function oracleAlternatives(graph, changes) {
  const d = describe(graph, changes)
  const lfp = leastFixedPoint(d, freshStep)
  const gfp = greatestFixedPoint(d, freshStep)
  const unresolved = new Set([...gfp].filter((x) => !lfp.has(x)))
  const fresh = graph.complete ? lfp : new Set()
  const dist = distances(d)
  let affected
  if (graph.complete) {
    affected = new Set(d.order.filter((id) => !fresh.has(id) && !d.tombstones.has(id)))
  } else {
    const seeds = new Set([...d.updates, ...unresolved])
    for (const id of d.order) {
      const node = d.byId.get(id)
      if (node.state === 'deleted') continue
      if (uniqueInputs(node).some((inp) => d.edgeStatus(id, inp) !== 'fresh')) seeds.add(id)
    }
    affected = downstreamOf(d, dist, seeds)
  }
  // A tombstone is listed only while it causally explains an affected consumer
  // (belongs to an unsatisfied group of that consumer).
  const isGroupFresh = (id, g) => {
    const usable = (inp) => d.edgeStatus(id, inp) === 'fresh' && fresh.has(inp.id)
    return g.mode === 'all-of' ? g.inputs.every(usable) : g.inputs.some(usable)
  }
  for (const id of d.tombstones) {
    if (
      d.consumersOf(id).some((c) => {
        if (!affected.has(c)) return false
        const node = d.byId.get(c)
        return node.groups.some((g) => !isGroupFresh(c, g) && g.inputs.some((inp) => inp.id === id))
      })
    ) {
      affected.add(id)
    }
  }
  const invalid = graph.complete ? leastFixedPoint(d, invalidStep) : new Set()
  const preserved = d.order.filter((id) => {
    if (!fresh.has(id)) return false
    return uniqueInputs(d.byId.get(id)).some(
      (inp) => d.edgeStatus(id, inp) !== 'fresh' || affected.has(inp.id),
    )
  })
  const edges = { stale: [], unknownVersion: [], deletedInput: [], dangling: [] }
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted') continue
    for (const inp of uniqueInputs(node)) {
      const status = d.edgeStatus(id, inp)
      if (status !== 'fresh') edges[status].push(`${inp.id}>${id}`)
    }
  }
  return {
    d,
    dist,
    fresh: inOrder(d, fresh),
    affected: inOrder(d, affected),
    invalid: inOrder(d, invalid),
    unresolved: inOrder(d, unresolved),
    preserved,
    edges,
  }
}

function oracleReachability(graph, changes, { versioned }) {
  const d = describe(graph, changes)
  const dist = distances(d)
  const seeds = new Set([...d.updates, ...d.listedDeletionRoots])
  const danglingConsumers = new Set()
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted') continue
    for (const inp of uniqueInputs(node)) {
      const status = d.edgeStatus(id, inp)
      if (status === 'dangling') danglingConsumers.add(id)
      if (status === 'dangling' || (versioned && status !== 'fresh')) seeds.add(id)
    }
  }
  const affected = downstreamOf(d, dist, seeds)
  const deletionReached = downstreamOf(d, dist, new Set(d.listedDeletionRoots))
  const invalid = graph.complete
    ? new Set([...deletionReached, ...downstreamOf(d, dist, danglingConsumers)])
    : new Set()
  const cause = (id) => {
    if (d.deleted.has(id)) return 'deletedNode'
    const node = d.byId.get(id)
    if (uniqueInputs(node).some((inp) => d.deleted.has(inp.id))) return 'deletedInput'
    if (deletionReached.has(id)) return 'deletedUpstream'
    if (d.updates.includes(id)) return 'proposedChange'
    if (danglingConsumers.has(id)) return 'danglingReference'
    return 'transitive'
  }
  const deletionDistance = (id) => Math.min(Infinity, ...[...d.deleted].map((a) => dist.get(a).get(id)))
  return { d, dist, affected, deletionReached, invalid, cause, deletionDistance, danglingConsumers }
}

// Every simple path from each root. A node being deleted may only start a path.
function oraclePaths(graph, changes) {
  const d = describe(graph, changes)
  const children = new Map(d.order.map((id) => [id, []]))
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted') continue
    for (const inp of uniqueInputs(node)) if (d.byId.has(inp.id)) children.get(inp.id).push(id)
  }
  const roots = [...d.listedDeletionRoots, ...d.updates]
  for (const id of d.order) {
    const node = d.byId.get(id)
    if (node.state === 'deleted' || roots.includes(id)) continue
    if (uniqueInputs(node).some((inp) => !d.byId.has(inp.id))) roots.push(id)
  }
  const blocked = new Set(d.proposedDeletes)
  const paths = []
  const walk = (path) => {
    paths.push(path.join('>'))
    for (const next of children.get(path[path.length - 1])) {
      if (path.includes(next) || blocked.has(next)) continue
      walk([...path, next])
    }
  }
  for (const root of roots) walk([root])
  return { roots, paths }
}

// --- Shared assertions ------------------------------------------------------

function followVia(entries, id) {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const chain = [id]
  const seen = new Set([id])
  let cur = byId.get(id)
  while (cur.via !== null) {
    assert.ok(byId.has(cur.via), 'via must stay inside the result')
    assert.ok(!seen.has(cur.via), 'via must not loop')
    seen.add(cur.via)
    chain.push(cur.via)
    cur = byId.get(cur.via)
  }
  return chain
}

function checkAlternatives(graph, changes, label) {
  const expected = oracleAlternatives(graph, changes)
  const res = evaluateAlternatives(graph, changes)
  const ids = (list) => list.map((x) => x.id)
  assert.deepEqual(res.fresh, expected.fresh, `${label}: fresh`)
  assert.deepEqual([...ids(res.affected)].sort(), [...expected.affected].sort(), `${label}: affected`)
  assert.deepEqual(res.provenInvalidNodes ?? [], expected.invalid, `${label}: provenInvalid`)
  assert.deepEqual(res.unresolvedCycleNodes, expected.unresolved, `${label}: unresolved`)
  assert.deepEqual(ids(res.preserved), expected.preserved, `${label}: preserved`)
  assert.deepEqual(res.staleEdges.map((e) => `${e.from}>${e.to}`), expected.edges.stale, `${label}: stale`)
  assert.deepEqual(
    res.unknownVersionEdges.map((e) => `${e.from}>${e.to}`),
    expected.edges.unknownVersion,
    `${label}: unknown`,
  )
  assert.deepEqual(
    (res.deletedInputEdges ?? []).map((e) => `${e.from}>${e.to}`),
    expected.edges.deletedInput,
    `${label}: deleted edges`,
  )
  assert.deepEqual(
    (res.danglingReferences ?? []).map((e) => `${e.from}>${e.to}`),
    expected.edges.dangling,
    `${label}: dangling`,
  )
  const { d } = expected
  // A deleted node is never fresh and never preserves anything.
  for (const id of d.deleted) assert.equal(res.fresh.includes(id), false, `${label}: deleted fresh`)
  for (const p of res.preserved) {
    for (const w of p.preservedBy) {
      for (const f of w.freshInputs) assert.equal(d.deleted.has(f), false, `${label}: deleted witness`)
    }
  }
  // An incomplete manifest certifies and proves nothing.
  if (!graph.complete) {
    assert.deepEqual(res.fresh, [], `${label}: incomplete fresh`)
    assert.deepEqual(res.preserved, [], `${label}: incomplete preserved`)
    assert.ok(res.affected.every((a) => a.provenInvalid === false), `${label}: incomplete proven`)
    assert.ok((res.tombstones ?? []).every((t) => t.confirmed === false), `${label}: confirmed`)
  }
  for (const a of res.affected) {
    assert.equal(a.provenInvalid, expected.invalid.includes(a.id), `${label}: entry proven`)
    assert.equal(a.assessment, a.provenInvalid ? 'provenInvalid' : 'possibleImpact')
    assert.equal(a.reasons.includes('deletedNode'), d.deleted.has(a.id), `${label}: deletedNode`)
    const node = d.byId.get(a.id)
    // Only inputs in unsatisfied groups (or all inputs on an incomplete
    // manifest when no group is unsatisfied) explain why the node is affected.
    const causalInputs =
      node.state === 'deleted'
        ? []
        : a.unsatisfiedGroups.length > 0
          ? a.unsatisfiedGroups.flatMap((gi) => node.groups[gi].inputs)
          : !graph.complete && !d.updates.includes(a.id) && !d.deleted.has(a.id) && node.version !== null
            ? uniqueInputs(node)
            : []
    assert.equal(
      a.reasons.includes('deletedInput'),
      causalInputs.some((inp) => d.deleted.has(inp.id)),
      `${label}: deletedInput`,
    )
    assert.equal(
      a.reasons.includes('danglingReference'),
      causalInputs.some((inp) => !d.byId.has(inp.id)),
      `${label}: danglingReference`,
    )
    const chain = followVia(res.affected, a.id)
    if (a.reasons.includes('deletedInput') || a.reasons.includes('deletedUpstream')) {
      assert.ok(d.deleted.has(chain[chain.length - 1]), `${label}: deletion witness root`)
    }
  }
  return res
}

function checkVersioned(graph, changes, label) {
  const vg = toVersioned(graph)
  const expected = oracleReachability(graph, changes, { versioned: true })
  const res = validateSnapshot(vg, changes)
  const ids = res.affected.map((a) => a.id)
  assert.deepEqual([...ids].sort(), [...expected.affected].sort(), `${label}: versioned affected`)
  for (const a of res.affected) {
    assert.equal(a.provenInvalid, expected.invalid.has(a.id), `${label}: versioned proven`)
    assert.equal(a.causes.includes('deletedNode'), expected.d.deleted.has(a.id))
    const chain = followVia(res.affected, a.id)
    if (expected.deletionReached.has(a.id)) {
      // Deletion evidence wins: the witness is a shortest path from a deleted node.
      assert.ok(expected.d.deleted.has(chain[chain.length - 1]), `${label}: versioned root`)
      assert.equal(chain.length - 1, expected.deletionDistance(a.id), `${label}: versioned shortest`)
    } else {
      assert.equal(expected.d.deleted.has(chain[chain.length - 1]), false)
    }
  }
  // Edge lists are disjoint and only describe the recorded snapshot.
  const keys = new Set()
  for (const list of [res.staleEdges, res.unknownVersionEdges, res.deletedInputEdges ?? [], res.danglingReferences ?? []]) {
    for (const e of list) {
      const key = `${e.from}>${e.to}`
      assert.equal(keys.has(key), false, `${label}: edge classified twice`)
      keys.add(key)
    }
  }
  return res
}

function checkStandard(graph, changes, label) {
  const sg = toStandard(graph)
  const sChanges = changes.map((c) => {
    const node = sg.nodes.find((n) => n.id === c.id)
    return { ...c, from: node.version }
  })
  const expected = oracleReachability(graph, changes, { versioned: false })
  const res = impact(sg, sChanges)
  const lifecycle = 'deletions' in res
  assert.deepEqual(res.affected.map((a) => a.id).sort(), [...expected.affected].sort(), `${label}: impact`)
  if (lifecycle) {
    for (const a of res.affected) {
      assert.equal(a.cause, expected.cause(a.id), `${label}: impact cause`)
      const chain = followVia(res.affected, a.id)
      if (expected.deletionReached.has(a.id)) {
        assert.ok(expected.d.deleted.has(chain[chain.length - 1]), `${label}: impact root`)
        assert.equal(chain.length - 1, expected.deletionDistance(a.id), `${label}: impact shortest`)
      }
    }
  }
  const paths = oraclePaths(graph, changes)
  const explained = explainImpact(sg, sChanges, {
    maxRoots: 1000,
    maxDepth: 1000,
    maxPaths: 100000,
    maxSteps: 1000000,
  })
  assert.equal(explained.truncated, false, `${label}: explain truncated`)
  assert.deepEqual(explained.roots, paths.roots, `${label}: explain roots`)
  assert.deepEqual(
    explained.paths.map((p) => p.path.join('>')).sort(),
    [...paths.paths].sort(),
    `${label}: explain paths`,
  )
  for (const p of explained.paths) {
    for (const mid of p.path.slice(1)) {
      assert.equal(expected.d.deleted.has(mid), false, `${label}: deleted node inside a path`)
    }
  }
  return { sg, sChanges, res }
}

// Removing the node must not lose anything the pre-delete evaluation found.
function checkPrePost(graph, changes, label) {
  const deletes = changes.filter((c) => c.kind === 'delete')
  if (deletes.length === 0 || !graph.complete) return false
  const rest = changes.filter((c) => c.kind !== 'delete')
  const post = applyDeletion(graph, deletes)
  const pre = evaluateAlternatives(graph, changes)
  const after = evaluateAlternatives(post, rest)
  // Deleted nodes themselves are compared through `provenInvalidNodes`: a proposed
  // deletion is always listed as a change root, a recorded tombstone only while
  // it still explains an affected consumer.
  const sorted = (list) =>
    list
      .filter((x) => !(x.reasons ?? x.causes).includes('deletedNode'))
      .map((x) => x.id)
      .sort()
  assert.deepEqual(after.fresh, pre.fresh, `${label}: pre/post fresh`)
  assert.deepEqual(sorted(after.affected), sorted(pre.affected), `${label}: pre/post affected`)
  assert.deepEqual(after.provenInvalidNodes, pre.provenInvalidNodes, `${label}: pre/post proven`)

  const vPre = validateSnapshot(toVersioned(graph), changes)
  const vPost = validateSnapshot(applyDeletion(toVersioned(graph), deletes), rest)
  assert.deepEqual(sorted(vPost.affected), sorted(vPre.affected), `${label}: pre/post versioned`)
  return true
}

// --- Seeded sweeps ----------------------------------------------------------

test('EG-08 oracle: deletions and tombstones on complete manifests match the subset-enumeration oracle (400 graphs)', () => {
  const rng = makeRng(0x0e08)
  let withDeletion = 0
  let preserved = 0
  let proven = 0
  let prePost = 0
  for (let i = 0; i < 400 * SCALE; i++) {
    const { graph, changes } = randomCase(rng, {
      complete: true,
      allowDangling: false,
      allowTombstones: true,
      allowDeletes: true,
    })
    const res = checkAlternatives(graph, changes, `complete #${i}`)
    checkVersioned(graph, changes, `complete #${i}`)
    checkStandard(graph, changes, `complete #${i}`)
    if (checkPrePost(graph, changes, `complete #${i}`)) prePost++
    if ((res.provenInvalidNodes ?? []).length > 0) withDeletion++
    if (res.preserved.length > 0) preserved++
    if (res.affected.some((a) => a.provenInvalid && !a.reasons.includes('deletedNode'))) proven++
  }
  // The sweep must actually exercise the interesting cases.
  assert.ok(withDeletion > 200 * SCALE, `deletion cases: ${withDeletion}`)
  assert.ok(preserved > 25 * SCALE, `preserved cases: ${preserved}`)
  assert.ok(proven > 100 * SCALE, `downstream proven cases: ${proven}`)
  assert.ok(prePost > 100 * SCALE, `pre/post cases: ${prePost}`)
})

test('EG-08 oracle: dangling references in report mode match the oracle on complete and incomplete manifests (300 graphs)', () => {
  const rng = makeRng(0xda91)
  let dangling = 0
  let provenByMissing = 0
  for (let i = 0; i < 300 * SCALE; i++) {
    const complete = i % 2 === 0
    const { graph, changes } = randomCase(rng, {
      complete,
      allowDangling: true,
      allowTombstones: i % 3 !== 0,
      allowDeletes: true,
    })
    const res = checkAlternatives(graph, changes, `dangling #${i}`)
    const v = checkVersioned(graph, changes, `dangling #${i}`)
    checkStandard(graph, changes, `dangling #${i}`)
    if (res.danglingReferences.length > 0) dangling++
    for (const ref of res.danglingReferences) {
      assert.equal(ref.resolution, complete ? 'missingNode' : 'unobserved')
    }
    if (complete && v.affected.some((a) => a.provenInvalid && a.causes.includes('danglingReference'))) {
      provenByMissing++
    }
  }
  assert.ok(dangling > 100 * SCALE, `dangling cases: ${dangling}`)
  assert.ok(provenByMissing > 40 * SCALE, `missing-prerequisite cases: ${provenByMissing}`)
})

test('EG-08 oracle: incomplete coverage never certifies or proves, with or without tombstones (300 graphs)', () => {
  const rng = makeRng(0x1c0f)
  let tombstoned = 0
  for (let i = 0; i < 300 * SCALE; i++) {
    const { graph, changes } = randomCase(rng, {
      complete: false,
      allowDangling: false,
      allowTombstones: i % 2 === 0,
      allowDeletes: false,
    })
    const res = checkAlternatives(graph, changes, `incomplete #${i}`)
    const v = checkVersioned(graph, changes, `incomplete #${i}`)
    assert.ok(v.affected.every((a) => a.provenInvalid === false && a.assessment === 'possibleImpact'))
    if ((res.tombstones ?? []).length > 0) tombstoned++
  }
  assert.ok(tombstoned > 50 * SCALE, `tombstone cases: ${tombstoned}`)
})

test('EG-08 oracle: 0.1-shaped graphs still match the oracle and gain no lifecycle fields (200 graphs)', () => {
  const rng = makeRng(0x0001)
  for (let i = 0; i < 200 * SCALE; i++) {
    const { graph, changes } = randomCase(rng, {
      complete: i % 2 === 0,
      allowDangling: false,
      allowTombstones: false,
      allowDeletes: false,
    })
    const res = checkAlternatives(graph, changes, `legacy #${i}`)
    assert.equal('tombstones' in res, false)
    assert.equal('provenInvalidNodes' in res, false)
    assert.ok(res.affected.every((a) => a.assessment === 'possibleImpact' && a.provenInvalid === false))
    const v = checkVersioned(graph, changes, `legacy #${i}`)
    assert.equal('deletedInputEdges' in v, false)
    const { res: std } = checkStandard(graph, changes, `legacy #${i}`)
    assert.deepEqual(Object.keys(std), ['complete', 'affected'])
  }
})
