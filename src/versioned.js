// EG-05: Versioned edges and pre-change snapshot validation.
// Distinguishes stale edges (observed version mismatch) from unknownVersion edges
// (absent consumed or current version), explains snapshot issues before propagating
// proposed changes, and marks all affected items as possibleImpact (never proven invalid).

import {
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  normalizeOptionalVersion,
  validateChanges,
  validateGraphShell,
} from './validation.js'

function classifyEdge(from, to, consumedVersion, currentVersion) {
  if (consumedVersion === null || currentVersion === null) {
    let reason
    if (consumedVersion === null && currentVersion === null) {
      reason = 'missingBothVersions'
    } else if (consumedVersion === null) {
      reason = 'missingConsumedVersion'
    } else {
      reason = 'missingCurrentVersion'
    }
    return {
      status: 'unknownVersion',
      record: {
        from,
        to,
        consumedVersion,
        currentVersion,
        status: 'unknownVersion',
        reason,
      },
    }
  }
  if (consumedVersion !== currentVersion) {
    return {
      status: 'stale',
      record: {
        from,
        to,
        consumedVersion,
        currentVersion,
        status: 'stale',
      },
    }
  }
  return { status: 'fresh', record: null }
}

function propagateVersionedImpact(
  nodeOrder,
  children,
  nodeStaleInputs,
  nodeUnknownInputs,
  changeRootIds,
) {
  const parent = new Map()
  const originMap = new Map()
  const queue = []
  const changeRootSet = new Set(changeRootIds)
  const reachedTransitively = new Set()

  for (const id of changeRootIds) {
    if (parent.has(id)) continue
    parent.set(id, null)
    originMap.set(id, null)
    queue.push(id)
  }

  for (const id of nodeOrder) {
    if (parent.has(id)) continue
    const staleList = nodeStaleInputs.get(id)
    const unknownList = nodeUnknownInputs.get(id)
    if (staleList.length > 0) {
      parent.set(id, null)
      originMap.set(id, { kind: 'staleEdge', from: staleList[0].from })
      queue.push(id)
    } else if (unknownList.length > 0) {
      parent.set(id, null)
      originMap.set(id, { kind: 'unknownVersionEdge', from: unknownList[0].from })
      queue.push(id)
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    for (const next of children.get(id)) {
      reachedTransitively.add(next)
      if (parent.has(next)) continue
      parent.set(next, id)
      originMap.set(next, null)
      queue.push(next)
    }
  }

  return queue.map((id) => {
    const staleInputs = nodeStaleInputs.get(id).map((e) => ({ ...e }))
    const unknownVersionInputs = nodeUnknownInputs.get(id).map((e) => ({ ...e }))
    const causes = []
    if (staleInputs.length > 0) causes.push('staleEdge')
    if (unknownVersionInputs.length > 0) causes.push('unknownVersionEdge')
    if (changeRootSet.has(id)) causes.push('proposedChange')
    if (reachedTransitively.has(id)) causes.push('transitive')

    const origin = originMap.get(id)
    return {
      id,
      via: parent.get(id),
      origin: origin ? { ...origin } : null,
      assessment: 'possibleImpact',
      provenInvalid: false,
      causes,
      staleInputs,
      unknownVersionInputs,
    }
  })
}

export function validateSnapshot(graph, changes = []) {
  const { scope, nodes, complete } = validateGraphShell(graph, changes, 'invalid change')
  const versions = new Map()
  const children = new Map()
  const normalizedInputsByNode = new Map()
  const nodeStaleInputs = new Map()
  const nodeUnknownInputs = new Map()
  const nodeOrder = []

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const { scope: nodeScope, id, version, inputs: rawInputs } = n
    if (
      nodeScope !== scope ||
      !isNonEmptyCode(id) ||
      versions.has(id) ||
      !Array.isArray(rawInputs)
    ) {
      throw new Error('invalid node')
    }
    if (complete) {
      if (!isNonEmptyCode(version)) throw new Error('invalid node')
    } else if (!isOptionalVersion(version)) {
      throw new Error('invalid node')
    }

    const seenInputs = new Set()
    const normalizedInputs = []
    for (let j = 0; j < rawInputs.length; j++) {
      const inp = rawInputs[j]
      if (!isRecord(inp)) throw new Error('invalid edge')
      const { id: inpId, consumedVersion } = inp
      if (!isNonEmptyCode(inpId) || !isOptionalVersion(consumedVersion)) {
        throw new Error('invalid edge')
      }
      if (seenInputs.has(inpId)) throw new Error('invalid node')
      seenInputs.add(inpId)
      normalizedInputs.push({
        id: inpId,
        consumedVersion: normalizeOptionalVersion(consumedVersion),
      })
    }

    versions.set(id, normalizeOptionalVersion(version))
    children.set(id, [])
    normalizedInputsByNode.set(id, normalizedInputs)
    nodeStaleInputs.set(id, [])
    nodeUnknownInputs.set(id, [])
    nodeOrder.push(id)
  }

  const staleEdges = []
  const unknownVersionEdges = []

  for (const id of nodeOrder) {
    for (const inp of normalizedInputsByNode.get(id)) {
      if (!children.has(inp.id)) throw new Error('unresolved edge')
      children.get(inp.id).push(id)

      const currentVersion = versions.get(inp.id)
      const edge = classifyEdge(inp.id, id, inp.consumedVersion, currentVersion)

      if (edge.status === 'stale') {
        staleEdges.push(edge.record)
        nodeStaleInputs.get(id).push(edge.record)
      } else if (edge.status === 'unknownVersion') {
        unknownVersionEdges.push(edge.record)
        nodeUnknownInputs.get(id).push(edge.record)
      }
    }
  }

  // Validate proposed changes against the snapshot before returning any results.
  const proposedChanges = validateChanges(scope, versions, changes)

  // Phase 1: Explain stale and unknown-version snapshot impact BEFORE proposed changes.
  const snapshotImpact = propagateVersionedImpact(
    nodeOrder,
    children,
    nodeStaleInputs,
    nodeUnknownInputs,
    [],
  )

  // Phase 2: Combine snapshot findings with effective proposed changes.
  const affected =
    proposedChanges.length === 0
      ? snapshotImpact.map((item) => ({
          ...item,
          origin: item.origin ? { ...item.origin } : null,
          causes: [...item.causes],
          staleInputs: item.staleInputs.map((e) => ({ ...e })),
          unknownVersionInputs: item.unknownVersionInputs.map((e) => ({ ...e })),
        }))
      : propagateVersionedImpact(
          nodeOrder,
          children,
          nodeStaleInputs,
          nodeUnknownInputs,
          proposedChanges.map((c) => c.id),
        )

  return {
    complete,
    hasStaleEdges: staleEdges.length > 0,
    hasUnknownVersions: unknownVersionEdges.length > 0,
    staleEdges: staleEdges.map((e) => ({ ...e })),
    unknownVersionEdges: unknownVersionEdges.map((e) => ({ ...e })),
    snapshotImpact,
    proposedChanges,
    affected,
  }
}
