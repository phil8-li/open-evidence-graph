// Synthetic benchmark script for open-evidence-graph (EG-01..EG-15).
// Run with: node bench.mjs
// Sections 1-4 are the 0.1 benchmarks, unchanged. Sections 5-10 cover deletion,
// wide fan-out, dense diamonds and the history ledger. Section 11 covers
// evidence on single nodes and the lineage of restored nodes. Section 12 covers
// the optional append-only ledger file adapter (EG-15).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendHistory,
  applyChanges,
  createHistoryLedger,
  createIncrementalGraph,
  evaluateAlternatives,
  explainImpact,
  impact,
  reconstructAsOf,
  validateSnapshot,
  verifyHistoryLedger,
} from './index.js'
import { createLedgerFile, openLedgerFile } from './ledger-file.js'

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

// 5. Deletion of the chain head, pre-delete semantics (EG-08)
{
  const std = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    inputs: i === 0 ? [] : [String(i - 1)],
  }))
  const alt = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    groups: i === 0 ? [] : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  const deletion = [{ scope: 'bench', id: '0', kind: 'delete', from: '1' }]
  measure('impact (delete head)', () => {
    const res = impact({ scope: 'bench', complete: true, nodes: std }, deletion)
    return `${res.affected.length} affected, last cause ${res.affected[N - 1].cause}`
  })
  measure('evaluateAlternatives (delete head)', () => {
    const res = evaluateAlternatives({ scope: 'bench', complete: true, nodes: alt }, deletion)
    return `${res.provenInvalidNodes.length} proven invalid, ${res.fresh.length} fresh`
  })
}

// 6. Grounding of a fresh chain (EG-10)
{
  const alt = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    groups: i === 0 ? [] : [{ mode: 'any-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  measure('evaluateAlternatives (grounding)', () => {
    const res = evaluateAlternatives({ scope: 'bench', complete: true, lifecycle: true, nodes: alt })
    return `${res.fresh.length} fresh, deepest grounding ${res.grounding[N - 1].depth}`
  })
}

// 7. Wide fan-out: one hub, 10,000 consumers, the witness is behind the last one (EG-12)
{
  const W = 10000
  const nodes = [{ scope: 'bench', id: 'hub', version: '1', inputs: [] }]
  for (let i = 0; i < W; i++) nodes.push({ scope: 'bench', id: `leaf${i}`, version: '1', inputs: ['hub'] })
  nodes.push({ scope: 'bench', id: 'tail', version: '1', inputs: [`leaf${W - 1}`] })
  const graph = { scope: 'bench', complete: true, nodes }
  const deletion = [{ scope: 'bench', id: 'hub', kind: 'delete', from: '1' }]
  measure(`explainImpact (fan-out ${W}, default limits)`, () => {
    const res = explainImpact(graph, deletion, { targets: ['tail'] })
    return `${res.paths.length} path, visitedSteps=${res.stats.visitedSteps}, truncated=${res.truncated}`
  })
}

// 8. Dense diamonds: 12 layers of 30, 9,960 edges, 30^12 paths (EG-12)
{
  const LAYERS = 12
  const WIDTH = 30
  const nodes = [{ scope: 'bench', id: 'top', version: '1', inputs: [] }]
  for (let l = 0; l < LAYERS; l++) {
    const above = l === 0 ? ['top'] : Array.from({ length: WIDTH }, (_, i) => `d${l - 1}_${i}`)
    for (let i = 0; i < WIDTH; i++) nodes.push({ scope: 'bench', id: `d${l}_${i}`, version: '1', inputs: above })
  }
  nodes.push({
    scope: 'bench',
    id: 'bottom',
    version: '1',
    inputs: Array.from({ length: WIDTH }, (_, i) => `d${LAYERS - 1}_${i}`),
  })
  const graph = { scope: 'bench', complete: true, nodes }
  const deletion = [{ scope: 'bench', id: 'top', kind: 'delete', from: '1' }]
  measure('explainImpact (dense diamonds, default limits)', () => {
    const res = explainImpact(graph, deletion, { targets: ['bottom'] })
    return `${res.paths.length} paths, visitedSteps=${res.stats.visitedSteps}, truncated=${res.truncated} (${res.reasons.join(',')})`
  })
}

// 9-10. History ledger over the 20,000-node chain (EG-13)
{
  const alt = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    groups: i === 0 ? [] : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  const events = []
  for (let i = 0; i < 32; i++) {
    const id = String((i * 97) % N)
    events.push({ type: 'change', changes: [{ scope: 'bench', id, kind: 'delete', from: '1' }] })
    events.push({ type: 'change', changes: [{ scope: 'bench', id, kind: 'restore', to: '1' }] })
  }
  let ledger
  measure('history: append 64 events', () => {
    ledger = appendHistory(
      createHistoryLedger({ scope: 'bench', complete: true, nodes: alt }, { checkpointInterval: 16 }),
      events,
    )
    return `${ledger.events.length} revisions`
  })
  measure('history: reconstructAsOf x8', () => {
    let affected = 0
    for (const r of [5, 61, 17, 42, 3, 64, 30, 9]) affected += reconstructAsOf(ledger, r).impact.affected.length
    return `${affected} affected in total`
  })
}

// Bit-for-bit verification of a smaller ledger: every revision, as recorded and as corrected.
{
  const M = 2000
  const alt = Array.from({ length: M }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    groups: i === 0 ? [] : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  const events = []
  for (let i = 0; i < 16; i++) {
    const id = String((i * 97) % M)
    events.push({ type: 'change', changes: [{ scope: 'bench', id, kind: 'delete', from: '1' }] })
    events.push({ type: 'change', changes: [{ scope: 'bench', id, kind: 'restore', to: '1' }] })
  }
  events.push({ type: 'correction', corrects: 32, replacement: null })
  const ledger = appendHistory(createHistoryLedger({ scope: 'bench', complete: true, nodes: alt }), events)
  measure(`history: verifyHistoryLedger (${M} nodes, 33 revisions)`, () => {
    const res = verifyHistoryLedger(ledger)
    return `ok=${res.ok}, ${res.checked} views compared`
  })
}

// 10b. The same check on a long history (EG-19)
{
  const M = 100
  const EDITS = 10000
  const nodes = Array.from({ length: M }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '0',
    groups: i === 0 ? [] : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '0' }] }],
  }))
  const events = Array.from({ length: EDITS }, (_, e) => {
    const round = Math.floor(e / M)
    return {
      type: 'change',
      changes: [{ scope: 'bench', id: String(e % M), from: String(round), to: String(round + 1) }],
    }
  })
  const ledger = appendHistory(createHistoryLedger({ scope: 'bench', complete: true, nodes }), events)
  measure(`history: verifyHistoryLedger (${M} nodes, ${EDITS} edits)`, () => {
    const res = verifyHistoryLedger(ledger)
    return `ok=${res.ok}, ${res.checked} views compared`
  })
}

// 11. Evidence on an incomplete manifest (EG-14), and a chain whose every second
// node is deleted and restored with its dependencies (EG-14b)
{
  const nodes = Array.from({ length: N }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    evidence: 'observed',
    groups: i === 0 ? [] : [{ mode: 'all-of', inputs: [{ id: String(i - 1), consumedVersion: '1' }] }],
  }))
  nodes.push({ scope: 'bench', id: 'dark', version: null, evidence: 'unobserved', groups: [] })
  const graph = { scope: 'bench', complete: false, nodes }
  measure('evaluateAlternatives (incomplete, all but one observed)', () => {
    const res = evaluateAlternatives(graph)
    return `${res.fresh.length} fresh, ${res.uncertifiedNodes.length} uncertified`
  })
  measure('evaluateAlternatives (incomplete, confirmed removal of the head)', () => {
    const res = evaluateAlternatives(graph, [{ scope: 'bench', id: '0', kind: 'delete', from: '1', evidence: 'confirmedAbsent' }])
    return `${res.provenInvalidNodes.length} proven invalid`
  })
  const every2nd = nodes.filter((_, i) => i % 2 === 1).map((n) => n.id)
  const whole = { scope: 'bench', complete: true, nodes: nodes.slice(0, N) }
  measure('applyChanges (delete then restore 10000 derived nodes)', () => {
    const gone = applyChanges(whole, every2nd.map((id) => ({ scope: 'bench', id, kind: 'delete', from: '1' })))
    const back = applyChanges(gone, every2nd.map((id) => ({ scope: 'bench', id, kind: 'restore', to: '1' })))
    return `${back.nodes.filter((n) => n.groups.length > 0).length} derived nodes with their edges`
  })
}

// 12. Optional append-only ledger file adapter (EG-15): 50 fsynced commits over a
// 200-node chain, plus full reopen/load and prefix verification.
{
  const M = 200
  const COMMITS = 50
  const nodes = Array.from({ length: M }, (_, i) => ({
    scope: 'bench',
    id: String(i),
    version: '1',
    inputs: i === 0 ? [] : [{ id: String(i - 1), consumedVersion: '1' }],
  }))
  const baseline = { scope: 'bench', complete: true, nodes }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-15-bench-'))
  try {
    const filePath = path.join(tmpDir, 'bench.eglf')
    const tCreate0 = performance.now()
    const handle = await createLedgerFile(filePath, baseline)
    const createMs = performance.now() - tCreate0
    console.log(
      `ledger-file: create (${M} nodes): ${createMs.toFixed(2)} ms | ${fs.statSync(filePath).size} bytes`,
    )

    const tAppend0 = performance.now()
    for (let i = 0; i < COMMITS; i++) {
      const id = String(i % M)
      const from = i < M ? '1' : `v${i - M}`
      const to = `v${i}`
      await handle.append([{ type: 'change', changes: [{ scope: 'bench', id, from, to }] }], {
        expectedSequence: i,
        commitId: `bench-${i}`,
      })
    }
    const appendMs = performance.now() - tAppend0
    const finalBytes = fs.statSync(filePath).size
    console.log(
      `ledger-file: ${COMMITS} fsynced commits: ${appendMs.toFixed(2)} ms (${(appendMs / COMMITS).toFixed(2)} ms/commit) | ${finalBytes} bytes`,
    )

    const tOpen0 = performance.now()
    const reopened = await openLedgerFile(filePath)
    const state = await reopened.load()
    const openMs = performance.now() - tOpen0
    console.log(
      `ledger-file: open + load (${state.recordCount} records): ${openMs.toFixed(2)} ms | head revision ${state.revision}`,
    )

    const tVerify0 = performance.now()
    const verification = await reopened.verify()
    const verifyMs = performance.now() - tVerify0
    console.log(
      `ledger-file: verify (${verification.prefixesChecked} prefixes, ${verification.viewsChecked} views): ${verifyMs.toFixed(2)} ms | ok=${verification.ok}`,
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

// 13. Incremental evaluation on 100,000 nodes with <= 50 affected (EG-18)
{
  const BIG = 100000
  const quantile = (arr, p) => {
    const s = arr.slice().sort((a, b) => a - b)
    return s[Math.min(s.length - 1, Math.floor(s.length * p))]
  }
  const buildBlocks = (shape, cyclic) => {
    const nodes = new Array(BIG)
    const E = (id) => (shape === 'standard' ? id : { id, consumedVersion: 'v1' })
    for (let i = 0; i < BIG; i++) {
      const b = i - (i % 50)
      const k = i % 50
      const ids = k === 0 ? [] : [b + k - 1, b + Math.floor(k / 2)].filter((v, j, a) => v < i && a.indexOf(v) === j)
      const node = { scope: 'bench', id: `n${i}`, version: 'v1' }
      if (shape !== 'alternatives') {
        node.inputs = ids.map((v) => E(`n${v}`))
      } else if (cyclic) {
        const next = `n${b + 1 + (k % 48)}`
        node.groups =
          k === 0
            ? []
            : k === 49
              ? [{ mode: 'all-of', inputs: [E(`n${b + 48}`)] }]
              : k === 1
                ? [{ mode: 'any-of', inputs: [E(next), E(`n${b}`)] }]
                : [
                    { mode: k % 3 ? 'all-of' : 'any-of', inputs: [E(`n${b + k - 1}`)] },
                    { mode: 'any-of', inputs: [E(next), E(`n${b + k - 1}`)] },
                  ]
      } else {
        node.groups = ids.length ? [{ mode: k % 2 ? 'any-of' : 'all-of', inputs: ids.map((v) => E(`n${v}`)) }] : []
      }
      nodes[i] = node
    }
    return { scope: 'bench', complete: true, nodes }
  }
  for (const [shape, cyclic, fullFn] of [
    ['standard', false, impact],
    ['versioned', false, validateSnapshot],
    ['alternatives', false, evaluateAlternatives],
    ['alternatives', true, evaluateAlternatives],
  ]) {
    const g = buildBlocks(shape, cyclic)
    const h = createIncrementalGraph(g, { shape })
    const incTimes = []
    const fullTimes = []
    // Measure repeated incremental queries together. Interleaving 100k-node
    // rebuilds charges their allocation pressure to subsequent small queries.
    const samples = []
    for (let t = 0; t < 50; t++) {
      const c = [{ scope: 'bench', id: `n${((t * 37) % (BIG / 50)) * 50}`, from: 'v1', to: 'v2' }]
      const t0 = performance.now()
      const actual = h.evaluate(c)
      const dt = performance.now() - t0
      if (t >= 10) incTimes.push(dt)
      samples.push({ c, actual })
    }
    for (const [t, { c, actual }] of samples.entries()) {
      const f0 = performance.now()
      const expected = fullFn(g, c)
      if (t >= 10) fullTimes.push(performance.now() - f0)
      assert.deepEqual(actual, expected)
    }
    const med = quantile(incTimes, 0.5)
    const p95 = quantile(incTimes, 0.95)
    const fullMed = quantile(fullTimes, 0.5)
    assert(p95 < 20, `Incremental p95 reached ${p95} ms`)
    assert(fullMed / p95 >= 10, `Speedup below 10x: ${fullMed / p95}`)
    console.log(
      `incremental (${shape}${cyclic ? ' cycle' : ''}, N=${BIG}): med ${med.toFixed(2)} ms | p95 ${p95.toFixed(2)} ms | full med ${fullMed.toFixed(1)} ms | speedup ${(fullMed / p95).toFixed(1)}x p95 | mode=${h.stats().mode}`,
    )
  }
}
