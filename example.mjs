import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendHistory,
  applyChanges,
  applyDeletion,
  compareHistoryPoints,
  computeLedgerDigest,
  createHistoryLedger,
  createIncrementalGraph,
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  planReview,
  reconstructAsOf,
  replayCorrections,
  reverifyInputs,
  rewireInputs,
  validateSnapshot,
  verifyHistoryLedger,
} from './index.js'
import { confirmInferredEdges, discoverGraph } from './discover.js'
import { createLedgerFile, inspectLedgerFile, openLedgerFile } from './ledger-file.js'

// 1. Core impact propagation (EG-01..EG-04)
const node = (id, inputs = []) => ({ id, inputs, scope: 'demo', version: '1' })
const graph = {
  scope: 'demo',
  complete: true,
  nodes: [
    node('data'),
    node('plotA', ['data']),
    node('plotB', ['data']),
    node('report', ['plotA', 'plotB']),
    node('appendix'),
  ],
}
console.log('impact:', impact(graph, [{ scope: 'demo', id: 'data', from: '1', to: '2' }]))

// 2. Versioned edges / pre-change snapshot validation (EG-05)
const versionedSnapshot = {
  scope: 'demo',
  complete: true,
  nodes: [
    { scope: 'demo', id: 'dataset', version: 'A2', inputs: [] },
    {
      scope: 'demo',
      id: 'report',
      version: 'R1',
      inputs: [{ id: 'dataset', consumedVersion: 'A1' }],
    },
  ],
}
console.log('validateSnapshot (no changes):', validateSnapshot(versionedSnapshot, []))

// 3. Independent alternatives with all-of / any-of groups (EG-06)
const altGraph = {
  scope: 'demo',
  complete: true,
  nodes: [
    { scope: 'demo', id: 'primaryFeed', version: '1', groups: [] },
    { scope: 'demo', id: 'mirrorFeed', version: '1', groups: [] },
    {
      scope: 'demo',
      id: 'dashboard',
      version: '1',
      groups: [
        {
          mode: 'any-of',
          inputs: [
            { id: 'primaryFeed', consumedVersion: '1' },
            { id: 'mirrorFeed', consumedVersion: '1' },
          ],
        },
      ],
    },
  ],
}
console.log(
  'evaluateAlternatives:',
  evaluateAlternatives(altGraph, [{ scope: 'demo', id: 'primaryFeed', from: '1', to: '2' }]),
)

// 4. Bounded causal explanations & iterator (EG-07)
console.log(
  'explainImpact (diamond witnesses):',
  explainImpact(graph, [{ scope: 'demo', id: 'data', from: '1', to: '2' }], {
    targets: ['report'],
    maxPaths: 10,
  }),
)

const iter = iterateCausalPaths(graph, [{ scope: 'demo', id: 'data', from: '1', to: '2' }], {
  targets: ['report'],
  maxPaths: 1,
})
const firstWitness = [...iter]
console.log('iterateCausalPaths (maxPaths=1):', {
  paths: firstWitness,
  truncated: iter.truncated,
  reasons: iter.reasons,
})

// 5. Deletion as a first-class change (EG-08)
// A deletion has `kind: 'delete'` and no `to`. It is evaluated against the
// pre-delete snapshot, so `plot` and `report` are both reached.
const deletion = [{ scope: 'demo', id: 'data', kind: 'delete', from: '1' }]
console.log('impact (deletion):', impact(graph, deletion))

// After the deletion the node stays in the snapshot as a tombstone. A surviving
// any-of alternative still preserves `dashboard`; the tombstone is never fresh.
const afterDeletion = applyDeletion(altGraph, [
  { scope: 'demo', id: 'primaryFeed', kind: 'delete', from: '1' },
])
console.log('evaluateAlternatives (tombstone):', evaluateAlternatives(afterDeletion))

// 6. Restoration is not regained visibility (EG-09)
// `primaryFeed` comes back at the identical version. `strictReport` approved the
// earlier incarnation, so its approval no longer stands until it is re-verified.
const strictGraph = {
  scope: 'demo',
  complete: true,
  nodes: [
    { scope: 'demo', id: 'primaryFeed', version: '1', groups: [] },
    {
      scope: 'demo',
      id: 'strictReport',
      version: '1',
      groups: [{ mode: 'all-of', inputs: [{ id: 'primaryFeed', consumedVersion: '1' }] }],
    },
  ],
}
const restored = applyChanges(
  applyChanges(strictGraph, [{ scope: 'demo', id: 'primaryFeed', kind: 'delete', from: '1' }]),
  [{ scope: 'demo', id: 'primaryFeed', kind: 'restore', to: '1' }],
)
console.log('evaluateAlternatives (restored, same version):', evaluateAlternatives(restored).affected)
console.log(
  'evaluateAlternatives (after reverifyInputs):',
  evaluateAlternatives(reverifyInputs(restored, { id: 'strictReport' })).affected,
)

// 7. History ledger: as-of reconstruction, comparison, correction replay (EG-13)
let ledger = createHistoryLedger(strictGraph)
ledger = appendHistory(ledger, [
  { type: 'change', changes: [{ scope: 'demo', id: 'primaryFeed', kind: 'delete', from: '1' }], label: 'feed retired' },
  { type: 'change', changes: [{ scope: 'demo', id: 'primaryFeed', kind: 'restore', to: '1' }], label: 'feed restored' },
  { type: 'reverify', id: 'strictReport', label: 'report re-checked' },
])
for (let revision = 0; revision <= 3; revision++) {
  const { impact: summary } = reconstructAsOf(ledger, revision)
  console.log(`as of revision ${revision}:`, {
    affected: summary.affected,
    provenInvalid: summary.provenInvalid,
    approvalInvalidated: summary.approvalInvalidated,
  })
}
console.log('compareHistoryPoints(1, 2):', compareHistoryPoints(ledger, 1, 2))
// The restoration was recorded by mistake. The correction is appended; revision 2
// as it was recorded still reads the same.
const replay = replayCorrections(ledger, [
  { corrects: 3, replacement: null, reason: 'nothing to re-check' },
  { corrects: 2, replacement: null, reason: 'the feed was never restored' },
])
console.log('revision 2 as recorded:', reconstructAsOf(replay.ledger, 2).impact.provenInvalid)
console.log('revision 2 as corrected:', reconstructAsOf(replay.ledger, 2, { knownAt: 5 }).impact.provenInvalid)

// 8. A derived node that comes back is never a source (EG-14b)
const lab = {
  scope: 'lab',
  complete: true,
  nodes: [
    { scope: 'lab', id: 'data', version: '1', inputs: [] },
    { scope: 'lab', id: 'plot', version: '1', inputs: [{ id: 'data', consumedVersion: '1' }] },
    { scope: 'lab', id: 'report', version: '1', inputs: [{ id: 'plot', consumedVersion: '1' }] },
  ],
}
const plotDeleted = applyChanges(lab, [{ scope: 'lab', id: 'plot', kind: 'delete', from: '1' }])
console.log('tombstone of plot:', plotDeleted.nodes[1])
// The deleted version comes back with the edges it was approved with.
const plotRestored = applyChanges(plotDeleted, [{ scope: 'lab', id: 'plot', kind: 'restore', to: '1' }])
console.log(
  'an edit of data reaches:',
  validateSnapshot(plotRestored, [{ scope: 'lab', id: 'data', from: '1', to: '2' }]).affected.map((a) => a.id),
)
// Something else under the same id: its dependencies are not known, so it needs
// review until someone declares them.
const plotReappeared = applyChanges(plotDeleted, [{ scope: 'lab', id: 'plot', kind: 'reappear', to: '1' }])
console.log('unresolved lineage:', validateSnapshot(plotReappeared).unresolvedLineageNodes)
const plotRewired = rewireInputs(plotReappeared, { id: 'plot', inputs: [{ id: 'data', consumedVersion: '1' }] })
console.log('after rewireInputs:', validateSnapshot(plotRewired).affected.map((a) => [a.id, a.causes]))

// 9. A confirmed removal next to a part that nobody could read (EG-14)
// The manifest is incomplete. Three facts were still checked one by one.
const feed = (id, extra) => ({ scope: 'lab', id, version: '1', groups: [], ...extra })
const needs = (id, mode, inputs, extra) => ({
  scope: 'lab',
  id,
  version: '1',
  groups: [{ mode, inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })) }],
  ...extra,
})
const mixedSnapshot = {
  scope: 'lab',
  complete: false,
  nodes: [
    // The owner of the feed confirmed that it was removed.
    { scope: 'lab', id: 'retiredFeed', state: 'deleted', deletedFromVersion: '1', evidence: 'confirmedAbsent' },
    // This partition could not be read. It may have changed, moved or gone.
    feed('darkFeed', { version: null, evidence: 'unobserved' }),
    feed('mirrorFeed', { evidence: 'observed' }),
    needs('oldReport', 'all-of', ['retiredFeed'], { evidence: 'observed' }),
    needs('dashboard', 'any-of', ['retiredFeed', 'mirrorFeed'], { evidence: 'observed' }),
    needs('darkReport', 'all-of', ['darkFeed'], { evidence: 'observed' }),
    // Declared, but nobody said that its dependency list was seen in full.
    needs('footnote', 'all-of', ['mirrorFeed']),
  ],
}
const mixedResult = evaluateAlternatives(mixedSnapshot)
console.log('mixed evidence:', {
  confirmed: mixedResult.tombstones.map((t) => [t.id, t.confirmed]),
  provenInvalid: mixedResult.provenInvalidNodes,
  fresh: mixedResult.fresh,
  preserved: mixedResult.preserved.map((p) => p.id),
  possibleImpact: mixedResult.possibleImpactNodes,
  uncertified: mixedResult.uncertifiedNodes,
})
// Losing sight of a node is still not a removal.
try {
  applyChanges(mixedSnapshot, [{ scope: 'lab', id: 'mirrorFeed', kind: 'delete', from: '1' }])
} catch (err) {
  console.log('deletion without evidence:', err.message)
}

// 10. Optional append-only ledger file adapter (EG-15)
const tmpDir = mkdtempSync(join(tmpdir(), 'open-evidence-graph-example-'))
try {
  const filePath = join(tmpDir, 'lab.eglf')
  const fileHandle = await createLedgerFile(filePath, lab)
  const c1 = await fileHandle.append(
    [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
    { expectedSequence: 0, commitId: 'example-commit-1' },
  )
  const retry = await fileHandle.append(
    [{ type: 'change', changes: [{ scope: 'lab', id: 'data', from: '1', to: '2' }] }],
    { expectedSequence: 0, commitId: 'example-commit-1' },
  )
  const reopened = await openLedgerFile(filePath)
  const inspection = await inspectLedgerFile(filePath)
  const verification = await reopened.verify()
  console.log('ledger-file:', {
    sequence: c1.sequence,
    retryDuplicate: retry.duplicate,
    status: inspection.status,
    prefixesChecked: verification.prefixesChecked,
  })
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

// 11. Long-lived host hardening (0.4.0): strictApprovals, browser-safe SHA-256
// ledger integrity, and preserveConfirmedAbsences on incomplete coverage.
let hardLedger = createHistoryLedger(strictGraph, { strictApprovals: true, integrity: true })
hardLedger = appendHistory(hardLedger, [
  { type: 'change', changes: [{ scope: 'demo', id: 'primaryFeed', from: '1', to: '2' }] },
  { type: 'change', changes: [{ scope: 'demo', id: 'primaryFeed', from: '2', to: '1' }] },
])
const trustedDigest = computeLedgerDigest(hardLedger)
console.log('strictApprovals + integrity:', {
  approvalInvalidatedAfterReversion: reconstructAsOf(hardLedger, 2).impact.approvalInvalidated,
  digestOk: verifyHistoryLedger(JSON.parse(JSON.stringify(hardLedger)), {
    expectedDigest: trustedDigest,
    expectedHead: 2,
  }).ok,
})

// Review an edition change. Recheck the index first. If its output version does
// not change, the guide's existing approval still stands.
const books = {
  scope: 'books', complete: true,
  nodes: [
    { scope: 'books', id: 'edition', version: '2', inputs: [] },
    { scope: 'books', id: 'index', version: '1', inputs: [{ id: 'edition', consumedVersion: '1' }] },
    { scope: 'books', id: 'guide', version: '1', inputs: [{ id: 'index', consumedVersion: '1' }] },
  ],
}
console.log('Review checklist:', planReview(books))

// 12. Incremental evaluation over repeated speculative and committed edits (EG-18)
const weatherCycle = {
  scope: 'weather',
  complete: true,
  lifecycle: true,
  nodes: [
    { scope: 'weather', id: 'station', version: '1', groups: [] },
    {
      scope: 'weather',
      id: 'model',
      version: '1',
      groups: [{ mode: 'any-of', inputs: [{ id: 'forecast', consumedVersion: '1' }, { id: 'station', consumedVersion: '1' }] }],
    },
    {
      scope: 'weather',
      id: 'forecast',
      version: '1',
      groups: [{ mode: 'any-of', inputs: [{ id: 'model', consumedVersion: '1' }] }],
    },
  ],
}
const incHandle = createIncrementalGraph(weatherCycle)
const incPreview = incHandle.evaluate([{ scope: 'weather', id: 'station', from: '1', to: '2' }])
console.log('incremental evaluate:', {
  mode: incHandle.stats().mode,
  reviewPaths: planReview(weatherCycle, [{ scope: 'weather', id: 'station', from: '1', to: '2' }]).items.map(i => i.shortestPath),
  unresolvedCycleNodes: incPreview.unresolvedCycleNodes,
})

const rewired = createIncrementalGraph({
  scope: 'books', complete: true,
  nodes: ['edition', 'guide'].map(id => ({ scope: 'books', id, version: '1', inputs: [] })),
}, { shape: 'versioned' })
console.log('initial stale edges:', rewired.evaluate().staleEdges.length)
rewired.rewireInputs({ id: 'guide', inputs: ['edition'] })
if (rewired.rewiredShape === 'standard') console.log('rewired impact:', rewired.evaluate().affected)

// 13. Optional workspace discovery and explicit confirmation (EG-20)
const sampleDir = mkdtempSync(join(tmpdir(), 'oeg-example-discover-'))
try {
  writeFileSync(join(sampleDir, 'source.md'), '# Release notes\n')
  writeFileSync(join(sampleDir, 'summary.md'), 'See [source](source.md).\n')
  writeFileSync(join(sampleDir, 'memo.md'), 'Mentions source.md in prose.\n')
  const discovered = discoverGraph(sampleDir)
  const confirmed = confirmInferredEdges(discovered, { confirm: [discovered.inferredEdges[0]] })
  console.log('workspace discovery:', {
    truncated: discovered.truncated,
    unresolved: discovered.unresolved.length,
    explicitBefore: discovered.explicitEdges.length,
    inferredBefore: discovered.inferredEdges.length,
    explicitAfter: confirmed.explicitEdges.length,
  })
} finally {
  rmSync(sampleDir, { recursive: true, force: true })
}
