// EG-06: Independent alternatives (all-of / any-of edge groups) with
// least-fixed-point (LFP) grounding for unresolved cycles and explicit coverage rules.

import {
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  normalizeOptionalVersion,
  validateChanges,
  validateGraphShell,
} from './validation.js'

function classifyVersionedEdge(from, to, consumedVersion, currentVersion) {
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

function computeLocalLfp(nodeOrder, nodeGroups, versions, edgeStatusByNode, changedSet) {
  const freshSet = new Set()
  const queue = []
  const listeners = new Map()
  const remainingByNode = new Map()
  const unsatisfiedCount = new Map()

  for (const id of nodeOrder) {
    listeners.set(id, [])
  }

  for (const id of nodeOrder) {
    if (changedSet.has(id) || versions.get(id) === null) continue
    const groups = nodeGroups.get(id)
    if (groups.length === 0) {
      freshSet.add(id)
      queue.push(id)
      continue
    }

    const edgeStatuses = edgeStatusByNode.get(id)
    const remaining = new Array(groups.length)
    let impossible = false

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (g.mode === 'all-of') {
        let allLocallyFresh = true
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) !== 'fresh') {
            allLocallyFresh = false
            break
          }
        }
        if (!allLocallyFresh) {
          remaining[gi] = -1
          impossible = true
        } else {
          remaining[gi] = g.inputs.length
        }
      } else {
        let freshEdgeCount = 0
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) === 'fresh') freshEdgeCount++
        }
        if (freshEdgeCount === 0) {
          remaining[gi] = -1
          impossible = true
        } else {
          remaining[gi] = 1
        }
      }
    }

    if (impossible) continue

    remainingByNode.set(id, remaining)
    unsatisfiedCount.set(id, groups.length)

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      for (const inp of g.inputs) {
        if (edgeStatuses.get(inp.id) === 'fresh') {
          listeners.get(inp.id).push({ nodeId: id, groupIndex: gi })
        }
      }
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const u = queue[i]
    for (const entry of listeners.get(u)) {
      const { nodeId, groupIndex } = entry
      if (freshSet.has(nodeId)) continue
      const remaining = remainingByNode.get(nodeId)
      if (remaining[groupIndex] <= 0) continue
      remaining[groupIndex]--
      if (remaining[groupIndex] === 0) {
        const nextUnsat = unsatisfiedCount.get(nodeId) - 1
        unsatisfiedCount.set(nodeId, nextUnsat)
        if (nextUnsat === 0) {
          freshSet.add(nodeId)
          queue.push(nodeId)
        }
      }
    }
  }

  return freshSet
}

function computeLocalGfp(nodeOrder, nodeGroups, versions, edgeStatusByNode, changedSet) {
  const inGfp = new Set(nodeOrder)
  const removeQueue = []
  const listeners = new Map()
  const aliveByNode = new Map()

  for (const id of nodeOrder) {
    listeners.set(id, [])
  }

  for (const id of nodeOrder) {
    if (changedSet.has(id) || versions.get(id) === null) {
      inGfp.delete(id)
      removeQueue.push(id)
      continue
    }

    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    const alive = new Array(groups.length)
    let impossible = false

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (g.mode === 'all-of') {
        let allLocallyFresh = true
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) !== 'fresh') {
            allLocallyFresh = false
            break
          }
        }
        if (!allLocallyFresh) {
          impossible = true
          break
        }
        alive[gi] = g.inputs.length
      } else {
        let freshCandidates = 0
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) === 'fresh') freshCandidates++
        }
        if (freshCandidates === 0) {
          impossible = true
          break
        }
        alive[gi] = freshCandidates
      }
    }

    if (impossible) {
      inGfp.delete(id)
      removeQueue.push(id)
      continue
    }

    aliveByNode.set(id, alive)
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      for (const inp of g.inputs) {
        if (edgeStatuses.get(inp.id) === 'fresh') {
          listeners.get(inp.id).push({ nodeId: id, groupIndex: gi, mode: g.mode })
        }
      }
    }
  }

  for (let i = 0; i < removeQueue.length; i++) {
    const u = removeQueue[i]
    for (const entry of listeners.get(u)) {
      const { nodeId, groupIndex, mode } = entry
      if (!inGfp.has(nodeId)) continue
      if (mode === 'all-of') {
        inGfp.delete(nodeId)
        removeQueue.push(nodeId)
      } else {
        const alive = aliveByNode.get(nodeId)
        alive[groupIndex]--
        if (alive[groupIndex] === 0) {
          inGfp.delete(nodeId)
          removeQueue.push(nodeId)
        }
      }
    }
  }

  return inGfp
}

function isGroupSatisfied(group, edgeStatuses, freshSet) {
  if (group.mode === 'all-of') {
    for (const inp of group.inputs) {
      if (edgeStatuses.get(inp.id) !== 'fresh' || !freshSet.has(inp.id)) {
        return false
      }
    }
    return true
  }
  for (const inp of group.inputs) {
    if (edgeStatuses.get(inp.id) === 'fresh' && freshSet.has(inp.id)) {
      return true
    }
  }
  return false
}

export function evaluateAlternatives(graph, changes = []) {
  const { scope, nodes, complete } = validateGraphShell(graph, changes, 'invalid change')
  const versions = new Map()
  const nodeGroups = new Map()
  const children = new Map()
  const childSeen = new Map()
  const edgeStatusByNode = new Map()
  const nodeStaleInputs = new Map()
  const nodeUnknownInputs = new Map()
  const nodeOrder = []

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const { scope: nodeScope, id, version, groups: rawGroups } = n
    if (
      nodeScope !== scope ||
      !isNonEmptyCode(id) ||
      versions.has(id) ||
      !Array.isArray(rawGroups)
    ) {
      throw new Error('invalid node')
    }
    if (complete) {
      if (!isNonEmptyCode(version)) throw new Error('invalid node')
    } else if (!isOptionalVersion(version)) {
      throw new Error('invalid node')
    }

    const inputVersionForNode = new Map()
    const normalizedGroups = []
    for (let gi = 0; gi < rawGroups.length; gi++) {
      const g = rawGroups[gi]
      if (!isRecord(g)) throw new Error('invalid group')
      const { mode, inputs: rawInputs } = g
      if (
        (mode !== 'all-of' && mode !== 'any-of') ||
        !Array.isArray(rawInputs) ||
        rawInputs.length === 0
      ) {
        throw new Error('invalid group')
      }
      const seenInGroup = new Set()
      const normalizedInputs = []
      for (let ii = 0; ii < rawInputs.length; ii++) {
        const inp = rawInputs[ii]
        if (!isRecord(inp)) throw new Error('invalid edge')
        const { id: inpId, consumedVersion: rawConsumedVersion } = inp
        if (!isNonEmptyCode(inpId) || !isOptionalVersion(rawConsumedVersion)) {
          throw new Error('invalid edge')
        }
        if (seenInGroup.has(inpId)) throw new Error('invalid group')
        seenInGroup.add(inpId)

        const consumedVersion = normalizeOptionalVersion(rawConsumedVersion)
        if (inputVersionForNode.has(inpId)) {
          if (inputVersionForNode.get(inpId) !== consumedVersion) {
            throw new Error('invalid group')
          }
        } else {
          inputVersionForNode.set(inpId, consumedVersion)
        }
        normalizedInputs.push({ id: inpId, consumedVersion })
      }
      normalizedGroups.push({ mode, inputs: normalizedInputs })
    }

    versions.set(id, normalizeOptionalVersion(version))
    nodeGroups.set(id, normalizedGroups)
    children.set(id, [])
    childSeen.set(id, new Set())
    edgeStatusByNode.set(id, new Map())
    nodeStaleInputs.set(id, [])
    nodeUnknownInputs.set(id, [])
    nodeOrder.push(id)
  }

  const staleEdges = []
  const unknownVersionEdges = []

  for (const id of nodeOrder) {
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    for (const g of groups) {
      for (const inp of g.inputs) {
        if (!versions.has(inp.id)) throw new Error('unresolved edge')
        const seenKids = childSeen.get(inp.id)
        if (!seenKids.has(id)) {
          seenKids.add(id)
          children.get(inp.id).push(id)
        }
        if (!edgeStatuses.has(inp.id)) {
          const edge = classifyVersionedEdge(
            inp.id,
            id,
            inp.consumedVersion,
            versions.get(inp.id),
          )
          edgeStatuses.set(inp.id, edge.status)
          if (edge.status === 'stale') {
            staleEdges.push(edge.record)
            nodeStaleInputs.get(id).push(edge.record)
          } else if (edge.status === 'unknownVersion') {
            unknownVersionEdges.push(edge.record)
            nodeUnknownInputs.get(id).push(edge.record)
          }
        }
      }
    }
  }

  const effectiveChanges = validateChanges(scope, versions, changes)
  const changedIds = effectiveChanges.map((c) => c.id)
  const changedSet = new Set(changedIds)

  const localLfp = computeLocalLfp(
    nodeOrder,
    nodeGroups,
    versions,
    edgeStatusByNode,
    changedSet,
  )
  const localGfp = computeLocalGfp(
    nodeOrder,
    nodeGroups,
    versions,
    edgeStatusByNode,
    changedSet,
  )

  const unresolvedCycleSet = new Set()
  const unresolvedCycleNodes = []
  for (const id of nodeOrder) {
    if (localGfp.has(id) && !localLfp.has(id)) {
      unresolvedCycleSet.add(id)
      unresolvedCycleNodes.push(id)
    }
  }

  const demonstrablyFreshSet = complete ? localLfp : new Set()
  const affectedSet = new Set()

  if (complete) {
    for (const id of nodeOrder) {
      if (!demonstrablyFreshSet.has(id)) {
        affectedSet.add(id)
      }
    }
  } else {
    const disturbQueue = []
    for (const id of changedIds) {
      if (!affectedSet.has(id)) {
        affectedSet.add(id)
        disturbQueue.push(id)
      }
    }
    for (const id of nodeOrder) {
      if (affectedSet.has(id)) continue
      if (
        nodeStaleInputs.get(id).length > 0 ||
        nodeUnknownInputs.get(id).length > 0 ||
        unresolvedCycleSet.has(id)
      ) {
        affectedSet.add(id)
        disturbQueue.push(id)
      }
    }
    for (let i = 0; i < disturbQueue.length; i++) {
      const u = disturbQueue[i]
      for (const next of children.get(u)) {
        if (affectedSet.has(next)) continue
        affectedSet.add(next)
        disturbQueue.push(next)
      }
    }
  }

  // Build deterministic affected ordering and shortest witness `via` forest within affectedSet.
  // Every seed starts a tree with `via: null` and an optional `origin` describing the triggering edge.
  const parent = new Map()
  const originMap = new Map()
  const orderedAffected = []

  function bfsOverAffected(seedList) {
    const start = orderedAffected.length
    for (const { id, origin } of seedList) {
      if (!affectedSet.has(id) || parent.has(id)) continue
      parent.set(id, null)
      originMap.set(id, origin)
      orderedAffected.push(id)
    }
    for (let i = start; i < orderedAffected.length; i++) {
      const u = orderedAffected[i]
      for (const next of children.get(u)) {
        if (!affectedSet.has(next) || parent.has(next)) continue
        parent.set(next, u)
        originMap.set(next, null)
        orderedAffected.push(next)
      }
    }
  }

  const initialSeeds = []
  for (const id of changedIds) {
    initialSeeds.push({ id, origin: null })
  }
  for (const id of nodeOrder) {
    if (!affectedSet.has(id) || changedSet.has(id)) continue
    const staleList = nodeStaleInputs.get(id)
    const unknownList = nodeUnknownInputs.get(id)
    if (staleList.length > 0) {
      initialSeeds.push({ id, origin: { kind: 'staleEdge', from: staleList[0].from } })
    } else if (unknownList.length > 0) {
      initialSeeds.push({
        id,
        origin: { kind: 'unknownVersionEdge', from: unknownList[0].from },
      })
    }
  }
  bfsOverAffected(initialSeeds)

  // Seed any remaining affected nodes (e.g., pure unresolved cycles without external roots).
  for (const id of nodeOrder) {
    if (!affectedSet.has(id) || parent.has(id)) continue
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    let cycleFrom = null
    for (const g of groups) {
      if (!isGroupSatisfied(g, edgeStatuses, demonstrablyFreshSet)) {
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) !== 'fresh' || !demonstrablyFreshSet.has(inp.id)) {
            cycleFrom = inp.id
            break
          }
        }
        if (cycleFrom !== null) break
      }
    }
    const origin =
      cycleFrom !== null ? { kind: 'unresolvedCycle', from: cycleFrom } : null
    bfsOverAffected([{ id, origin }])
  }

  const affected = orderedAffected.map((id) => {
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    const unsatisfiedGroups = []
    for (let gi = 0; gi < groups.length; gi++) {
      if (!isGroupSatisfied(groups[gi], edgeStatuses, demonstrablyFreshSet)) {
        unsatisfiedGroups.push(gi)
      }
    }
    const reasons = []
    if (changedSet.has(id)) reasons.push('proposedChange')
    if (nodeStaleInputs.get(id).length > 0) reasons.push('staleEdge')
    if (nodeUnknownInputs.get(id).length > 0) reasons.push('unknownVersionEdge')
    if (unresolvedCycleSet.has(id)) reasons.push('unresolvedCycle')
    if (unsatisfiedGroups.length > 0) reasons.push('unsatisfiedGroup')
    if (!complete && localLfp.has(id)) reasons.push('incompleteCoverage')

    const origin = originMap.get(id)
    return {
      id,
      via: parent.get(id),
      origin: origin ? { ...origin } : null,
      assessment: 'possibleImpact',
      provenInvalid: false,
      reasons,
      unsatisfiedGroups,
    }
  })

  const preserved = []
  if (complete) {
    for (const id of nodeOrder) {
      if (!demonstrablyFreshSet.has(id)) continue
      const groups = nodeGroups.get(id)
      const edgeStatuses = edgeStatusByNode.get(id)
      const disturbedSet = new Set()
      const disturbedInputs = []
      const preservedBy = []

      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        let groupDisturbed = false
        for (const inp of g.inputs) {
          const isDisturbed =
            affectedSet.has(inp.id) || edgeStatuses.get(inp.id) !== 'fresh'
          if (isDisturbed) {
            groupDisturbed = true
            if (!disturbedSet.has(inp.id)) {
              disturbedSet.add(inp.id)
              disturbedInputs.push(inp.id)
            }
          }
        }
        if (groupDisturbed) {
          const freshInputs = []
          for (const inp of g.inputs) {
            if (
              edgeStatuses.get(inp.id) === 'fresh' &&
              demonstrablyFreshSet.has(inp.id)
            ) {
              freshInputs.push(inp.id)
            }
          }
          preservedBy.push({
            groupIndex: gi,
            mode: g.mode,
            freshInputs,
          })
        }
      }

      if (disturbedInputs.length > 0) {
        preserved.push({
          id,
          disturbedInputs,
          preservedBy,
        })
      }
    }
  }

  const fresh = nodeOrder.filter((id) => demonstrablyFreshSet.has(id))

  return {
    complete,
    cycleSemantics: 'least-fixed-point-grounding',
    staleEdges: staleEdges.map((e) => ({ ...e })),
    unknownVersionEdges: unknownVersionEdges.map((e) => ({ ...e })),
    affected,
    preserved,
    fresh,
    unresolvedCycleNodes,
  }
}
