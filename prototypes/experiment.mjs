// Two-prototype bottleneck experiment (EG-12).
//
// Prototype A (kept, shipped in `src/`): target-pruned iterative depth-first
// explanation (`explainImpact`) and a history ledger that replays events in
// place from bounded checkpoints (`createHistoryLedger`, `reconstructAsOf`).
// Prototype B (rejected, `prototype-b.mjs`): unpruned breadth-first path
// enumeration and one full snapshot copy per revision.
//
// Run:  node --expose-gc prototypes/experiment.mjs
// Prints one JSON document. docs/BENCHMARKS.md records a run and the decision.

import os from 'node:os'
import {
  DEFAULT_EXPLAIN_LIMITS,
  appendHistory,
  createHistoryLedger,
  evaluateAlternatives,
  explainImpact,
  reconstructAsOf,
} from '../index.js'
import { buildFullCloneHistory, childrenOf, explainNaiveBfs } from './prototype-b.mjs'

const S = 's'
const std = (id, inputs = []) => ({ scope: S, id, version: '1', inputs })
const alt = (id, inputs = []) => ({
  scope: S,
  id,
  version: '1',
  groups: inputs.length ? [{ mode: 'all-of', inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })) }] : [],
})
const graphOf = (nodes) => ({ scope: S, complete: true, nodes })
const del = (id) => ({ scope: S, id, kind: 'delete', from: '1' })

const gc = () => {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc()
    globalThis.gc()
  }
}
const heapMb = () => process.memoryUsage().heapUsed / 1024 / 1024

// Time one call and the heap it retains while its result is alive.
function measure(fn) {
  gc()
  const before = heapMb()
  const started = performance.now()
  const result = fn()
  const ms = performance.now() - started
  gc()
  const retainedMb = heapMb() - before
  return { result, ms: Number(ms.toFixed(2)), retainedMb: Number(retainedMb.toFixed(2)) }
}

function chain(make, n) {
  return graphOf(Array.from({ length: n }, (_, i) => make(`c${i}`, i ? [`c${i - 1}`] : [])))
}
function fanOut(n) {
  const nodes = [std('hub')]
  for (let i = 0; i < n; i++) nodes.push(std(`leaf${i}`, ['hub']))
  nodes.push(std('tail', [`leaf${n - 1}`]))
  return graphOf(nodes)
}
function denseDiamonds(layers, width) {
  const nodes = [std('top')]
  for (let l = 0; l < layers; l++) {
    const above = l === 0 ? ['top'] : Array.from({ length: width }, (_, i) => `d${l - 1}_${i}`)
    for (let i = 0; i < width; i++) nodes.push(std(`d${l}_${i}`, above))
  }
  nodes.push(std('bottom', Array.from({ length: width }, (_, i) => `d${layers - 1}_${i}`)))
  return graphOf(nodes)
}

// The same budgets for both prototypes. B also gets a memory guard, because
// without it the two harder cases exhaust the heap instead of returning.
function explanationCase(name, graph, root, target, limits) {
  const options = { targets: [target], ...limits }
  const a = measure(() => explainImpact(graph, [del(root)], options))
  const aAgain = explainImpact(graph, [del(root)], options)
  const children = childrenOf(graph)
  const bLimits = { ...DEFAULT_EXPLAIN_LIMITS, ...limits, maxStoredElements: 20_000_000 }
  const b = measure(() => explainNaiveBfs(children, root, [target], bLimits))
  const bAgain = explainNaiveBfs(children, root, [target], bLimits)
  const key = (r) => JSON.stringify([r.paths.map((p) => p.path), r.truncated, r.reasons])
  return {
    case: name,
    nodes: graph.nodes.length,
    edges: graph.nodes.reduce((sum, n) => sum + n.inputs.length, 0),
    limits: { ...DEFAULT_EXPLAIN_LIMITS, ...limits },
    A: {
      ms: a.ms,
      retainedMb: a.retainedMb,
      witnesses: a.result.paths.length,
      truncated: a.result.truncated,
      reasons: a.result.reasons,
      visitedSteps: a.result.stats.visitedSteps,
      deterministic: key(a.result) === key(aAgain),
    },
    B: {
      ms: b.ms,
      retainedMb: b.retainedMb,
      witnesses: b.result.paths.length,
      truncated: b.result.truncated,
      reasons: b.result.reasons,
      visitedSteps: b.result.stats.visitedSteps,
      peakStoredElements: b.result.stats.peakStoredElements,
      deterministic: key(b.result) === key(bAgain),
    },
  }
}

function historyCase(n, revisions, reads) {
  const baseline = chain(alt, n)
  const events = []
  for (let i = 0; events.length < revisions; i++) {
    const id = `c${(i * 97) % n}`
    events.push({ type: 'change', changes: [del(id)] })
    events.push({ type: 'change', changes: [{ scope: S, id, kind: 'restore', to: '1' }] })
  }
  events.length = revisions
  const readOrder = Array.from({ length: reads }, (_, i) => (i * 37 + 5) % (revisions + 1))

  const a = measure(() => appendHistory(createHistoryLedger(baseline, { checkpointInterval: 16 }), events))
  const aReads = measure(() => readOrder.map((r) => reconstructAsOf(a.result, r).impact.affected.length))
  const b = measure(() => buildFullCloneHistory(baseline, events))
  const bReads = measure(() =>
    readOrder.map((r) => evaluateAlternatives({ ...b.result.reconstruct(r), lifecycle: true }).affected.length),
  )
  // Both designs must agree exactly on every revision that was read.
  let identical = true
  for (const r of readOrder) {
    if (JSON.stringify(reconstructAsOf(a.result, r).snapshot) !== JSON.stringify(b.result.reconstruct(r))) {
      identical = false
    }
  }
  return {
    case: 'history: chain',
    nodes: n,
    revisions,
    reads,
    A: {
      buildMs: a.ms,
      retainedMb: a.retainedMb,
      readMsTotal: aReads.ms,
      readMsEach: Number((aReads.ms / reads).toFixed(2)),
      cacheRetainedMb: aReads.retainedMb,
    },
    B: {
      buildMs: b.ms,
      retainedMb: b.retainedMb,
      readMsTotal: bReads.ms,
      readMsEach: Number((bReads.ms / reads).toFixed(2)),
    },
    snapshotsIdentical: identical,
    sameImpact: JSON.stringify(aReads.result) === JSON.stringify(bReads.result),
  }
}

const deep = 20000
const report = {
  environment: {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    cpus: os.cpus().length,
    gcExposed: typeof globalThis.gc === 'function',
  },
  explanation: [
    explanationCase('deep chain', chain(std, deep), 'c0', `c${deep - 1}`, { maxDepth: deep, maxSteps: deep + 5 }),
    explanationCase('wide fan-out', fanOut(10000), 'hub', 'tail', {}),
    explanationCase('dense diamonds', denseDiamonds(12, 30), 'top', 'bottom', {}),
  ],
  history: [historyCase(20000, 64, 16), historyCase(2000, 512, 64)],
}
console.log(JSON.stringify(report, null, 2))
