// EG-05: Versioned edges and pre-change snapshot validation.
// Distinguishes stale edges (observed version mismatch) from unknownVersion edges
// (absent consumed or current version), explains snapshot issues before propagating
// proposed changes, and marks all affected items as possibleImpact (never proven invalid).
// EG-08: Tombstones and deletions are reported separately from stale and unknown
// edges. Only a confirmed absent prerequisite can make an entry provenInvalid.

// EG-09: An edge approved against an earlier incarnation of its input is
// reported as `restoredInput`. Its approval is invalid even when the version
// strings match, until the consumer is explicitly re-verified.

import { tombstoneRecord } from './alternatives.js'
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

function listOf(map, id) {
  return map.get(id) ?? EMPTY
}

function pushTo(map, id, record) {
  const list = map.get(id)
  if (list === undefined) map.set(id, [record])
  else list.push(record)
}

function withoutChanged(observedSet, changedIds) {
  if (observedSet.size === 0 || changedIds.length === 0) return observedSet
  const out = new Set(observedSet)
  for (const id of changedIds) out.delete(id)
  return out
}

function classifyEdge(from, to, consumedVersion, currentVersion, lapsed = false) {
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

  function bfs(seeds, { allowed = null } = {}) {
    const start = queue.length
    for (const { id, origin } of seeds) {
      if (parent.has(id)) continue
      if (allowed !== null && !allowed.has(id)) continue
      parent.set(id, null)
      originMap.set(id, origin)
      queue.push(id)
    }
    for (let i = start; i < queue.length; i++) {
      const id = queue[i]
      const idProven = provenInvalidSet !== null && provenInvalidSet.has(id)
      for (const next of children.get(id)) {
        reachedTransitively.add(next)
        if (parent.has(next)) continue
        if (allowed !== null && !allowed.has(next)) continue
        if (provenInvalidSet !== null && provenInvalidSet.has(next) && !idProven) continue
        parent.set(next, id)
        originMap.set(next, null)
        queue.push(next)
      }
    }
  }

  // Compute provenInvalidSet before building the `via` forest so every
  // provenInvalid entry traces `via` through provenInvalid predecessors.
  let provenInvalidSet = null
  let deletionReached = null
  if (lifecycle !== null) {
    provenInvalidSet = new Set()
    if (!lifecycle.complete) {
      const provenQueue = [...lifecycle.confirmedRootIds]
      for (const id of provenQueue) provenInvalidSet.add(id)
      for (let i = 0; i < provenQueue.length; i++) {
        for (const next of children.get(provenQueue[i])) {
          if (provenInvalidSet.has(next) || !lifecycle.observedSet.has(next)) continue
          provenInvalidSet.add(next)
          provenQueue.push(next)
        }
      }
    } else {
      const provenQueue = []
      for (const id of lifecycle.deletionRootIds) {
        if (provenInvalidSet.has(id)) continue
        provenInvalidSet.add(id)
        provenQueue.push(id)
      }
      for (const id of nodeOrder) {
        if (listOf(lifecycle.nodeDanglingInputs, id).length === 0 || provenInvalidSet.has(id)) continue
        provenInvalidSet.add(id)
        provenQueue.push(id)
      }
      for (let i = 0; i < provenQueue.length; i++) {
        for (const next of children.get(provenQueue[i])) {
          if (provenInvalidSet.has(next)) continue
          provenInvalidSet.add(next)
          provenQueue.push(next)
        }
      }
    }

    // EG-08 phase 1: deleted nodes root their downstream closure first. The
    // edge guard above ensures an unconfirmed tombstone never claims a
    // provenInvalid node ahead of a confirmed removal.
    bfs(lifecycle.deletionRootIds.map((id) => ({ id, origin: null })))
    deletionReached = new Set(queue)

    // Phase 1b: on a complete manifest, direct dangling-reference consumers
    // claim remaining provenInvalid nodes before non-invalidating updates.
    if (lifecycle.complete && provenInvalidSet.size > 0) {
      const danglingProvenSeeds = []
      for (const id of nodeOrder) {
        if (!provenInvalidSet.has(id) || parent.has(id)) continue
        const danglingList = listOf(lifecycle.nodeDanglingInputs, id)
        if (danglingList.length > 0) {
          danglingProvenSeeds.push({
            id,
            origin: { kind: 'danglingReference', from: danglingList[0].from },
          })
        }
      }
      if (danglingProvenSeeds.length > 0) {
        bfs(danglingProvenSeeds, { allowed: provenInvalidSet })
      }
    }
  }

  const phaseBSeeds = []
  for (const id of changeRootIds) {
    if (!parent.has(id)) phaseBSeeds.push({ id, origin: null })
  }

  for (const id of nodeOrder) {
    if (parent.has(id)) continue
    const staleList = nodeStaleInputs.get(id)
    const unknownList = nodeUnknownInputs.get(id)
    const danglingList = lifecycle === null ? null : listOf(lifecycle.nodeDanglingInputs, id)
    const restoredList = lifecycle === null ? null : listOf(lifecycle.nodeRestoredInputs, id)
    if (danglingList !== null && danglingList.length > 0) {
      phaseBSeeds.push({ id, origin: { kind: 'danglingReference', from: danglingList[0].from } })
    } else if (restoredList !== null && restoredList.length > 0 && !restoredList[0].proposed) {
      // A recorded restoration seeds its consumer. A proposed one is reached
      // from the restored node, which is itself a change root.
      phaseBSeeds.push({ id, origin: { kind: 'restoredInput', from: restoredList[0].from } })
    } else if (staleList.length > 0) {
      phaseBSeeds.push({ id, origin: { kind: 'staleEdge', from: staleList[0].from } })
    } else if (unknownList.length > 0) {
      phaseBSeeds.push({ id, origin: { kind: 'unknownVersionEdge', from: unknownList[0].from } })
    } else if (lifecycle !== null && lifecycle.unresolvedSet.has(id)) {
      // EG-14b: no edge triggers this. What the node depends on is not known.
      phaseBSeeds.push({ id, origin: null })
    }
  }

  bfs(phaseBSeeds)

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

  return queue.map((id) => {
    const staleInputs = nodeStaleInputs.get(id).map((e) => ({ ...e }))
    const unknownVersionInputs = nodeUnknownInputs.get(id).map((e) => ({ ...e }))
    const deletedInputs = listOf(lifecycle.nodeDeletedInputs, id).map((e) => ({ ...e }))
    const danglingInputs = listOf(lifecycle.nodeDanglingInputs, id).map((e) => ({ ...e }))
    const restoredInputs = listOf(lifecycle.nodeRestoredInputs, id).map((e) => ({ ...e }))
    const isDeleted = lifecycle.deletedSet.has(id)
    const causes = []
    if (isDeleted) causes.push('deletedNode')
    if (deletedInputs.length > 0) causes.push('deletedInput')
    if (danglingInputs.length > 0) causes.push('danglingReference')
    if (lifecycle.rootCause.has(id)) causes.push(lifecycle.rootCause.get(id))
    if (lifecycle.unresolvedSet.has(id)) causes.push('unresolvedLineage')
    if (restoredInputs.length > 0) causes.push('restoredInput')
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
      restoredInputs,
      // EG-09 / EG-OPUS-02: the approval of at least one direct input no longer stands.
      approvalInvalidated: restoredInputs.length > 0 || staleInputs.some((e) => e.lapsed === true),
    }
  })
}

export function validateSnapshot(graph, changes = []) {
  const { scope, nodes, complete, reportDangling, lifecycleOptIn, strictApprovals } = validateGraphShell(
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
      inputs: rawInputs,
      state,
      groups,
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
      const tombstone = parseTombstone(scope, 'versioned', {
        nodeScope,
        id,
        version,
        inputs: rawInputs,
        groups,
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
    const generation = parseGeneration(rawGeneration, 'invalid node')
    const restoration = parseRestoration(rawRestoration, generation)
    if (parseLineage({ lineage, formerInputs, formerGroups }, rawInputs, groups)) unresolvedSet.add(id)
    const unresolved = unresolvedSet.has(id)
    if (parseEvidence(rawEvidence, { isTombstone: false, version, unresolved, complete }) === 'observed') {
      observedSet.add(id)
    }

    const seenInputs = new Set()
    const normalizedInputs = []
    for (let j = 0; j < rawInputs.length; j++) {
      const inp = rawInputs[j]
      if (!isRecord(inp)) throw new Error('invalid edge')
      const { id: inpId, consumedVersion, consumedGeneration: rawConsumedGeneration, lapsed: rawLapsed } = inp
      if (!isNonEmptyCode(inpId) || !isOptionalVersion(consumedVersion)) {
        throw new Error('invalid edge')
      }
      if (rawLapsed !== undefined && typeof rawLapsed !== 'boolean') {
        throw new Error('invalid edge')
      }
      const lapsed = rawLapsed === true
      if (lapsed) usesLapsed = true
      if (rawConsumedGeneration !== undefined) usesGenerations = true
      const consumedGeneration = parseGeneration(rawConsumedGeneration, 'invalid edge')
      if (seenInputs.has(inpId)) throw new Error('invalid node')
      seenInputs.add(inpId)
      normalizedInputs.push({
        id: inpId,
        consumedVersion: normalizeOptionalVersion(consumedVersion),
        consumedGeneration,
        lapsed,
      })
    }
    // Sparse: absent means generation 0 and no restoration label.
    if (generation !== 0) generations.set(id, generation)
    if (restoration !== null) restorationKinds.set(id, restoration)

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
  const restoredInputEdges = []
  // Sparse: only nodes that have such an edge get an entry, so a 0.1 snapshot
  // pays nothing for them.
  const nodeDeletedInputs = new Map()
  const nodeDanglingInputs = new Map()
  const nodeRestoredInputs = new Map()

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
        pushTo(nodeDanglingInputs, id, record)
        continue
      }
      children.get(inp.id).push(id)

      const tombstone = tombstones.size === 0 ? undefined : tombstones.get(inp.id)
      if (tombstone !== undefined) {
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
        continue
      }

      const currentVersion = versions.get(inp.id)
      if (usesGenerations && (generations.get(inp.id) ?? 0) !== inp.consumedGeneration) {
        // EG-09: approved against another incarnation of the input. Neither
        // fresh nor stale: the version strings may even be identical.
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
        continue
      }
      const edge = classifyEdge(inp.id, id, inp.consumedVersion, currentVersion, inp.lapsed)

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
  const confirmedTombstoneIds = tombstoneRootIds.filter((id) => isConfirmedAbsent(tombstones.get(id), complete))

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
      confirmedRootIds: confirmedTombstoneIds,
      observedSet,
      deletedSet: tombstoneSet,
      proposedDeletionSet: new Set(),
      rootCause: new Map(),
      nodeDeletedInputs,
      nodeDanglingInputs,
      nodeRestoredInputs,
      unresolvedSet,
    },
  )

  // Phase 2: proposed changes. A proposed deletion is evaluated against the
  // pre-delete snapshot: its outgoing edges still exist, so every consumer is
  // reached and labelled before the node would be removed.
  // EG-09: a tombstone that this call proposes to restore stops being a
  // deletion root. It becomes a change root, and every edge into it is an
  // approval that no longer stands.
  const deletionById = new Map()
  const restorationById = new Map()
  const rootCause = new Map()
  const changeRootIds = []
  for (const c of proposedChanges) {
    if (c.kind === 'delete') {
      deletionById.set(c.id, c)
      continue
    }
    changeRootIds.push(c.id)
    if (c.kind === 'restore' || c.kind === 'reappear') {
      restorationById.set(c.id, c)
      rootCause.set(c.id, 'restoredNode')
    } else if (c.kind === 'regainVisibility') {
      rootCause.set(c.id, 'regainedVisibility')
    } else if (c.kind === 'loseVisibility') {
      rootCause.set(c.id, 'lostVisibility')
    }
  }
  const proposedDeletionSet = new Set(deletionById.keys())
  const remainingTombstones = tombstoneIds.filter((id) => !restorationById.has(id))
  const deletedSet = new Set([...proposedDeletionSet, ...remainingTombstones])
  let affectedDeletedInputs = nodeDeletedInputs
  let affectedRestoredInputs = nodeRestoredInputs
  const highestConsumed = new Map()
  if (restorationById.size > 0) {
    const visit = (inp) => {
      if (!restorationById.has(inp.id)) return
      if (inp.consumedGeneration > (highestConsumed.get(inp.id) ?? 0)) {
        highestConsumed.set(inp.id, inp.consumedGeneration)
      }
    }
    for (const id of nodeOrder) normalizedInputsByNode.get(id).forEach(visit)
    // An approval that a tombstone remembers may be reinstated later, so the
    // new generation has to be above that claim too.
    for (const t of tombstones.values()) forEachFormerEdge(t, visit)
  }
  if (deletionById.size > 0 || restorationById.size > 0) {
    affectedDeletedInputs = new Map()
    affectedRestoredInputs = new Map()
    for (const id of nodeOrder) {
      const deletedList = []
      const restoredList = listOf(nodeRestoredInputs, id).slice()
      for (const inp of normalizedInputsByNode.get(id)) {
        const deletion = deletionById.get(inp.id)
        const restoration = restorationById.get(inp.id)
        if (deletion !== undefined) {
          deletedList.push({
            from: inp.id,
            to: id,
            consumedVersion: inp.consumedVersion,
            deletedFromVersion: deletion.from,
            tombstoneAt: deletion.tombstoneAt,
            status: 'deletedInput',
            confirmed: true,
            proposed: true,
          })
        } else if (restoration !== undefined) {
          restoredList.push({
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
        } else if (tombstoneSet.has(inp.id)) {
          for (const record of listOf(nodeDeletedInputs, id)) {
            if (record.from === inp.id) deletedList.push(record)
          }
        }
      }
      affectedDeletedInputs.set(id, deletedList)
      affectedRestoredInputs.set(id, restoredList)
    }
  }
  const affected = propagateVersionedImpact(
    nodeOrder,
    children,
    nodeStaleInputs,
    nodeUnknownInputs,
    changeRootIds,
    {
      complete,
      deletionRootIds: [
        ...proposedDeletionSet,
        ...tombstoneRootIds.filter((id) => !restorationById.has(id)),
      ],
      confirmedRootIds: [
        ...proposedDeletionSet,
        ...confirmedTombstoneIds.filter((id) => !restorationById.has(id)),
      ],
      // A change to a node ends what was observed about it before.
      observedSet: withoutChanged(observedSet, changeRootIds),
      deletedSet,
      proposedDeletionSet,
      rootCause,
      nodeDeletedInputs: affectedDeletedInputs,
      nodeDanglingInputs,
      nodeRestoredInputs: affectedRestoredInputs,
      unresolvedSet,
    },
  )

  const result = {
    complete,
    hasStaleEdges: staleEdges.length > 0,
    hasUnknownVersions: unknownVersionEdges.length > 0,
    hasDeletedInputs: deletedInputEdges.length > 0,
    hasDanglingReferences: danglingReferences.length > 0,
    hasRestoredInputs: restoredInputEdges.length > 0,
    staleEdges: staleEdges.map((e) => ({ ...e })),
    unknownVersionEdges: unknownVersionEdges.map((e) => ({ ...e })),
    deletedInputEdges: deletedInputEdges.map((e) => ({ ...e })),
    danglingReferences: danglingReferences.map((e) => ({ ...e })),
    restoredInputEdges: restoredInputEdges.map((e) => ({ ...e })),
    tombstones: tombstoneIds.map((id) => tombstoneRecord(tombstones.get(id), complete)),
    snapshotImpact,
    proposedChanges,
    affected,
  }
  if (unresolvedSet.size > 0) result.unresolvedLineageNodes = [...unresolvedSet]
  return result
}
