// EG-01..EG-04: Scoped multi-source BFS impact propagation.
// Direction: each node depends on its inputs. Propagate upstream changes to consumers.

import {
  isNonEmptyCode,
  isRecord,
  validateChanges,
  validateGraphShell,
} from './validation.js'

export function buildStandardGraph(graph, changes, invalidChangesMessage = 'invalid graph') {
  const { scope, nodes, complete } = validateGraphShell(graph, changes, invalidChangesMessage)
  const versions = new Map()
  const children = new Map()
  const inputsByNode = new Map()
  const nodeOrder = []

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const { scope: nodeScope, id, version, inputs: rawInputs } = n
    if (
      nodeScope !== scope ||
      !isNonEmptyCode(id) ||
      !isNonEmptyCode(version) ||
      versions.has(id) ||
      !Array.isArray(rawInputs)
    ) {
      throw new Error('invalid node')
    }
    const uniqueInputs = new Set()
    const normalizedInputs = []
    for (let j = 0; j < rawInputs.length; j++) {
      const inputId = rawInputs[j]
      if (uniqueInputs.has(inputId)) throw new Error('invalid node')
      uniqueInputs.add(inputId)
      normalizedInputs.push(inputId)
    }
    versions.set(id, version)
    children.set(id, [])
    inputsByNode.set(id, normalizedInputs)
    nodeOrder.push(id)
  }

  for (const id of nodeOrder) {
    for (const inputId of inputsByNode.get(id)) {
      if (!children.has(inputId)) throw new Error('unresolved edge')
      children.get(inputId).push(id)
    }
  }

  const effectiveChanges = validateChanges(scope, versions, changes)
  return { scope, complete, versions, children, inputsByNode, effectiveChanges }
}

export function impact(graph, changes) {
  const { complete, children, effectiveChanges } = buildStandardGraph(graph, changes)
  const parent = new Map()
  const queue = []

  for (const c of effectiveChanges) {
    parent.set(c.id, null)
    queue.push(c.id)
  }

  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    for (const next of children.get(id)) {
      if (parent.has(next)) continue
      parent.set(next, id)
      queue.push(next)
    }
  }

  return {
    complete,
    affected: queue.map((id) => ({ id, via: parent.get(id) })),
  }
}
