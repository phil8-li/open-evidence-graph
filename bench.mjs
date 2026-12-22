// Synthetic benchmark script for open-evidence-graph (EG-01..EG-07).
// Run with: node bench.mjs

import os from 'node:os'
import {
  evaluateAlternatives,
  explainImpact,
  impact,
  validateSnapshot,
} from './index.js'

const N = 20000

function measure(label, fn) {
  const heapBefore = process.memoryUsage().heapUsed
  const t0 = performance.now()
  const summary = fn()
  const ms = performance.now() - t0
  const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024)
  console.log(
    `${label}: ${ms.toFixed(2)} ms | heap delta ${heapDeltaMb.toFixed(2)} MB | ${summary}`,
  )
}

console.log(
  `Environment: ${process.platform} ${process.arch} (${os.cpus().length} CPUs), Node ${process.version}, N=${N} chain`,
)

// 1. impact (EG-01..EG-04)
{
  const nodes = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    inputs: i === 0 ? [] : [String(i - 1)],
  }))
  const graph = { scope: 'bench', complete: true, nodes }
  const changes = [{ scope: 'bench', id: '0', from: '1', to: '2' }]
  measure('impact', () => {
    const res = impact(graph, changes)
    return `${res.affected.length} affected`
  })
}

// 2. validateSnapshot (EG-05)
{
  const nodes = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: i === 0 ? '2' : '1',
    inputs: i === 0 ? [] : [{ id: String(i - 1), consumedVersion: '1' }],
  }))
  const graph = { scope: 'bench', complete: true, nodes }
  measure('validateSnapshot', () => {
    const res = validateSnapshot(graph, [])
    return `${res.affected.length} affected, ${res.staleEdges.length} stale`
  })
}

// 3. evaluateAlternatives (EG-06)
{
  const nodes = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    groups:
      i === 0
        ? []
        : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  const graph = { scope: 'bench', complete: true, nodes }
  const changes = [{ scope: 'bench', id: '0', from: '1', to: '2' }]
  measure('evaluateAlternatives', () => {
    const res = evaluateAlternatives(graph, changes)
    return `${res.affected.length} affected, ${res.fresh.length} fresh`
  })
}

// 4. explainImpact (EG-07)
{
  const nodes = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    inputs: i === 0 ? [] : [String(i - 1)],
  }))
  const graph = { scope: 'bench', complete: true, nodes }
  const changes = [{ scope: 'bench', id: '0', from: '1', to: '2' }]
  measure('explainImpact', () => {
    const res = explainImpact(graph, changes, {
      targets: [String(N - 1)],
      maxDepth: N,
      maxPaths: 1,
      maxSteps: N + 5,
    })
    return `${res.paths.length} path (depth ${res.paths[0].depth}), examinedEdges=${res.stats.examinedEdges}`
  })
}
