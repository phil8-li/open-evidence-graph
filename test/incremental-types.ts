import { createIncrementalGraph, type IncrementalGraph } from 'open-evidence-graph'

function asMutable(handle: IncrementalGraph): IncrementalGraph {
  return handle
}

for (let count = 1; count <= 12; count++) {
  const ids = Array.from({ length: count }, (_, i) => 's' + i)
  const nodes = [...ids, 'b'].map(id => ({ scope: 'test', id, version: '1', inputs: [] }))
  const graph = { scope: 'test', complete: true, nodes }
  const initial = createIncrementalGraph(graph, { shape: 'versioned' })
  initial.evaluate().staleEdges.length
  const versioned = asMutable(initial)
  versioned.rewireInputs({ id: 'b', inputs: ids })
  // @ts-expect-error A rewire can switch the evaluator.
  versioned.evaluate().staleEdges
  if (versioned.shape === 'versioned') versioned.evaluate().staleEdges
  const standard = asMutable(createIncrementalGraph(graph, { shape: 'standard' }))
  standard.rewireInputs({ id: 'b', inputs: ids.map(id => ({ id, consumedVersion: '1' })) })
  if (standard.shape === 'versioned') standard.evaluate().staleEdges
}

for (let count = 1; count <= 12; count++) {
  const nodes = Array.from({ length: count }, (_, i) => ({
    scope: 'test', id: String(i), version: '1',
    inputs: i ? [{ id: String(i - 1), consumedVersion: '1' }] : [],
  }))
  const handle = createIncrementalGraph({ scope: 'test', complete: true, nodes }, { shape: 'versioned' })
  handle.evaluate().staleEdges.length
}
