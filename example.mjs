import {
  applyDeletion,
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  validateSnapshot,
} from './index.js'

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
