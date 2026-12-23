// EG-12: Scale and bounds.
// Deep chains (25,000 nodes), wide fan-out (10,000 edges from one hub) and dense
// diamonds (about 10,000 edges, more simple paths than can ever be listed).
// Nothing here may recurse, and every truncation must be explicit and repeatable.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_EXPLAIN_LIMITS,
  appendHistory,
  createHistoryLedger,
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  reconstructAsOf,
  validateSnapshot,
  verifyHistoryLedger,
} from '../index.js'

const S = 's'
const std = (id, inputs = []) => ({ scope: S, id, version: '1', inputs })
const ver = (id, inputs = []) => ({
  scope: S,
  id,
  version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
const alt = (id, groups = []) => ({ scope: S, id, version: '1', groups })
const grp = (mode, inputs) => ({ mode, inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })) })
const graphOf = (nodes) => ({ scope: S, complete: true, nodes })
const del = (id) => ({ scope: S, id, kind: 'delete', from: '1' })
const upd = (id) => ({ scope: S, id, from: '1', to: '2' })

const DEEP = 25000
const WIDE = 10000

function chain(make, n) {
  return graphOf(Array.from({ length: n }, (_, i) => make(`c${i}`, i ? [`c${i - 1}`] : [])))
}

// hub -> WIDE leaves; the last leaf alone leads on to `tail`.
function fanOut(make) {
  const nodes = [make('hub')]
  for (let i = 0; i < WIDE; i++) nodes.push(make(`leaf${i}`, ['hub']))
  nodes.push(make('tail', [`leaf${WIDE - 1}`]))
  return graphOf(nodes)
}

// LAYERS layers of WIDTH nodes, each node depending on every node of the layer
// above: (LAYERS - 1) * WIDTH^2 edges and WIDTH^(LAYERS - 1) paths per source.
const LAYERS = 12
const WIDTH = 30
function denseDiamonds(make) {
  const nodes = [make('top')]
  for (let l = 0; l < LAYERS; l++) {
    const above = l === 0 ? ['top'] : Array.from({ length: WIDTH }, (_, i) => `d${l - 1}_${i}`)
    for (let i = 0; i < WIDTH; i++) nodes.push(make(`d${l}_${i}`, above))
  }
  nodes.push(make('bottom', Array.from({ length: WIDTH }, (_, i) => `d${LAYERS - 1}_${i}`)))
  return graphOf(nodes)
}
const DENSE_EDGES = WIDTH + (LAYERS - 1) * WIDTH * WIDTH + WIDTH

test(`EG-12: a ${DEEP}-node chain never recurses in any API`, () => {
  const s = chain(std, DEEP)
  const last = `c${DEEP - 1}`
  for (const change of [upd('c0'), del('c0')]) {
    assert.equal(impact(s, [change]).affected.length, DEEP)
    assert.equal(validateSnapshot(chain(ver, DEEP), [change]).affected.length, DEEP)
    const a = evaluateAlternatives(chain((id, ins) => alt(id, ins.length ? [grp('all-of', ins)] : []), DEEP), [change])
    assert.equal(a.affected.length, DEEP)
    assert.deepEqual(a.fresh, [])

    // One witness of depth DEEP - 1, found in DEEP steps.
    const e = explainImpact(s, [change], { targets: [last], maxDepth: DEEP, maxSteps: DEEP })
    assert.equal(e.truncated, false)
    assert.equal(e.paths.length, 1)
    assert.equal(e.paths[0].depth, DEEP - 1)
    assert.deepEqual(e.stats, { visitedSteps: DEEP, emittedPaths: 1, cyclesSkipped: 0, examinedEdges: DEEP - 1 })
  }
  // Default limits on the same chain stop at the depth budget and say so.
  const bounded = explainImpact(s, [del('c0')], { targets: [last] })
  assert.equal(bounded.truncated, true)
  assert.deepEqual(bounded.reasons, ['maxDepth'])
  assert.deepEqual(bounded.paths, [])
  assert.equal(bounded.stats.visitedSteps, DEFAULT_EXPLAIN_LIMITS.maxDepth + 1)
})

test(`EG-12: a ${WIDE}-edge fan-out is linear to evaluate and pruned to explain`, () => {
  const s = fanOut(std)
  assert.equal(impact(s, [del('hub')]).affected.length, WIDE + 2)
  const v = validateSnapshot(fanOut(ver), [del('hub')])
  assert.equal(v.affected.length, WIDE + 2)
  assert.ok(v.affected.every((a) => a.provenInvalid))

  // The only witness to `tail` runs through the last of 10,000 leaves. Reverse
  // pruning finds it in 3 steps instead of spending the budget on dead leaves.
  const e = explainImpact(s, [del('hub')], { targets: ['tail'] })
  assert.equal(e.truncated, false)
  assert.deepEqual(e.paths, [
    { root: 'hub', target: 'tail', path: ['hub', `leaf${WIDE - 1}`, 'tail'], depth: 2, cause: 'deletedUpstream' },
  ])
  assert.deepEqual(e.stats, { visitedSteps: 3, emittedPaths: 1, cyclesSkipped: 0, examinedEdges: 2 })

  // Without a target every leaf is a witness: the default path budget cuts it, explicitly.
  const all = explainImpact(s, [del('hub')])
  assert.equal(all.truncated, true)
  assert.deepEqual(all.reasons, ['maxPaths'])
  assert.equal(all.paths.length, DEFAULT_EXPLAIN_LIMITS.maxPaths)
  // Raising the budgets to fit gives the exhaustive answer and says it is exhaustive.
  const full = explainImpact(s, [del('hub')], { maxPaths: WIDE + 2, maxSteps: WIDE + 2 })
  assert.equal(full.truncated, false)
  assert.equal(full.paths.length, WIDE + 2)

  // Alternatives: every leaf has a second way to be grounded, so deleting the hub affects only the hub.
  const nodes = [alt('hub'), alt('mirror')]
  for (let i = 0; i < WIDE; i++) nodes.push(alt(`leaf${i}`, [grp('any-of', ['hub', 'mirror'])]))
  const a = evaluateAlternatives(graphOf(nodes), [del('hub')])
  assert.deepEqual(a.affected.map((x) => x.id), ['hub'])
  assert.equal(a.preserved.length, WIDE)
  assert.equal(a.fresh.length, WIDE + 1)
  // Deleting both grounds proves every leaf invalid.
  const b = evaluateAlternatives(graphOf(nodes), [del('hub'), del('mirror')])
  assert.equal(b.provenInvalidNodes.length, WIDE + 2)
})

test(`EG-12: dense diamonds (${DENSE_EDGES} edges) are enumerated only within explicit budgets`, () => {
  const s = denseDiamonds(std)
  const nodeCount = LAYERS * WIDTH + 2
  assert.equal(impact(s, [del('top')]).affected.length, nodeCount)
  assert.equal(validateSnapshot(denseDiamonds(ver), [del('top')]).affected.length, nodeCount)

  // There are 30^12 simple paths from `top` to `bottom`. Default limits return
  // 256 real witnesses and report the cut.
  const started = performance.now()
  const e = explainImpact(s, [del('top')], { targets: ['bottom'] })
  const elapsed = performance.now() - started
  assert.equal(e.truncated, true)
  assert.deepEqual(e.reasons, ['maxPaths'])
  assert.equal(e.paths.length, DEFAULT_EXPLAIN_LIMITS.maxPaths)
  assert.ok(e.stats.visitedSteps <= DEFAULT_EXPLAIN_LIMITS.maxSteps)
  for (const p of e.paths) {
    assert.equal(p.depth, LAYERS + 1)
    assert.equal(p.path[0], 'top')
    assert.equal(p.path.at(-1), 'bottom')
    assert.equal(new Set(p.path).size, p.path.length)
  }
  assert.equal(new Set(e.paths.map((p) => p.path.join('>'))).size, e.paths.length)
  assert.ok(elapsed < 2000, `bounded enumeration took ${elapsed.toFixed(0)} ms`)

  // Every budget cuts at exactly its limit.
  const steps = explainImpact(s, [del('top')], { targets: ['bottom'], maxSteps: 100 })
  assert.deepEqual([steps.truncated, steps.reasons, steps.stats.visitedSteps], [true, ['maxSteps'], 100])
  // Too shallow to reach `bottom`: both the depth and the step budget are hit, and both are named.
  const depth = explainImpact(s, [del('top')], { targets: ['bottom'], maxDepth: 5 })
  assert.deepEqual([depth.truncated, depth.reasons, depth.paths.length], [true, ['maxDepth', 'maxSteps'], 0])
  assert.equal(depth.stats.visitedSteps, DEFAULT_EXPLAIN_LIMITS.maxSteps)
  const one = explainImpact(s, [del('top')], { targets: ['bottom'], maxPaths: 1 })
  assert.deepEqual([one.truncated, one.reasons, one.paths.length], [true, ['maxPaths'], 1])
  // One witness costs LAYERS + 2 steps; two more steps reach the second witness,
  // which is what proves the list was cut.
  assert.equal(one.stats.visitedSteps, LAYERS + 4)

  // Alternatives over the same shape: any-of everywhere survives the loss of all
  // but one node per layer; all-of everywhere does not survive the loss of one.
  const mk = (mode) => denseDiamonds((id, ins = []) => alt(id, ins.length ? [grp(mode, ins)] : []))
  const losses = []
  for (let l = 0; l < LAYERS; l++) for (let i = 1; i < WIDTH; i++) losses.push(del(`d${l}_${i}`))
  const anyRes = evaluateAlternatives(mk('any-of'), losses)
  assert.equal(anyRes.fresh.length, LAYERS + 2)
  assert.ok(anyRes.fresh.includes('bottom'))
  assert.equal(anyRes.provenInvalidNodes.length, losses.length)
  const allRes = evaluateAlternatives(mk('all-of'), [del('d0_7')])
  assert.equal(allRes.fresh.length, WIDTH)
  assert.equal(allRes.provenInvalidNodes.length, 1 + (LAYERS - 1) * WIDTH + 1)
})

test('EG-12: truncation is deterministic, and stopping early is reported', () => {
  const s = denseDiamonds(std)
  const options = { targets: ['bottom'], maxPaths: 40, maxSteps: 700 }
  const first = explainImpact(s, [upd('top')], options)
  const second = explainImpact(s, [upd('top')], options)
  assert.deepEqual(first, second)
  assert.equal(first.truncated, true)

  // The iterator yields the same witnesses in the same order as the collector.
  const it = iterateCausalPaths(s, [upd('top')], options)
  const seen = []
  for (const p of it) {
    seen.push(p)
    if (seen.length === 10) break
  }
  assert.deepEqual(seen, first.paths.slice(0, 10))
  assert.equal(it.done, true)
  assert.equal(it.truncated, true)
  assert.deepEqual(it.reasons, ['consumerStopped'])

  // More roots than the root budget: the omitted roots are named.
  const many = graphOf(Array.from({ length: 200 }, (_, i) => std(`r${i}`)))
  const roots = explainImpact(many, many.nodes.map((n) => del(n.id)))
  assert.equal(roots.truncated, true)
  assert.deepEqual(roots.reasons, ['maxRoots'])
  assert.equal(roots.roots.length, DEFAULT_EXPLAIN_LIMITS.maxRoots)
  assert.equal(roots.omittedRoots.length, 200 - DEFAULT_EXPLAIN_LIMITS.maxRoots)
  assert.equal(roots.omittedRoots[0], `r${DEFAULT_EXPLAIN_LIMITS.maxRoots}`)
})

// Delete, restore, re-attach and re-verify every `stride`-th node of a chain.
function chainHistory(count, stride) {
  const events = []
  for (let i = 0; i < count; i++) {
    const id = `c${i * stride}`
    events.push({ type: 'change', changes: [del(id)] })
    events.push({ type: 'change', changes: [{ scope: S, id, kind: 'restore', to: '1' }] })
    events.push({ type: 'rewire', id, groups: i === 0 ? [] : [grp('all-of', [`c${i * stride - 1}`])] })
    events.push({ type: 'reverify', id: `c${i * stride + 1}` })
  }
  return events
}
const altChain = (n) => chain((id, ins) => alt(id, ins.length ? [grp('all-of', ins)] : []), n)

test('EG-12: a ledger over a 20,000-node chain reconstructs any revision without recursion', () => {
  const n = 20000
  let ledger = createHistoryLedger(altChain(n), { checkpointInterval: 16 })
  ledger = appendHistory(ledger, chainHistory(40, 400))
  assert.equal(ledger.events.length, 160)

  // After deleting c0 everything downstream is proven invalid.
  assert.equal(reconstructAsOf(ledger, 1).impact.provenInvalid.length, n)
  // After restoring it nothing is proven, and only the direct consumer's approval is flagged.
  const restored = reconstructAsOf(ledger, 2).impact
  assert.deepEqual(restored.provenInvalid, [])
  assert.deepEqual(restored.approvalInvalidated, ['c1'])
  assert.equal(restored.affected.length, n - 1)
  // Each cycle of four events ends clean.
  for (const r of [4, 80, 160]) assert.deepEqual(reconstructAsOf(ledger, r).impact.affected, [])
  // Out-of-order reads agree with in-order reads.
  const forward = [3, 47, 99, 158].map((r) => JSON.stringify(reconstructAsOf(ledger, r).impact))
  const backward = [158, 99, 47, 3].map((r) => JSON.stringify(reconstructAsOf(ledger, r).impact)).reverse()
  assert.deepEqual(forward, backward)

  // Full bit-for-bit verification of every revision, on a 2,000-node chain to keep the suite fast.
  let small = createHistoryLedger(altChain(2000), { checkpointInterval: 8 })
  small = appendHistory(small, chainHistory(10, 40))
  assert.deepEqual(verifyHistoryLedger(small), { ok: true, checked: 81, mismatches: [] })
})
