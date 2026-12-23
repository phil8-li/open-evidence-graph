// EG-01..EG-04: Scoped multi-source BFS impact propagation.
// Direction: each node depends on its inputs. Propagate upstream changes to consumers.
// EG-08: Deletions and tombstones are first-class roots, evaluated against the
// pre-delete snapshot so every former consumer is still reachable.

import {
  isConfirmedAbsent,
  isNonEmptyCode,
  isRecord,
  isTombstoneState,
  parseEvidence,
  parseGeneration,
  parseLineage,
  parseRestoration,
  parseTombstone,
  validateChanges,
  validateGraphShell,
} from './validation.js'

export function buildStandardGraph(graph, changes, invalidChangesMessage = 'invalid graph') {
  const { scope, nodes, complete, reportDangling, lifecycleOptIn } = validateGraphShell(
    graph,
    changes,
    invalidChangesMessage,
  )
  const versions = new Map()
  const children = new Map()
  const inputsByNode = new Map()
  const nodeOrder = []
  const tombstones = new Map()
  // EG-14b: live nodes whose dependencies are not known, in declaration order.
  const unresolvedSet = new Set()
  let usesGenerations = false
  // EG-14: here only a tombstone's evidence changes a result. A live node's is
  // checked for contradictions: this function certifies nothing.
  let usesEvidence = false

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
      const tombstone = parseTombstone(scope, 'standard', {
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
      versions.set(id, null)
      children.set(id, [])
      inputsByNode.set(id, [])
      nodeOrder.push(id)
      tombstones.set(id, tombstone)
      continue
    }
    if (
      nodeScope !== scope ||
      !isNonEmptyCode(id) ||
      !isNonEmptyCode(version) ||
      versions.has(id) ||
      !Array.isArray(rawInputs)
    ) {
      throw new Error('invalid node')
    }
    // EG-09: the standard shape records no approvals, so a generation is only
    // validated here, never compared.
    parseRestoration(rawRestoration, parseGeneration(rawGeneration, 'invalid node'))
    if (parseLineage({ lineage, formerInputs, formerGroups }, rawInputs, groups)) unresolvedSet.add(id)
    parseEvidence(rawEvidence, { isTombstone: false, version, unresolved: unresolvedSet.has(id), complete })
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

  // Edges into a missing node are rejected unless the snapshot opts in to
  // `danglingReferences: 'report'`, in which case they are recorded and removed
  // from the traversable adjacency.
  const danglingReferences = []
  const danglingByNode = new Map()
  for (const id of nodeOrder) {
    const declared = inputsByNode.get(id)
    let resolved = declared
    for (let j = 0; j < declared.length; j++) {
      const inputId = declared[j]
      if (children.has(inputId)) {
        children.get(inputId).push(id)
        if (resolved !== declared) resolved.push(inputId)
        continue
      }
      if (!reportDangling || !isNonEmptyCode(inputId)) throw new Error('unresolved edge')
      if (resolved === declared) resolved = declared.slice(0, j)
      const record = {
        from: inputId,
        to: id,
        status: 'dangling',
        resolution: complete ? 'missingNode' : 'unobserved',
      }
      danglingReferences.push(record)
      if (!danglingByNode.has(id)) danglingByNode.set(id, [])
      danglingByNode.get(id).push(record)
    }
    if (resolved !== declared) inputsByNode.set(id, resolved)
  }

  // The standard shape cannot hold an unknown version, so visibility changes
  // are not accepted here.
  const { effectiveChanges, usesKinds } = validateChanges(
    scope,
    versions,
    changes,
    complete,
    tombstones,
    false,
  )
  const lifecycle =
    usesKinds ||
    tombstones.size > 0 ||
    unresolvedSet.size > 0 ||
    reportDangling ||
    lifecycleOptIn ||
    usesGenerations ||
    usesEvidence

  // Deletion roots: proposed deletions in change order, then recorded tombstones
  // in declaration order. Update roots keep change order. A recorded tombstone
  // that nothing references any more is history, not a root: it stays in
  // `deletions` but starts no witness.
  // EG-09: a tombstone that this call proposes to restore is a restoration
  // root, not a deletion root.
  const deletions = []
  const deletedSet = new Set()
  const deletionRootIds = []
  const updateIds = []
  const restorations = []
  const restoredSet = new Set()
  for (const c of effectiveChanges) {
    if (c.kind === 'restore' || c.kind === 'reappear') {
      const tombstone = tombstones.get(c.id)
      restoredSet.add(c.id)
      restorations.push({
        id: c.id,
        kind: c.kind,
        to: c.to,
        generation: tombstone.generation + 1,
        deletedFromVersion: tombstone.deletedFromVersion,
        sameVersionAsDeleted: tombstone.deletedFromVersion === c.to,
      })
      continue
    }
    if (c.kind === 'delete') {
      deletedSet.add(c.id)
      deletionRootIds.push(c.id)
      deletions.push({
        id: c.id,
        source: 'change',
        deletedFromVersion: c.from,
        tombstoneAt: c.tombstoneAt,
        confirmed: true,
      })
    } else {
      updateIds.push(c.id)
    }
  }
  for (const [id, tombstone] of tombstones) {
    if (!restoredSet.has(id)) {
      deletedSet.add(id)
      if (children.get(id).length > 0) deletionRootIds.push(id)
    }
    deletions.push({
      id,
      source: 'tombstone',
      deletedFromVersion: tombstone.deletedFromVersion,
      tombstoneAt: tombstone.tombstoneAt,
      confirmed: isConfirmedAbsent(tombstone, complete),
    })
  }

  return {
    scope,
    complete,
    versions,
    children,
    inputsByNode,
    effectiveChanges,
    lifecycle,
    nodeOrder,
    deletions,
    deletedSet,
    deletionRootIds,
    restorations,
    restoredSet,
    updateIds,
    danglingReferences,
    danglingByNode,
    unresolvedSet,
  }
}

// Cause of one affected entry in a lifecycle-aware call. Deletion evidence
// outranks update evidence because it is structural, not a version label.
export function standardCause(g, id, deletionReached) {
  if (g.deletedSet.has(id)) return 'deletedNode'
  for (const inputId of g.inputsByNode.get(id)) {
    if (g.deletedSet.has(inputId)) return 'deletedInput'
  }
  if (deletionReached.has(id)) return 'deletedUpstream'
  return null
}

function lifecycleImpact(g) {
  const { children } = g
  const parent = new Map()
  const queue = []
  let head = 0

  function drain() {
    for (; head < queue.length; head++) {
      const id = queue[head]
      for (const next of children.get(id)) {
        if (parent.has(next)) continue
        parent.set(next, id)
        queue.push(next)
      }
    }
  }

  // Phase 1: everything downstream of a deletion, over pre-delete edges.
  for (const id of g.deletionRootIds) {
    parent.set(id, null)
    queue.push(id)
  }
  drain()
  const deletionReached = new Set(queue)

  // Phase 2 (EG-09): a restored node claims what no deletion reaches. Its
  // consumers must be re-verified even when the version string is unchanged.
  for (const r of g.restorations) {
    if (parent.has(r.id)) continue
    parent.set(r.id, null)
    queue.push(r.id)
  }
  drain()
  const restorationReached = new Set()
  for (const id of queue) if (!deletionReached.has(id)) restorationReached.add(id)

  // Phase 3: updates, dangling consumers and nodes of unresolved lineage claim
  // only what is left. EG-14b: any change upstream of an unresolved node could
  // reach it unseen, so the node and its consumers always need review.
  const updateSet = new Set(g.updateIds)
  for (const id of g.updateIds) {
    if (parent.has(id)) continue
    parent.set(id, null)
    queue.push(id)
  }
  for (const id of g.nodeOrder) {
    if (parent.has(id) || !(g.danglingByNode.has(id) || g.unresolvedSet.has(id))) continue
    parent.set(id, null)
    queue.push(id)
  }
  drain()

  const result = {
    complete: g.complete,
    affected: queue.map((id) => {
      let cause = standardCause(g, id, deletionReached)
      if (cause === null && restorationReached.has(id)) {
        if (g.restoredSet.has(id)) cause = 'restoredNode'
        else if (g.inputsByNode.get(id).some((inputId) => g.restoredSet.has(inputId))) {
          cause = 'restoredInput'
        } else cause = 'restoredUpstream'
      }
      if (cause === null) {
        if (updateSet.has(id)) cause = 'proposedChange'
        else if (g.danglingByNode.has(id)) cause = 'danglingReference'
        else if (g.unresolvedSet.has(id)) cause = 'unresolvedLineage'
        else cause = 'transitive'
      }
      return { id, via: parent.get(id), cause }
    }),
    deletions: g.deletions.map((d) => ({ ...d })),
    danglingReferences: g.danglingReferences.map((r) => ({ ...r })),
  }
  if (g.restorations.length > 0) result.restorations = g.restorations.map((r) => ({ ...r }))
  if (g.unresolvedSet.size > 0) result.unresolvedLineageNodes = [...g.unresolvedSet]
  return result
}

export function impact(graph, changes) {
  const g = buildStandardGraph(graph, changes)
  if (g.lifecycle) return lifecycleImpact(g)

  const { complete, children, effectiveChanges } = g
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
