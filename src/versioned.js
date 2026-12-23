// EG-05: Versioned edges and pre-change snapshot validation.
// Distinguishes stale edges (observed version mismatch) from unknownVersion edges
// (absent consumed or current version), explains snapshot issues before propagating
// proposed changes, and marks all affected items as possibleImpact (never proven invalid).
// EG-08: Tombstones and deletions are reported separately from stale and unknown
// edges. Only a confirmed absent prerequisite can make an entry provenInvalid.

import {
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  isTombstoneState,
  normalizeOptionalVersion,
  parseTombstone,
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
  lifecycle = null,
) {
  const parent = new Map()
  const originMap = new Map()
  const queue = []
  const changeRootSet = new Set(changeRootIds)
  const reachedTransitively = new Set()
  let head = 0

  function drain() {
    for (; head < queue.length; head++) {
      const id = queue[head]
      for (const next of children.get(id)) {
        reachedTransitively.add(next)
        if (parent.has(next)) continue
        parent.set(next, id)
        originMap.set(next, null)
        queue.push(next)
      }
    }
  }

  // EG-08 phase 1: deleted nodes root their whole downstream closure first, so
  // every witness that a deletion can explain terminates at the deleted node.
  let deletionReached = null
  if (lifecycle !== null) {
    for (const id of lifecycle.deletionRootIds) {
      if (parent.has(id)) continue
      parent.set(id, null)
      originMap.set(id, null)
      queue.push(id)
    }
    drain()
    deletionReached = new Set(queue)
  }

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
    const danglingList = lifecycle === null ? null : lifecycle.nodeDanglingInputs.get(id)
    if (danglingList !== null && danglingList.length > 0) {
      parent.set(id, null)
      originMap.set(id, { kind: 'danglingReference', from: danglingList[0].from })
      queue.push(id)
    } else if (staleList.length > 0) {
      parent.set(id, null)
      originMap.set(id, { kind: 'staleEdge', from: staleList[0].from })
      queue.push(id)
    } else if (unknownList.length > 0) {
      parent.set(id, null)
      originMap.set(id, { kind: 'unknownVersionEdge', from: unknownList[0].from })
      queue.push(id)
    }
  }

  drain()

  if (lifecycle === null) {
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

  // A prerequisite is confirmed absent when it is deleted, or missing from a
  // complete manifest. Every input is mandatory here, so the proof is plain
  // downstream reachability from those nodes. An incomplete manifest proves nothing.
  const provenInvalidSet = new Set()
  if (lifecycle.complete) {
    for (const id of deletionReached) provenInvalidSet.add(id)
    const missingQueue = []
    for (const id of nodeOrder) {
      if (lifecycle.nodeDanglingInputs.get(id).length === 0 || provenInvalidSet.has(id)) continue
      provenInvalidSet.add(id)
      missingQueue.push(id)
    }
    for (let i = 0; i < missingQueue.length; i++) {
      for (const next of children.get(missingQueue[i])) {
        if (provenInvalidSet.has(next)) continue
        provenInvalidSet.add(next)
        missingQueue.push(next)
      }
    }
  }

  return queue.map((id) => {
    const staleInputs = nodeStaleInputs.get(id).map((e) => ({ ...e }))
    const unknownVersionInputs = nodeUnknownInputs.get(id).map((e) => ({ ...e }))
    const deletedInputs = lifecycle.nodeDeletedInputs.get(id).map((e) => ({ ...e }))
    const danglingInputs = lifecycle.nodeDanglingInputs.get(id).map((e) => ({ ...e }))
    const isDeleted = lifecycle.deletedSet.has(id)
    const causes = []
    if (isDeleted) causes.push('deletedNode')
    if (deletedInputs.length > 0) causes.push('deletedInput')
    if (danglingInputs.length > 0) causes.push('danglingReference')
    if (staleInputs.length > 0) causes.push('staleEdge')
    if (unknownVersionInputs.length > 0) causes.push('unknownVersionEdge')
    if (changeRootSet.has(id) || lifecycle.proposedDeletionSet.has(id)) {
      causes.push('proposedChange')
    }
    if (deletionReached.has(id) && !isDeleted && deletedInputs.length === 0) {
      causes.push('deletedUpstream')
    }
    if (reachedTransitively.has(id)) causes.push('transitive')

    const origin = originMap.get(id)
    const provenInvalid = provenInvalidSet.has(id)
    return {
      id,
      via: parent.get(id),
      origin: origin ? { ...origin } : null,
      assessment: provenInvalid ? 'provenInvalid' : 'possibleImpact',
      provenInvalid,
      causes,
      staleInputs,
      unknownVersionInputs,
      deletedInputs,
      danglingInputs,
    }
  })
}

export function validateSnapshot(graph, changes = []) {
  const { scope, nodes, complete, reportDangling, lifecycleOptIn } = validateGraphShell(
    graph,
    changes,
    'invalid change',
  )
  const versions = new Map()
  const children = new Map()
  const normalizedInputsByNode = new Map()
  const nodeStaleInputs = new Map()
  const nodeUnknownInputs = new Map()
  const nodeOrder = []
  const tombstones = new Map()

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const {
      scope: nodeScope,
      id,
      version,
      inputs: rawInputs,
      state,
      groups,
      deletedFromVersion,
      tombstoneAt,
    } = n
    if (isTombstoneState(state)) {
      const tombstone = parseTombstone(scope, {
        nodeScope,
        id,
        version,
        inputs: rawInputs,
        groups,
        deletedFromVersion,
        tombstoneAt,
      })
      if (versions.has(id)) throw new Error('invalid node')
      versions.set(id, null)
      children.set(id, [])
      normalizedInputsByNode.set(id, [])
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
  const deletedInputEdges = []
  const danglingReferences = []
  const nodeDeletedInputs = new Map()
  const nodeDanglingInputs = new Map()
  for (const id of nodeOrder) {
    nodeDeletedInputs.set(id, [])
    nodeDanglingInputs.set(id, [])
  }

  for (const id of nodeOrder) {
    for (const inp of normalizedInputsByNode.get(id)) {
      if (!children.has(inp.id)) {
        if (!reportDangling) throw new Error('unresolved edge')
        // EG-08: a reference to an undeclared node is neither stale nor an unknown
        // version. A complete manifest proves the node is missing; an incomplete
        // one only says it was not observed.
        const record = {
          from: inp.id,
          to: id,
          consumedVersion: inp.consumedVersion,
          status: 'dangling',
          resolution: complete ? 'missingNode' : 'unobserved',
        }
        danglingReferences.push(record)
        nodeDanglingInputs.get(id).push(record)
        continue
      }
      children.get(inp.id).push(id)

      const tombstone = tombstones.get(inp.id)
      if (tombstone !== undefined) {
        const record = {
          from: inp.id,
          to: id,
          consumedVersion: inp.consumedVersion,
          deletedFromVersion: tombstone.deletedFromVersion,
          tombstoneAt: tombstone.tombstoneAt,
          status: 'deletedInput',
          confirmed: complete,
          proposed: false,
        }
        deletedInputEdges.push(record)
        nodeDeletedInputs.get(id).push(record)
        continue
      }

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
  const { effectiveChanges: proposedChanges, usesKinds } = validateChanges(
    scope,
    versions,
    changes,
    complete,
  )
  const lifecycleAware = usesKinds || tombstones.size > 0 || reportDangling || lifecycleOptIn

  if (!lifecycleAware) {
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

  // EG-08 lifecycle-aware evaluation.
  const tombstoneIds = [...tombstones.keys()]
  const tombstoneSet = new Set(tombstoneIds)
  // A recorded tombstone that nothing references any more is history, not a
  // root: it stays in `tombstones` but is not listed as affected.
  const tombstoneRootIds = tombstoneIds.filter((id) => children.get(id).length > 0)

  // Phase 1: the snapshot as recorded. Tombstones root the witnesses of their
  // former consumers.
  const snapshotImpact = propagateVersionedImpact(
    nodeOrder,
    children,
    nodeStaleInputs,
    nodeUnknownInputs,
    [],
    {
      complete,
      deletionRootIds: tombstoneRootIds,
      deletedSet: tombstoneSet,
      proposedDeletionSet: new Set(),
      nodeDeletedInputs,
      nodeDanglingInputs,
    },
  )

  // Phase 2: proposed changes. A proposed deletion is evaluated against the
  // pre-delete snapshot: its outgoing edges still exist, so every consumer is
  // reached and labelled before the node would be removed.
  const proposedDeletions = proposedChanges.filter((c) => c.kind === 'delete')
  const proposedDeletionSet = new Set(proposedDeletions.map((c) => c.id))
  const deletedSet = new Set([...proposedDeletionSet, ...tombstoneSet])
  let affectedDeletedInputs = nodeDeletedInputs
  if (proposedDeletions.length > 0) {
    affectedDeletedInputs = new Map()
    const deletionById = new Map(proposedDeletions.map((c) => [c.id, c]))
    for (const id of nodeOrder) {
      const list = []
      for (const inp of normalizedInputsByNode.get(id)) {
        const deletion = deletionById.get(inp.id)
        if (deletion !== undefined) {
          list.push({
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            deletedFromVersion: deletion.from,
            tombstoneAt: deletion.tombstoneAt,
            status: 'deletedInput',
            confirmed: true,
            proposed: true,
          })
        } else if (tombstoneSet.has(inp.id)) {
          const recorded = nodeDeletedInputs.get(id)
          for (const record of recorded) {
            if (record.from === inp.id) list.push(record)
          }
        }
      }
      affectedDeletedInputs.set(id, list)
    }
  }
  const affected = propagateVersionedImpact(
    nodeOrder,
    children,
    nodeStaleInputs,
    nodeUnknownInputs,
    proposedChanges.filter((c) => c.kind !== 'delete').map((c) => c.id),
    {
      complete,
      deletionRootIds: [...proposedDeletionSet, ...tombstoneRootIds],
      deletedSet,
      proposedDeletionSet,
      nodeDeletedInputs: affectedDeletedInputs,
      nodeDanglingInputs,
    },
  )

  return {
    complete,
    hasStaleEdges: staleEdges.length > 0,
    hasUnknownVersions: unknownVersionEdges.length > 0,
    hasDeletedInputs: deletedInputEdges.length > 0,
    hasDanglingReferences: danglingReferences.length > 0,
    staleEdges: staleEdges.map((e) => ({ ...e })),
    unknownVersionEdges: unknownVersionEdges.map((e) => ({ ...e })),
    deletedInputEdges: deletedInputEdges.map((e) => ({ ...e })),
    danglingReferences: danglingReferences.map((e) => ({ ...e })),
    tombstones: tombstoneIds.map((id) => ({
      id,
      deletedFromVersion: tombstones.get(id).deletedFromVersion,
      tombstoneAt: tombstones.get(id).tombstoneAt,
      confirmed: complete,
    })),
    snapshotImpact,
    proposedChanges,
    affected,
  }
}
