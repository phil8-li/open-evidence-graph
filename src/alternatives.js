// EG-06: Independent alternatives (all-of / any-of edge groups) with
// least-fixed-point (LFP) grounding for unresolved cycles and explicit coverage rules.
// EG-08: A tombstone is never fresh and never a usable alternative. A surviving
// grounded alternative still preserves its consumer; a consumer whose every way
// of being grounded needs a confirmed absent node is provenInvalid.
// EG-09: An edge approved against an earlier incarnation of its input is never
// fresh, even when the version strings are identical.
// EG-14b: A node whose dependencies are not known (`lineage: 'unresolved'`) is
// never a source, so it is never fresh and never grounds anything.
// EG-14: On an incomplete manifest a node can still be certified or proven invalid
// when it and everything the conclusion rests on carry their own evidence.
// EG-10: Every fresh node carries a grounded support that ends at a node with
// no dependencies, so a cycle can never support itself.

import {
  forEachFormerEdge,
  isConfirmedAbsent,
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  isTombstoneState,
  nextGeneration,
  normalizeOptionalVersion,
  parseEvidence,
  parseGeneration,
  parseLineage,
  parseRestoration,
  parseTombstone,
  validateChanges,
  validateGraphShell,
} from './validation.js'

const EMPTY = Object.freeze([])

// Sparse per-node edge lists: only a node that has such an edge gets an entry,
// so a 0.1 snapshot pays nothing for the lifecycle classes.
function listOf(map, id) {
  return map.get(id) ?? EMPTY
}

function pushTo(map, id, record) {
  const list = map.get(id)
  if (list === undefined) map.set(id, [record])
  else list.push(record)
}

function classifyVersionedEdge(from, to, consumedVersion, currentVersion, lapsed = false) {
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
  if (consumedVersion !== currentVersion || lapsed) {
    const record = {
      from,
      to,
      consumedVersion,
      currentVersion,
      status: 'stale',
    }
    if (lapsed) record.lapsed = true
    return {
      status: 'stale',
      record,
    }
  }
  return { status: 'fresh', record: null }
}

function computeLocalLfp(
  nodeOrder,
  nodeGroups,
  versions,
  edgeStatusByNode,
  blockedSet,
  grounding = null,
) {
  const freshSet = new Set()
  const queue = []
  const listeners = new Map()
  const remainingByNode = new Map()
  const unsatisfiedCount = new Map()

  for (const id of nodeOrder) {
    listeners.set(id, [])
  }

  for (const id of nodeOrder) {
    if (blockedSet.has(id) || versions.get(id) === null) continue
    const groups = nodeGroups.get(id)
    if (groups.length === 0) {
      freshSet.add(id)
      queue.push(id)
      if (grounding !== null) grounding.set(id, { via: null, groupIndex: null, depth: 0 })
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
          // `u` was grounded strictly earlier, so following `via` always
          // descends and ends at a node with no dependencies.
          if (grounding !== null) {
            grounding.set(nodeId, { via: u, groupIndex, depth: grounding.get(u).depth + 1 })
          }
        }
      }
    }
  }

  return freshSet
}

function computeLocalGfp(nodeOrder, nodeGroups, versions, edgeStatusByNode, blockedSet) {
  const inGfp = new Set(nodeOrder)
  const removeQueue = []
  const listeners = new Map()
  const aliveByNode = new Map()

  for (const id of nodeOrder) {
    listeners.set(id, [])
  }

  for (const id of nodeOrder) {
    if (blockedSet.has(id) || versions.get(id) === null) {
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

// EG-08: least fixed point of "cannot be grounded by any declared derivation".
// Seeds are confirmed absent nodes (deleted, or missing from a complete manifest).
// An all-of group fails when one input is absent or proven invalid; an any-of
// group fails only when every alternative is. A cycle cannot prove itself invalid,
// just as it cannot prove itself fresh.
// EG-14: `provableSet` is `null` on a complete manifest. On an incomplete one it
// holds the observed nodes: nothing is proven about any other node, and an
// undeclared input is not missing, only not seen.
function computeProvenInvalid(nodeOrder, nodeGroups, edgeStatusByNode, deletedSet, provableSet) {
  const invalid = new Set()
  const queue = []
  const listeners = new Map()
  const remainingByNode = new Map()

  for (const id of nodeOrder) listeners.set(id, [])

  for (const id of nodeOrder) {
    if (deletedSet.has(id)) {
      invalid.add(id)
      queue.push(id)
      continue
    }
    if (provableSet !== null && !provableSet.has(id)) continue
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    const remaining = new Array(groups.length)
    let provenNow = false
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      let missing = 0
      for (const inp of g.inputs) {
        if (provableSet === null && edgeStatuses.get(inp.id) === 'dangling') missing++
      }
      if (g.mode === 'all-of') {
        remaining[gi] = 1
        if (missing > 0) provenNow = true
      } else {
        remaining[gi] = g.inputs.length - missing
        if (remaining[gi] === 0) provenNow = true
      }
    }
    if (provenNow) {
      invalid.add(id)
      queue.push(id)
      continue
    }
    remainingByNode.set(id, remaining)
    for (let gi = 0; gi < groups.length; gi++) {
      for (const inp of groups[gi].inputs) {
        if (edgeStatuses.get(inp.id) === 'dangling') continue
        listeners.get(inp.id).push({ nodeId: id, groupIndex: gi })
      }
    }
  }

  for (let i = 0; i < queue.length; i++) {
    for (const { nodeId, groupIndex } of listeners.get(queue[i])) {
      if (invalid.has(nodeId)) continue
      const remaining = remainingByNode.get(nodeId)
      remaining[groupIndex]--
      if (remaining[groupIndex] === 0) {
        invalid.add(nodeId)
        queue.push(nodeId)
      }
    }
  }

  return invalid
}

export function tombstoneRecord(tombstone, complete) {
  const record = {
    id: tombstone.id,
    deletedFromVersion: tombstone.deletedFromVersion,
    tombstoneAt: tombstone.tombstoneAt,
    confirmed: isConfirmedAbsent(tombstone, complete),
  }
  if (tombstone.generation > 0) record.generation = tombstone.generation
  return record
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
  const { scope, nodes, complete, reportDangling, lifecycleOptIn, strictApprovals } = validateGraphShell(
    graph,
    changes,
    'invalid change',
  )
  const versions = new Map()
  const nodeGroups = new Map()
  const children = new Map()
  const childSeen = new Map()
  const edgeStatusByNode = new Map()
  const nodeStaleInputs = new Map()
  const nodeUnknownInputs = new Map()
  const nodeDeletedInputs = new Map()
  const nodeDanglingInputs = new Map()
  const nodeRestoredInputs = new Map()
  const nodeOrder = []
  const tombstones = new Map()
  const generations = new Map()
  const restorationKinds = new Map()
  // EG-14b: live nodes whose dependencies are not known, in declaration order.
  const unresolvedSet = new Set()
  let usesGenerations = false
  // EG-14: live nodes whose version and full dependency list were seen.
  const observedSet = new Set()
  let usesEvidence = false
  let usesLapsed = false

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const {
      scope: nodeScope,
      id,
      version,
      groups: rawGroups,
      state,
      inputs,
      deletedFromVersion,
      tombstoneAt,
      generation: rawGeneration,
      restoration: rawRestoration,
      lineage,
      formerInputs,
      formerGroups,
      evidence: rawEvidence,
    } = n
    if (rawGeneration !== undefined || rawRestoration !== undefined) usesGenerations = true
    if (rawEvidence !== undefined) usesEvidence = true
    if (isTombstoneState(state)) {
      const tombstone = parseTombstone(scope, 'alternatives', {
        nodeScope,
        id,
        version,
        inputs,
        groups: rawGroups,
        deletedFromVersion,
        tombstoneAt,
        generation: rawGeneration,
        lineage,
        formerInputs,
        formerGroups,
        evidence: rawEvidence,
      })
      if (versions.has(id) || rawRestoration !== undefined) throw new Error('invalid node')
      if (tombstone.generation !== 0) generations.set(id, tombstone.generation)
      // A tombstone has no current version, so it can never be grounded as fresh.
      versions.set(id, null)
      nodeGroups.set(id, [])
      children.set(id, [])
      childSeen.set(id, new Set())
      edgeStatusByNode.set(id, new Map())
      nodeStaleInputs.set(id, [])
      nodeUnknownInputs.set(id, [])
      nodeOrder.push(id)
      tombstones.set(id, tombstone)
      continue
    }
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
    const generation = parseGeneration(rawGeneration, 'invalid node')
    const restoration = parseRestoration(rawRestoration, generation)
    if (parseLineage({ lineage, formerInputs, formerGroups }, inputs, rawGroups)) unresolvedSet.add(id)
    const unresolved = unresolvedSet.has(id)
    if (parseEvidence(rawEvidence, { isTombstone: false, version, unresolved, complete }) === 'observed') {
      observedSet.add(id)
    }

    const inputVersionForNode = new Map()
    // Allocated only when an edge names a generation, so 0.1 snapshots pay nothing.
    let inputGenerationForNode = null
    const inputLapsedForNode = new Map()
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
        const {
          id: inpId,
          consumedVersion: rawConsumedVersion,
          consumedGeneration: rawConsumedGeneration,
          lapsed: rawLapsed,
        } = inp
        if (!isNonEmptyCode(inpId) || !isOptionalVersion(rawConsumedVersion)) {
          throw new Error('invalid edge')
        }
        if (rawLapsed !== undefined && typeof rawLapsed !== 'boolean') {
          throw new Error('invalid edge')
        }
        const lapsed = rawLapsed === true
        if (lapsed) usesLapsed = true
        let consumedGeneration = 0
        if (rawConsumedGeneration !== undefined) {
          usesGenerations = true
          consumedGeneration = parseGeneration(rawConsumedGeneration, 'invalid edge')
          if (inputGenerationForNode === null) inputGenerationForNode = new Map()
        }
        if (seenInGroup.has(inpId)) throw new Error('invalid group')
        seenInGroup.add(inpId)

        const consumedVersion = normalizeOptionalVersion(rawConsumedVersion)
        if (inputVersionForNode.has(inpId)) {
          // One node cannot approve the same input at two versions, incarnations, or lapsed states.
          const priorGeneration =
            inputGenerationForNode === null ? 0 : (inputGenerationForNode.get(inpId) ?? 0)
          const priorLapsed = inputLapsedForNode.get(inpId) ?? false
          if (
            inputVersionForNode.get(inpId) !== consumedVersion ||
            priorGeneration !== consumedGeneration ||
            priorLapsed !== lapsed
          ) {
            throw new Error('invalid group')
          }
        } else {
          inputVersionForNode.set(inpId, consumedVersion)
          if (consumedGeneration !== 0) inputGenerationForNode.set(inpId, consumedGeneration)
          if (lapsed) inputLapsedForNode.set(inpId, true)
        }
        normalizedInputs.push({ id: inpId, consumedVersion, consumedGeneration, lapsed })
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
    // Sparse: absent means generation 0 and no restoration label.
    if (generation !== 0) generations.set(id, generation)
    if (restoration !== null) restorationKinds.set(id, restoration)
    nodeOrder.push(id)
  }

  const staleEdges = []
  const unknownVersionEdges = []
  const deletedInputEdges = []
  const danglingReferences = []
  const restoredInputEdges = []

  for (const id of nodeOrder) {
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    for (const g of groups) {
      for (const inp of g.inputs) {
        if (!versions.has(inp.id)) {
          if (!reportDangling) throw new Error('unresolved edge')
          if (!edgeStatuses.has(inp.id)) {
            edgeStatuses.set(inp.id, 'dangling')
            const record = {
              from: inp.id,
              to: id,
              consumedVersion: inp.consumedVersion,
              status: 'dangling',
              resolution: complete ? 'missingNode' : 'unobserved',
            }
            danglingReferences.push(record)
            pushTo(nodeDanglingInputs, id, record)
          }
          continue
        }
        const seenKids = childSeen.get(inp.id)
        if (!seenKids.has(id)) {
          seenKids.add(id)
          children.get(inp.id).push(id)
        }
        if (!edgeStatuses.has(inp.id) && tombstones.has(inp.id)) {
          const tombstone = tombstones.get(inp.id)
          edgeStatuses.set(inp.id, 'deletedInput')
          const record = {
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            deletedFromVersion: tombstone.deletedFromVersion,
            tombstoneAt: tombstone.tombstoneAt,
            status: 'deletedInput',
            confirmed: isConfirmedAbsent(tombstone, complete),
            proposed: false,
          }
          deletedInputEdges.push(record)
          pushTo(nodeDeletedInputs, id, record)
        }
        if (
          usesGenerations &&
          !edgeStatuses.has(inp.id) &&
          (generations.get(inp.id) ?? 0) !== inp.consumedGeneration
        ) {
          // EG-09: approved against another incarnation. Not fresh and not
          // stale: the version strings may even be identical.
          const currentVersion = versions.get(inp.id)
          edgeStatuses.set(inp.id, 'restoredInput')
          const record = {
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            currentVersion,
            consumedGeneration: inp.consumedGeneration,
            currentGeneration: (generations.get(inp.id) ?? 0),
            restoration: (restorationKinds.get(inp.id) ?? null),
            versionMatches: inp.consumedVersion !== null && inp.consumedVersion === currentVersion,
            status: 'restoredInput',
            approvalInvalidated: true,
            proposed: false,
          }
          restoredInputEdges.push(record)
          pushTo(nodeRestoredInputs, id, record)
        }
        if (!edgeStatuses.has(inp.id)) {
          const edge = classifyVersionedEdge(
            inp.id,
            id,
            inp.consumedVersion,
            versions.get(inp.id),
            inp.lapsed,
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

  const { effectiveChanges, usesKinds } = validateChanges(
    scope,
    versions,
    changes,
    complete,
    tombstones,
  )
  const lifecycleAware =
    usesKinds ||
    tombstones.size > 0 ||
    unresolvedSet.size > 0 ||
    reportDangling ||
    lifecycleOptIn ||
    strictApprovals ||
    usesGenerations ||
    usesEvidence ||
    usesLapsed
  const changedIds = effectiveChanges.map((c) => c.id)
  const changedSet = new Set(changedIds)
  // Nodes that no fixed point may take as grounded, whatever their edges say.
  const blockedSet = unresolvedSet.size === 0 ? changedSet : new Set([...changedIds, ...unresolvedSet])

  // EG-08: deletion roots are proposed deletions (change order) then recorded
  // tombstones (declaration order). A proposed deletion is evaluated against the
  // pre-delete snapshot, so its consumers are still attached.
  // EG-09: a tombstone that this call proposes to restore is no longer a
  // deletion root. It is a change root whose consumers must be re-verified.
  const proposedDeletionIds = []
  const deletionById = new Map()
  const restorationById = new Map()
  const visibilityKindById = new Map()
  for (const c of effectiveChanges) {
    if (c.kind === 'delete') {
      proposedDeletionIds.push(c.id)
      deletionById.set(c.id, c)
    } else if (c.kind === 'restore' || c.kind === 'reappear') {
      restorationById.set(c.id, c)
    } else if (c.kind === 'regainVisibility') {
      visibilityKindById.set(c.id, 'regainedVisibility')
    } else if (c.kind === 'loseVisibility') {
      visibilityKindById.set(c.id, 'lostVisibility')
    }
  }
  const deletionRootIds = [...proposedDeletionIds]
  for (const id of tombstones.keys()) {
    if (!restorationById.has(id)) deletionRootIds.push(id)
  }
  const deletedSet = new Set(deletionRootIds)
  if (restorationById.size > 0) {
    const highestConsumed = new Map()
    const visit = (inp) => {
      if (!restorationById.has(inp.id)) return
      if (inp.consumedGeneration > (highestConsumed.get(inp.id) ?? 0)) {
        highestConsumed.set(inp.id, inp.consumedGeneration)
      }
    }
    for (const id of nodeOrder) for (const g of nodeGroups.get(id)) g.inputs.forEach(visit)
    // An approval that a tombstone remembers may be reinstated later, so the
    // new generation has to be above that claim too.
    for (const t of tombstones.values()) forEachFormerEdge(t, visit)
    for (const id of nodeOrder) {
      const seenInputs = new Set()
      for (const g of nodeGroups.get(id)) {
        for (const inp of g.inputs) {
          const restoration = restorationById.get(inp.id)
          if (restoration === undefined || seenInputs.has(inp.id)) continue
          seenInputs.add(inp.id)
          pushTo(nodeRestoredInputs, id, {
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            currentVersion: restoration.to,
            consumedGeneration: inp.consumedGeneration,
            currentGeneration: nextGeneration(
              tombstones.get(inp.id).generation,
              highestConsumed.get(inp.id) ?? 0,
            ),
            restoration: restoration.kind,
            versionMatches: inp.consumedVersion === restoration.to,
            status: 'restoredInput',
            approvalInvalidated: true,
            proposed: true,
          })
        }
      }
    }
  }
  if (proposedDeletionIds.length > 0) {
    for (const id of nodeOrder) {
      const seenInputs = new Set()
      for (const g of nodeGroups.get(id)) {
        for (const inp of g.inputs) {
          const deletion = deletionById.get(inp.id)
          if (deletion === undefined || seenInputs.has(inp.id)) continue
          seenInputs.add(inp.id)
          pushTo(nodeDeletedInputs, id, {
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            deletedFromVersion: deletion.from,
            tombstoneAt: deletion.tombstoneAt,
            status: 'deletedInput',
            confirmed: true,
            proposed: true,
          })
        }
      }
    }
  }

  const groundingByNode = lifecycleAware ? new Map() : null
  const localLfp = computeLocalLfp(
    nodeOrder,
    nodeGroups,
    versions,
    edgeStatusByNode,
    blockedSet,
    groundingByNode,
  )
  const localGfp = computeLocalGfp(
    nodeOrder,
    nodeGroups,
    versions,
    edgeStatusByNode,
    blockedSet,
  )

  const unresolvedCycleSet = new Set()
  const unresolvedCycleNodes = []
  for (const id of nodeOrder) {
    if (localGfp.has(id) && !localLfp.has(id)) {
      unresolvedCycleSet.add(id)
      unresolvedCycleNodes.push(id)
    }
  }

  // EG-14: what was observed about a node ends with a change to it.
  let observedNow = observedSet
  if (!complete && observedSet.size > 0 && changedIds.length > 0) {
    observedNow = new Set(observedSet)
    for (const id of changedIds) observedNow.delete(id)
  }
  // On an incomplete manifest only observed nodes can be certified, and only by a
  // derivation in which every node is observed. The rest of `localLfp` holds if
  // nothing unseen contradicts it, which is not a certificate.
  let demonstrablyFreshSet = localLfp
  let certifiedGrounding = groundingByNode
  if (!complete) {
    demonstrablyFreshSet = new Set()
    if (observedNow.size > 0) {
      certifiedGrounding = new Map()
      demonstrablyFreshSet = computeLocalLfp(
        nodeOrder,
        nodeGroups,
        versions,
        edgeStatusByNode,
        new Set(nodeOrder.filter((id) => !observedNow.has(id))),
        certifiedGrounding,
      )
    }
  }
  const affectedSet = new Set()

  if (complete) {
    for (const id of nodeOrder) {
      if (!demonstrablyFreshSet.has(id) && (!tombstones.has(id) || restorationById.has(id))) {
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
      // A certified node stands on another alternative: what happened to one of
      // its inputs neither affects it nor passes through it.
      if (affectedSet.has(id) || demonstrablyFreshSet.has(id)) continue
      if (
        nodeStaleInputs.get(id).length > 0 ||
        nodeUnknownInputs.get(id).length > 0 ||
        unresolvedCycleSet.has(id) ||
        unresolvedSet.has(id) ||
        listOf(nodeRestoredInputs, id).length > 0 ||
        listOf(nodeDeletedInputs, id).length > 0 ||
        listOf(nodeDanglingInputs, id).length > 0
      ) {
        affectedSet.add(id)
        disturbQueue.push(id)
      }
    }
    for (let i = 0; i < disturbQueue.length; i++) {
      const u = disturbQueue[i]
      for (const next of children.get(u)) {
        if (affectedSet.has(next) || demonstrablyFreshSet.has(next)) continue
        affectedSet.add(next)
        disturbQueue.push(next)
      }
    }
  }

  // Precompute each affected node's unsatisfied groups and causal inputs before
  // pulling tombstones into `affectedSet` or building witnesses, so a disturbed
  // edge in a satisfied `any-of` group never hijacks `via`, `origin`, or
  // `deletedUpstream`.
  const unsatisfiedGroupsByNode = new Map()
  const causalInputsByNode = new Map()
  for (const id of affectedSet) {
    const groups = nodeGroups.get(id)
    const edgeStatuses = edgeStatusByNode.get(id)
    const unsat = []
    const causal = new Set()
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (!isGroupSatisfied(g, edgeStatuses, demonstrablyFreshSet)) {
        unsat.push(gi)
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) !== 'fresh' || !demonstrablyFreshSet.has(inp.id)) {
            causal.add(inp.id)
          }
        }
      }
    }
    // On an incomplete manifest, an unobserved node whose groups are all
    // satisfied by observed fresh inputs is still disturbed because its full
    // dependency list was not observed; any non-satisfied input can explain it.
    if (
      unsat.length === 0 &&
      !complete &&
      !observedNow.has(id) &&
      !changedSet.has(id) &&
      !deletedSet.has(id) &&
      !unresolvedSet.has(id) &&
      versions.get(id) !== null
    ) {
      for (const g of groups) {
        for (const inp of g.inputs) {
          if (edgeStatuses.get(inp.id) !== 'fresh' || !demonstrablyFreshSet.has(inp.id)) {
            causal.add(inp.id)
          }
        }
      }
    }
    unsatisfiedGroupsByNode.set(id, unsat)
    causalInputsByNode.set(id, causal)
  }

  // EG-08: a recorded tombstone is listed only as the root of an affected
  // consumer's witness (when it belongs to a causal input of that consumer).
  // Once every consumer is preserved or has dropped the reference, the
  // tombstone is history: it stays in `tombstones`, not `affected`.
  for (const id of tombstones.keys()) {
    if (affectedSet.has(id)) continue
    for (const child of children.get(id)) {
      if (affectedSet.has(child) && causalInputsByNode.get(child).has(id)) {
        affectedSet.add(id)
        unsatisfiedGroupsByNode.set(id, [])
        causalInputsByNode.set(id, new Set())
        break
      }
    }
  }

  // Only a complete manifest, or a removal with its own evidence, can prove a
  // prerequisite absent. Computed before witness traversal so every
  // `provenInvalid` entry traces `via` through `provenInvalid` predecessors.
  let provenInvalidSet = new Set()
  if (complete && lifecycleAware) {
    provenInvalidSet = computeProvenInvalid(nodeOrder, nodeGroups, edgeStatusByNode, deletedSet, null)
  } else if (!complete) {
    const confirmedSet = new Set(
      deletionRootIds.filter((id) => deletionById.has(id) || isConfirmedAbsent(tombstones.get(id), complete)),
    )
    if (confirmedSet.size > 0) {
      provenInvalidSet = computeProvenInvalid(nodeOrder, nodeGroups, edgeStatusByNode, confirmedSet, observedNow)
    }
  }

  // Build deterministic affected ordering and shortest witness `via` forest within affectedSet.
  // Every seed starts a tree with `via: null` and an optional `origin` describing the triggering edge.
  const parent = new Map()
  const originMap = new Map()
  const orderedAffected = []

  function bfsOverAffected(seedList, { allowed = null } = {}) {
    const start = orderedAffected.length
    for (const { id, origin } of seedList) {
      if (!affectedSet.has(id) || parent.has(id)) continue
      if (allowed !== null && !allowed.has(id)) continue
      parent.set(id, null)
      originMap.set(id, origin)
      orderedAffected.push(id)
    }
    for (let i = start; i < orderedAffected.length; i++) {
      const u = orderedAffected[i]
      const uProven = provenInvalidSet.has(u)
      for (const next of children.get(u)) {
        if (!affectedSet.has(next) || parent.has(next)) continue
        if (allowed !== null && !allowed.has(next)) continue
        if (provenInvalidSet.has(next) && !uProven) continue
        if (!causalInputsByNode.get(next).has(u)) continue
        parent.set(next, u)
        originMap.set(next, null)
        orderedAffected.push(next)
      }
    }
  }

  // EG-08 phase A: deleted nodes root everything they can causally explain,
  // before any update or snapshot seed, so those witnesses terminate at the
  // deleted node. The edge guard above ensures an unconfirmed tombstone never
  // claims a provenInvalid node ahead of a confirmed removal.
  bfsOverAffected(deletionRootIds.map((id) => ({ id, origin: null })))
  const deletionReached = new Set(orderedAffected)

  // Phase A2: on a complete manifest, direct causal dangling-reference
  // consumers claim any remaining provenInvalid nodes before non-invalidating
  // updates or snapshot seeds can claim them.
  if (complete && provenInvalidSet.size > 0) {
    const danglingProvenSeeds = []
    for (const id of nodeOrder) {
      if (!provenInvalidSet.has(id) || parent.has(id)) continue
      const causal = causalInputsByNode.get(id)
      const firstDangling = listOf(nodeDanglingInputs, id).find((e) => causal.has(e.from))
      if (firstDangling !== undefined) {
        danglingProvenSeeds.push({
          id,
          origin: { kind: 'danglingReference', from: firstDangling.from },
        })
      }
    }
    if (danglingProvenSeeds.length > 0) {
      bfsOverAffected(danglingProvenSeeds, { allowed: provenInvalidSet })
    }
  }

  const initialSeeds = []
  for (const id of changedIds) {
    initialSeeds.push({ id, origin: null })
  }
  for (const id of nodeOrder) {
    if (!affectedSet.has(id) || changedSet.has(id) || parent.has(id)) continue
    const causal = causalInputsByNode.get(id)
    const firstDangling = listOf(nodeDanglingInputs, id).find((e) => causal.has(e.from))
    const firstRestored = listOf(nodeRestoredInputs, id).find((e) => !e.proposed && causal.has(e.from))
    const firstStale = nodeStaleInputs.get(id).find((e) => causal.has(e.from))
    const firstUnknown = nodeUnknownInputs.get(id).find((e) => causal.has(e.from))
    if (firstDangling !== undefined) {
      initialSeeds.push({
        id,
        origin: { kind: 'danglingReference', from: firstDangling.from },
      })
    } else if (firstRestored !== undefined) {
      initialSeeds.push({
        id,
        origin: { kind: 'restoredInput', from: firstRestored.from },
      })
    } else if (firstStale !== undefined) {
      initialSeeds.push({ id, origin: { kind: 'staleEdge', from: firstStale.from } })
    } else if (firstUnknown !== undefined) {
      initialSeeds.push({
        id,
        origin: { kind: 'unknownVersionEdge', from: firstUnknown.from },
      })
    } else if (unresolvedSet.has(id)) {
      // No edge triggers this. What the node depends on is not known.
      initialSeeds.push({ id, origin: null })
    }
  }
  bfsOverAffected(initialSeeds)

  // Seed any remaining affected nodes (e.g., pure unresolved cycles without
  // external roots). Find source SCCs of the remaining causal subgraph
  // iteratively (Kosaraju, O(V + E), no recursion) so true cycle members are
  // always seeded before nodes downstream of the cycle.
  const remaining = []
  const orderIndex = new Map()
  for (let i = 0; i < nodeOrder.length; i++) {
    const id = nodeOrder[i]
    if (affectedSet.has(id) && !parent.has(id)) {
      orderIndex.set(id, i)
      remaining.push(id)
    }
  }
  if (remaining.length > 0) {
    const remSet = new Set(remaining)
    const fwd = new Map()
    const rev = new Map()
    for (const id of remaining) {
      fwd.set(id, [])
      rev.set(id, [])
    }
    for (const v of remaining) {
      const causal = causalInputsByNode.get(v)
      for (const u of causal) {
        if (!remSet.has(u)) continue
        fwd.get(u).push(v)
        rev.get(v).push(u)
      }
    }
    const visited = new Set()
    const finishOrder = []
    for (const start of remaining) {
      if (visited.has(start)) continue
      visited.add(start)
      const stack = [[start, 0]]
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]
        const list = fwd.get(frame[0])
        if (frame[1] < list.length) {
          const next = list[frame[1]++]
          if (!visited.has(next)) {
            visited.add(next)
            stack.push([next, 0])
          }
        } else {
          stack.pop()
          finishOrder.push(frame[0])
        }
      }
    }
    const compId = new Map()
    const comps = []
    for (let i = finishOrder.length - 1; i >= 0; i--) {
      const start = finishOrder[i]
      if (compId.has(start)) continue
      const cid = comps.length
      const members = []
      const stack = [start]
      compId.set(start, cid)
      while (stack.length > 0) {
        const cur = stack.pop()
        members.push(cur)
        for (const prev of rev.get(cur)) {
          if (!compId.has(prev)) {
            compId.set(prev, cid)
            stack.push(prev)
          }
        }
      }
      comps.push(members)
    }
    const sourceSeeds = []
    for (let cid = 0; cid < comps.length; cid++) {
      const members = comps[cid]
      let isSource = true
      for (const v of members) {
        for (const u of rev.get(v)) {
          if (compId.get(u) !== cid) {
            isSource = false
            break
          }
        }
        if (!isSource) break
      }
      if (!isSource) continue
      let seedId = members[0]
      for (let i = 1; i < members.length; i++) {
        if (orderIndex.get(members[i]) < orderIndex.get(seedId)) seedId = members[i]
      }
      const memberSet = new Set(members)
      const causal = causalInputsByNode.get(seedId)
      const groups = nodeGroups.get(seedId)
      let cycleFrom = null
      let fallbackFrom = null
      for (const g of groups) {
        for (const inp of g.inputs) {
          if (!causal.has(inp.id)) continue
          if (fallbackFrom === null) fallbackFrom = inp.id
          if (memberSet.has(inp.id)) {
            cycleFrom = inp.id
            break
          }
        }
        if (cycleFrom !== null) break
      }
      const chosen = cycleFrom ?? fallbackFrom
      sourceSeeds.push({
        id: seedId,
        origin: chosen !== null ? { kind: 'unresolvedCycle', from: chosen } : null,
      })
    }
    sourceSeeds.sort((a, b) => orderIndex.get(a.id) - orderIndex.get(b.id))
    for (const seed of sourceSeeds) {
      bfsOverAffected([seed])
    }
  }

  const affected = orderedAffected.map((id) => {
    const unsatisfiedGroups = unsatisfiedGroupsByNode.get(id)
    const causal = causalInputsByNode.get(id)
    const reasons = []
    const isDeleted = deletedSet.has(id)
    let hasDeletedInput = false
    for (const record of listOf(nodeDeletedInputs, id)) {
      if (deletedSet.has(record.from) && causal.has(record.from)) hasDeletedInput = true
    }
    const hasAnyRestoredInput = listOf(nodeRestoredInputs, id).length > 0
    const hasAnyLapsedInput = nodeStaleInputs.get(id).some((e) => e.lapsed === true)
    const hasCausalRestoredInput = listOf(nodeRestoredInputs, id).some((e) => causal.has(e.from))
    const hasCausalDangling = listOf(nodeDanglingInputs, id).some((e) => causal.has(e.from))
    const hasCausalStale = nodeStaleInputs.get(id).some((e) => causal.has(e.from))
    const hasCausalUnknown = nodeUnknownInputs.get(id).some((e) => causal.has(e.from))
    if (isDeleted) reasons.push('deletedNode')
    if (hasDeletedInput) reasons.push('deletedInput')
    if (hasCausalDangling) reasons.push('danglingReference')
    if (deletionReached.has(id) && !isDeleted && !hasDeletedInput) {
      reasons.push('deletedUpstream')
    }
    if (restorationById.has(id)) reasons.push('restoredNode')
    if (unresolvedSet.has(id)) reasons.push('unresolvedLineage')
    if (hasCausalRestoredInput) reasons.push('restoredInput')
    if (visibilityKindById.has(id)) reasons.push(visibilityKindById.get(id))
    if (changedSet.has(id)) reasons.push('proposedChange')
    if (hasCausalStale) reasons.push('staleEdge')
    if (hasCausalUnknown) reasons.push('unknownVersionEdge')
    if (unresolvedCycleSet.has(id)) reasons.push('unresolvedCycle')
    if (unsatisfiedGroups.length > 0) reasons.push('unsatisfiedGroup')
    if (!complete && localLfp.has(id)) reasons.push('incompleteCoverage')

    const origin = originMap.get(id)
    const provenInvalid = provenInvalidSet.has(id)
    const entry = {
      id,
      via: parent.get(id),
      origin: origin ? { ...origin } : null,
      assessment: provenInvalid ? 'provenInvalid' : 'possibleImpact',
      provenInvalid,
      reasons,
      unsatisfiedGroups,
    }
    // EG-09 / EG-OPUS-02: the approval of at least one direct input no longer stands.
    if (lifecycleAware) entry.approvalInvalidated = hasAnyRestoredInput || hasAnyLapsedInput
    return entry
  })

  const preserved = []
  if (demonstrablyFreshSet.size > 0) {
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

  if (!lifecycleAware) {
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

  const result = {
    complete,
    cycleSemantics: 'least-fixed-point-grounding',
    staleEdges: staleEdges.map((e) => ({ ...e })),
    unknownVersionEdges: unknownVersionEdges.map((e) => ({ ...e })),
    deletedInputEdges: deletedInputEdges.map((e) => ({ ...e })),
    danglingReferences: danglingReferences.map((e) => ({ ...e })),
    restoredInputEdges: restoredInputEdges.map((e) => ({ ...e })),
    tombstones: [...tombstones.values()].map((t) => tombstoneRecord(t, complete)),
    affected,
    preserved,
    fresh,
    unresolvedCycleNodes,
    // EG-10: every declared node is in exactly one of `fresh`,
    // `possibleImpactNodes`, `provenInvalidNodes`, `uncertifiedNodes`.
    provenInvalidNodes: nodeOrder.filter((id) => provenInvalidSet.has(id)),
    possibleImpactNodes: nodeOrder.filter(
      (id) =>
        !provenInvalidSet.has(id) &&
        !demonstrablyFreshSet.has(id) &&
        (affectedSet.has(id) || tombstones.has(id)),
    ),
    uncertifiedNodes: nodeOrder.filter(
      (id) =>
        !provenInvalidSet.has(id) &&
        !demonstrablyFreshSet.has(id) &&
        !affectedSet.has(id) &&
        !tombstones.has(id),
    ),
    grounding: fresh.map((id) => ({ id, ...certifiedGrounding.get(id) })),
  }
  if (unresolvedSet.size > 0) result.unresolvedLineageNodes = [...unresolvedSet]
  return result
}
