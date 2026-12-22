import {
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
