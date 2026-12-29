// EG-18: Incremental graph evaluator supporting standard, versioned, and
// alternatives shapes with exact deep-equal and key-order parity against
// `impact`, `validateSnapshot`, and `evaluateAlternatives`.
//
// Browser-safe (zero node:* imports), iterative (no recursion over graph depth),
// read-once on caller inputs, never mutates caller structures, fixed error strings.

import { evaluateAlternatives, tombstoneRecord } from './alternatives.js'
import { impact } from './impact.js'
import {
  applyChangesInPlace,
  readSnapshot,
  reverifyInPlace,
  rewireInPlace,
  writeSnapshot,
} from './lifecycle.js'
import {
  forEachFormerEdge,
  isConfirmedAbsent,
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  isTombstoneState,
  nextGeneration,
  normalizeOptionalVersion,
  parseDeps,
  parseEvidence,
  parseGeneration,
  parseLineage,
  parseRestoration,
  parseTombstone,
  readArray,
  validateChanges,
  validateGraphShell,
} from './validation.js'
import { validateSnapshot } from './versioned.js'
import {
  EDGE_DANGLING,
  EDGE_DELETED,
  EDGE_FRESH,
  EDGE_RESTORED,
  EDGE_STALE,
  EDGE_UNKNOWN,
  GfpEngine,
  LfpEngine,
} from './incremental-lfp.js'

const EMPTY = Object.freeze([])
const HANDLE_OPTION_KEYS = new Set(['shape'])
const REVERIFY_KEYS = new Set(['id', 'inputs'])
const REWIRE_KEYS = new Set(['id', 'inputs', 'groups'])
const SHAPES = new Set(['standard', 'versioned', 'alternatives'])

function numAsc(a, b) {
  return a - b
}

function insertSorted(arr, val) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < val) lo = mid + 1
    else hi = mid
  }
  if (lo < arr.length && arr[lo] === val) return false
  arr.splice(lo, 0, val)
  return true
}

function removeSorted(arr, val) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < val) lo = mid + 1
    else hi = mid
  }
  if (lo < arr.length && arr[lo] === val) {
    arr.splice(lo, 1)
    return true
  }
  return false
}

function classifyVersioned(from, to, consumedVersion, currentVersion, lapsed) {
  if (consumedVersion === null || currentVersion === null) {
    let reason
    if (consumedVersion === null && currentVersion === null) reason = 'missingBothVersions'
    else if (consumedVersion === null) reason = 'missingConsumedVersion'
    else reason = 'missingCurrentVersion'
    return {
      code: EDGE_UNKNOWN,
      record: { from, to, consumedVersion, currentVersion, status: 'unknownVersion', reason },
    }
  }
  if (consumedVersion !== currentVersion || lapsed) {
    const record = { from, to, consumedVersion, currentVersion, status: 'stale' }
    if (lapsed) record.lapsed = true
    return { code: EDGE_STALE, record }
  }
  return { code: EDGE_FRESH, record: null }
}

function shapeOfRawNode(raw) {
  if (Array.isArray(raw.groups)) return 'alternatives'
  if (Array.isArray(raw.inputs) && raw.inputs.length > 0) {
    return typeof raw.inputs[0] === 'string' ? 'standard' : 'versioned'
  }
  return null
}

function copyChangeOnce(c) {
  if (!isRecord(c)) return c
  const { scope, id, kind, from, to, tombstoneAt, evidence } = c
  const out = { scope, id }
  if (kind !== undefined) out.kind = kind
  if (from !== undefined) out.from = from
  if (to !== undefined) out.to = to
  if (tombstoneAt !== undefined) out.tombstoneAt = tombstoneAt
  if (evidence !== undefined) out.evidence = evidence
  return out
}

function readChangesOnce(changes) {
  const arr = readArray(changes)
  for (let i = 0; i < arr.length; i++) arr[i] = copyChangeOnce(arr[i])
  return arr
}

function readRawNodeOnce(n) {
  if (!isRecord(n)) throw new Error('invalid node')
  const {
    scope,
    id,
    version,
    inputs,
    groups,
    state,
    deletedFromVersion,
    tombstoneAt,
    generation,
    restoration,
    lineage,
    formerInputs,
    formerGroups,
    evidence,
  } = n
  return {
    scope,
    id,
    version,
    inputs: readArray(inputs),
    groups: readArray(groups),
    state,
    tombstone: isTombstoneState(state),
    deletedFromVersion,
    tombstoneAt,
    generation,
    restoration,
    lineage,
    formerInputs: readArray(formerInputs),
    formerGroups: readArray(formerGroups),
    evidence,
  }
}

function indexEdgeInto(index, edge) {
  let set = index.get(edge.id)
  if (set === undefined) {
    set = new Set()
    index.set(edge.id, set)
  }
  set.add(edge)
}

function unindexEdgeFrom(index, edge) {
  const set = index.get(edge.id)
  if (set === undefined) return
  set.delete(edge)
  if (set.size === 0) index.delete(edge.id)
}

function forEachNodeDepsEdge(shape, deps, fn) {
  if (shape === 'alternatives') {
    for (let gi = 0; gi < deps.length; gi++) {
      const inputs = deps[gi].inputs
      for (let ii = 0; ii < inputs.length; ii++) fn(inputs[ii])
    }
  } else if (shape === 'versioned') {
    for (let i = 0; i < deps.length; i++) fn(deps[i])
  }
}

function countDepsEdges(shape, deps) {
  if (shape === 'alternatives') {
    let total = 0
    for (let gi = 0; gi < deps.length; gi++) total += deps[gi].inputs.length
    return total
  }
  return deps.length
}

function uniqueDeclaredIds(shape, deps) {
  if (shape === 'standard') return deps.slice()
  if (shape === 'versioned') return deps.map((e) => e.id)
  const out = []
  const seen = new Set()
  for (let gi = 0; gi < deps.length; gi++) {
    const inputs = deps[gi].inputs
    for (let ii = 0; ii < inputs.length; ii++) {
      const id = inputs[ii].id
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

function attachEdgeIndices(shape, deps, idToIdx) {
  if (shape === 'versioned') {
    for (let i = 0; i < deps.length; i++) {
      const e = deps[i]
      e.inputIdx = idToIdx.get(e.id) ?? -1
      e.status = EDGE_FRESH
    }
  } else if (shape === 'alternatives') {
    for (let gi = 0; gi < deps.length; gi++) {
      const inputs = deps[gi].inputs
      for (let ii = 0; ii < inputs.length; ii++) {
        const e = inputs[ii]
        e.inputIdx = idToIdx.get(e.id) ?? -1
        e.status = EDGE_FRESH
      }
    }
  }
}

function writeEdgeOut(e) {
  const out = { id: e.id, consumedVersion: e.consumedVersion }
  if (e.consumedGeneration > 0) out.consumedGeneration = e.consumedGeneration
  if (e.lapsed === true) out.lapsed = true
  return out
}

function writeDepsOut(shape, deps) {
  if (shape === 'standard') return deps.slice()
  if (shape === 'versioned') return deps.map(writeEdgeOut)
  return deps.map((g) => ({ mode: g.mode, inputs: g.inputs.map(writeEdgeOut) }))
}

function buildSnapshotFromState(state) {
  if (state.driftSnapshot !== null) {
    return writeSnapshot(readSnapshot(state.driftSnapshot, [], 'invalid graph'))
  }
  const graph = { scope: state.scope, complete: state.complete }
  if (state.reportDangling) graph.danglingReferences = 'report'
  if (state.lifecycleOptIn) graph.lifecycle = true
  if (state.strictApprovals) graph.strictApprovals = true
  const nodes = new Array(state.n)
  for (let i = 0; i < state.n; i++) {
    const t = state.tombstones[i]
    if (t !== null) {
      const node = {
        scope: state.scope,
        id: state.ids[i],
        state: 'deleted',
        deletedFromVersion: t.deletedFromVersion,
      }
      if (t.tombstoneAt !== null) node.tombstoneAt = t.tombstoneAt
      if (t.generation > 0) node.generation = t.generation
      if (t.evidence !== null) node.evidence = t.evidence
      node[state.depKey[i] ?? (state.shape === 'alternatives' ? 'groups' : 'inputs')] = []
      if (t.former !== null) {
        node[state.shape === 'alternatives' ? 'formerGroups' : 'formerInputs'] = writeDepsOut(
          state.shape,
          t.former.deps,
        )
      }
      nodes[i] = node
      continue
    }
    const node = { scope: state.scope, id: state.ids[i], version: state.versions[i] }
    if (state.generations[i] > 0) node.generation = state.generations[i]
    if (state.restorations[i] !== null) node.restoration = state.restorations[i]
    if (state.unresolved[i] === 1) node.lineage = 'unresolved'
    if (state.evidence[i] !== null) node.evidence = state.evidence[i]
    node[state.shape === 'alternatives' ? 'groups' : 'inputs'] = writeDepsOut(state.shape, state.deps[i])
    nodes[i] = node
  }
  graph.nodes = nodes
  return graph
}

function clearBadEdgesFor(state, v) {
  state.staleNodes.delete(v)
  state.nodeStaleInputs.delete(v)
  state.unknownNodes.delete(v)
  state.nodeUnknownInputs.delete(v)
  state.deletedEdgeNodes.delete(v)
  state.nodeDeletedInputs.delete(v)
  state.danglingNodes.delete(v)
  state.nodeDanglingInputs.delete(v)
  state.restoredEdgeNodes.delete(v)
  state.nodeRestoredInputs.delete(v)
}

function reclassifyConsumer(state, v) {
  clearBadEdgesFor(state, v)
  if (state.tombstones[v] !== null) return
  const toId = state.ids[v]
  const complete = state.complete

  if (state.shape === 'standard') {
    const declared = state.deps[v]
    const resolved = []
    let danglingList = null
    for (let i = 0; i < declared.length; i++) {
      const inpId = declared[i]
      if (state.idToIdx.has(inpId)) {
        resolved.push(inpId)
      } else {
        const rec = {
          from: inpId,
          to: toId,
          status: 'dangling',
          resolution: complete ? 'missingNode' : 'unobserved',
        }
        if (danglingList === null) danglingList = [rec]
        else danglingList.push(rec)
      }
    }
    state.resolvedStandardInputs[v] = resolved
    if (danglingList !== null) {
      state.danglingNodes.add(v)
      state.nodeDanglingInputs.set(v, danglingList)
    }
    return
  }

  let staleList = null
  let unknownList = null
  let deletedList = null
  let danglingList = null
  let restoredList = null

  const classifyOne = (edge, recordOnce) => {
    const u = edge.inputIdx
    if (u === -1) {
      edge.status = EDGE_DANGLING
      if (recordOnce) {
        const rec = {
          from: edge.id,
          to: toId,
          consumedVersion: edge.consumedVersion,
          status: 'dangling',
          resolution: complete ? 'missingNode' : 'unobserved',
        }
        if (danglingList === null) danglingList = [rec]
        else danglingList.push(rec)
      }
      return
    }
    const tomb = state.tombstones[u]
    if (tomb !== null) {
      edge.status = EDGE_DELETED
      if (recordOnce) {
        const rec = {
          from: edge.id,
          to: toId,
          consumedVersion: edge.consumedVersion,
          deletedFromVersion: tomb.deletedFromVersion,
          tombstoneAt: tomb.tombstoneAt,
          status: 'deletedInput',
          confirmed: isConfirmedAbsent(tomb, complete),
          proposed: false,
        }
        if (deletedList === null) deletedList = [rec]
        else deletedList.push(rec)
      }
      return
    }
    const curGen = state.generations[u]
    if (curGen !== edge.consumedGeneration) {
      edge.status = EDGE_RESTORED
      if (recordOnce) {
        const currentVersion = state.versions[u]
        const rec = {
          from: edge.id,
          to: toId,
          consumedVersion: edge.consumedVersion,
          currentVersion,
          consumedGeneration: edge.consumedGeneration,
          currentGeneration: curGen,
          restoration: state.restorations[u],
          versionMatches: edge.consumedVersion !== null && edge.consumedVersion === currentVersion,
          status: 'restoredInput',
          approvalInvalidated: true,
          proposed: false,
        }
        if (restoredList === null) restoredList = [rec]
        else restoredList.push(rec)
      }
      return
    }
    const cls = classifyVersioned(edge.id, toId, edge.consumedVersion, state.versions[u], edge.lapsed)
    edge.status = cls.code
    if (recordOnce) {
      if (cls.code === EDGE_STALE) {
        if (staleList === null) staleList = [cls.record]
        else staleList.push(cls.record)
      } else if (cls.code === EDGE_UNKNOWN) {
        if (unknownList === null) unknownList = [cls.record]
        else unknownList.push(cls.record)
      }
    }
  }

  if (state.shape === 'versioned') {
    const inputs = state.deps[v]
    for (let i = 0; i < inputs.length; i++) classifyOne(inputs[i], true)
  } else {
    const groups = state.deps[v]
    const seen = new Set()
    for (let gi = 0; gi < groups.length; gi++) {
      const inputs = groups[gi].inputs
      for (let ii = 0; ii < inputs.length; ii++) {
        const edge = inputs[ii]
        const first = !seen.has(edge.id)
        if (first) seen.add(edge.id)
        classifyOne(edge, first)
      }
    }
  }

  if (staleList !== null) {
    state.staleNodes.add(v)
    state.nodeStaleInputs.set(v, staleList)
  }
  if (unknownList !== null) {
    state.unknownNodes.add(v)
    state.nodeUnknownInputs.set(v, unknownList)
  }
  if (deletedList !== null) {
    state.deletedEdgeNodes.add(v)
    state.nodeDeletedInputs.set(v, deletedList)
  }
  if (danglingList !== null) {
    state.danglingNodes.add(v)
    state.nodeDanglingInputs.set(v, danglingList)
  }
  if (restoredList !== null) {
    state.restoredEdgeNodes.add(v)
    state.nodeRestoredInputs.set(v, restoredList)
  }
}

function collectGlobalEdges(nodeSet, edgeMap) {
  if (nodeSet.size === 0) return []
  const sorted = [...nodeSet].sort(numAsc)
  const out = []
  for (let i = 0; i < sorted.length; i++) {
    const list = edgeMap.get(sorted[i])
    for (let j = 0; j < list.length; j++) out.push({ ...list[j] })
  }
  return out
}

function isLifecycleAware(state, usesKinds) {
  if (
    usesKinds ||
    state.tombstoneSet.size > 0 ||
    state.unresolvedSet.size > 0 ||
    state.reportDangling ||
    state.lifecycleOptIn ||
    state.nonZeroGenCount > 0 ||
    state.initialExplicitZeroGeneration ||
    state.evidenceCount > 0
  ) {
    return true
  }
  if (state.shape !== 'standard' && (state.strictApprovals || state.lapsedEdgeCount > 0)) {
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Standard shape (`impact`) incremental evaluation
// ---------------------------------------------------------------------------

function evaluateStandard(state, effectiveChanges, lifecycle, stats, visitBudget) {
  const { ids, idToIdx, children, resolvedStandardInputs, tombstones, tombstoneSet, danglingNodes, nodeDanglingInputs, unresolvedSet, complete } = state

  if (!lifecycle) {
    const parent = new Map()
    const queue = []
    for (let i = 0; i < effectiveChanges.length; i++) {
      const idx = idToIdx.get(effectiveChanges[i].id)
      parent.set(idx, -1)
      queue.push(idx)
    }
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) return null
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const next = kids[ki]
        stats.visitedEdges++
        if (parent.has(next)) continue
        parent.set(next, u)
        queue.push(next)
      }
    }
    const affected = new Array(queue.length)
    for (let i = 0; i < queue.length; i++) {
      const idx = queue[i]
      const p = parent.get(idx)
      affected[i] = { id: ids[idx], via: p === -1 ? null : ids[p] }
    }
    return { complete, affected }
  }

  const deletions = []
  const deletedSet = new Set()
  const deletionRootIds = []
  const updateIds = []
  const restorations = []
  const restoredSet = new Set()

  for (let i = 0; i < effectiveChanges.length; i++) {
    const c = effectiveChanges[i]
    const idx = idToIdx.get(c.id)
    if (c.kind === 'restore' || c.kind === 'reappear') {
      const tomb = tombstones[idx]
      restoredSet.add(idx)
      restorations.push({
        id: c.id,
        kind: c.kind,
        to: c.to,
        generation: tomb.generation + 1,
        deletedFromVersion: tomb.deletedFromVersion,
        sameVersionAsDeleted: tomb.deletedFromVersion === c.to,
      })
      continue
    }
    if (c.kind === 'delete') {
      deletedSet.add(idx)
      deletionRootIds.push(idx)
      deletions.push({
        id: c.id,
        source: 'change',
        deletedFromVersion: c.from,
        tombstoneAt: c.tombstoneAt,
        confirmed: true,
      })
    } else {
      updateIds.push(idx)
    }
  }

  const sortedTombstones = tombstoneSet.size > 0 ? [...tombstoneSet].sort(numAsc) : EMPTY
  for (let i = 0; i < sortedTombstones.length; i++) {
    const idx = sortedTombstones[i]
    const tomb = tombstones[idx]
    if (!restoredSet.has(idx)) {
      deletedSet.add(idx)
      if (children[idx].length > 0) deletionRootIds.push(idx)
    }
    deletions.push({
      id: ids[idx],
      source: 'tombstone',
      deletedFromVersion: tomb.deletedFromVersion,
      tombstoneAt: tomb.tombstoneAt,
      confirmed: isConfirmedAbsent(tomb, complete),
    })
  }

  const parent = new Map()
  const queue = []
  let head = 0

  function drain() {
    for (; head < queue.length; head++) {
      const u = queue[head]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) return false
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const next = kids[ki]
        stats.visitedEdges++
        if (parent.has(next)) continue
        parent.set(next, u)
        queue.push(next)
      }
    }
    return true
  }

  for (let i = 0; i < deletionRootIds.length; i++) {
    const idx = deletionRootIds[i]
    parent.set(idx, -1)
    queue.push(idx)
  }
  if (!drain()) return null
  const deletionReached = new Set(queue)

  for (let i = 0; i < restorations.length; i++) {
    const idx = idToIdx.get(restorations[i].id)
    if (parent.has(idx)) continue
    parent.set(idx, -1)
    queue.push(idx)
  }
  if (!drain()) return null
  const restorationReached = new Set()
  for (let i = 0; i < queue.length; i++) {
    const idx = queue[i]
    if (!deletionReached.has(idx)) restorationReached.add(idx)
  }

  const updateSet = new Set(updateIds)
  for (let i = 0; i < updateIds.length; i++) {
    const idx = updateIds[i]
    if (parent.has(idx)) continue
    parent.set(idx, -1)
    queue.push(idx)
  }

  if (danglingNodes.size > 0 || unresolvedSet.size > 0) {
    const extraSeeds = []
    for (const idx of danglingNodes) extraSeeds.push(idx)
    for (const idx of unresolvedSet) if (!danglingNodes.has(idx)) extraSeeds.push(idx)
    extraSeeds.sort(numAsc)
    for (let i = 0; i < extraSeeds.length; i++) {
      const idx = extraSeeds[i]
      if (parent.has(idx)) continue
      parent.set(idx, -1)
      queue.push(idx)
    }
  }
  if (!drain()) return null

  const affected = queue.map((idx) => {
    let cause = null
    if (deletedSet.has(idx)) cause = 'deletedNode'
    else {
      const inputs = resolvedStandardInputs[idx]
      for (let i = 0; i < inputs.length; i++) {
        if (deletedSet.has(idToIdx.get(inputs[i]))) {
          cause = 'deletedInput'
          break
        }
      }
      if (cause === null && deletionReached.has(idx)) cause = 'deletedUpstream'
    }
    if (cause === null && restorationReached.has(idx)) {
      if (restoredSet.has(idx)) cause = 'restoredNode'
      else {
        const inputs = resolvedStandardInputs[idx]
        let hasRestored = false
        for (let i = 0; i < inputs.length; i++) {
          if (restoredSet.has(idToIdx.get(inputs[i]))) {
            hasRestored = true
            break
          }
        }
        cause = hasRestored ? 'restoredInput' : 'restoredUpstream'
      }
    }
    if (cause === null) {
      if (updateSet.has(idx)) cause = 'proposedChange'
      else if (danglingNodes.has(idx)) cause = 'danglingReference'
      else if (unresolvedSet.has(idx)) cause = 'unresolvedLineage'
      else cause = 'transitive'
    }
    const p = parent.get(idx)
    return { id: ids[idx], via: p === -1 ? null : ids[p], cause }
  })

  const result = {
    complete,
    affected,
    deletions,
    danglingReferences: collectGlobalEdges(danglingNodes, nodeDanglingInputs),
  }
  if (restorations.length > 0) result.restorations = restorations
  if (unresolvedSet.size > 0) {
    result.unresolvedLineageNodes = [...unresolvedSet].sort(numAsc).map((idx) => ids[idx])
  }
  return result
}

// ---------------------------------------------------------------------------
// Versioned shape (`validateSnapshot`) incremental evaluation
// ---------------------------------------------------------------------------

function propagateVersionedSparse(state, changeRootIdxs, lifecycle, stats, visitBudget) {
  const {
    ids,
    children,
    staleNodes,
    unknownNodes,
    danglingNodes,
    restoredEdgeNodes,
    unresolvedSet,
    nodeStaleInputs,
    nodeUnknownInputs,
    nodeDanglingInputs,
  } = state

  const parent = new Map()
  const originMap = new Map()
  const queue = []
  const changeRootSet = new Set(changeRootIdxs)
  const reachedTransitively = new Set()

  let provenInvalidSet = null
  let deletionReached = null

  function bfs(seeds, allowed) {
    const start = queue.length
    for (let i = 0; i < seeds.length; i++) {
      const { idx, origin } = seeds[i]
      if (parent.has(idx)) continue
      if (allowed !== null && !allowed.has(idx)) continue
      parent.set(idx, -1)
      originMap.set(idx, origin)
      queue.push(idx)
    }
    for (let i = start; i < queue.length; i++) {
      const u = queue[i]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) return false
      const uProven = provenInvalidSet !== null && provenInvalidSet.has(u)
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const next = kids[ki]
        stats.visitedEdges++
        reachedTransitively.add(next)
        if (parent.has(next)) continue
        if (allowed !== null && !allowed.has(next)) continue
        if (provenInvalidSet !== null && provenInvalidSet.has(next) && !uProven) continue
        parent.set(next, u)
        originMap.set(next, null)
        queue.push(next)
      }
    }
    return true
  }

  const sortedDangling = danglingNodes.size > 0 ? [...danglingNodes].sort(numAsc) : EMPTY

  if (lifecycle !== null) {
    provenInvalidSet = new Set()
    if (!lifecycle.complete) {
      const provenQueue = [...lifecycle.confirmedRootIdxs]
      for (let i = 0; i < provenQueue.length; i++) provenInvalidSet.add(provenQueue[i])
      for (let i = 0; i < provenQueue.length; i++) {
        const u = provenQueue[i]
        stats.visitedNodes++
        if (stats.visitedNodes > visitBudget) return null
        const kids = children[u]
        for (let ki = 0; ki < kids.length; ki++) {
          const next = kids[ki]
          stats.visitedEdges++
          if (provenInvalidSet.has(next) || !lifecycle.observedSet.has(next)) continue
          provenInvalidSet.add(next)
          provenQueue.push(next)
        }
      }
    } else {
      const provenQueue = []
      for (let i = 0; i < lifecycle.deletionRootIdxs.length; i++) {
        const idx = lifecycle.deletionRootIdxs[i]
        if (provenInvalidSet.has(idx)) continue
        provenInvalidSet.add(idx)
        provenQueue.push(idx)
      }
      for (let i = 0; i < sortedDangling.length; i++) {
        const idx = sortedDangling[i]
        if (provenInvalidSet.has(idx)) continue
        provenInvalidSet.add(idx)
        provenQueue.push(idx)
      }
      for (let i = 0; i < provenQueue.length; i++) {
        const u = provenQueue[i]
        stats.visitedNodes++
        if (stats.visitedNodes > visitBudget) return null
        const kids = children[u]
        for (let ki = 0; ki < kids.length; ki++) {
          const next = kids[ki]
          stats.visitedEdges++
          if (provenInvalidSet.has(next)) continue
          provenInvalidSet.add(next)
          provenQueue.push(next)
        }
      }
    }

    if (!bfs(lifecycle.deletionRootIdxs.map((idx) => ({ idx, origin: null })), null)) return null
    deletionReached = new Set(queue)

    if (lifecycle.complete && provenInvalidSet.size > 0 && sortedDangling.length > 0) {
      const danglingProvenSeeds = []
      for (let i = 0; i < sortedDangling.length; i++) {
        const idx = sortedDangling[i]
        if (!provenInvalidSet.has(idx) || parent.has(idx)) continue
        const list = nodeDanglingInputs.get(idx)
        danglingProvenSeeds.push({
          idx,
          origin: { kind: 'danglingReference', from: list[0].from },
        })
      }
      if (danglingProvenSeeds.length > 0) {
        if (!bfs(danglingProvenSeeds, provenInvalidSet)) return null
      }
    }
  }

  const phaseBSeeds = []
  for (let i = 0; i < changeRootIdxs.length; i++) {
    const idx = changeRootIdxs[i]
    if (!parent.has(idx)) phaseBSeeds.push({ idx, origin: null })
  }

  // Sparse union of all snapshot seed candidates, sorted in exact declaration order.
  const seedCand = new Set()
  for (const idx of staleNodes) seedCand.add(idx)
  for (const idx of unknownNodes) seedCand.add(idx)
  if (lifecycle !== null) {
    for (const idx of danglingNodes) seedCand.add(idx)
    for (const idx of restoredEdgeNodes) seedCand.add(idx)
    for (const idx of unresolvedSet) seedCand.add(idx)
  }
  if (seedCand.size > 0) {
    const sortedSeeds = [...seedCand].sort(numAsc)
    for (let i = 0; i < sortedSeeds.length; i++) {
      const idx = sortedSeeds[i]
      if (parent.has(idx)) continue
      const staleList = nodeStaleInputs.get(idx) ?? EMPTY
      const unknownList = nodeUnknownInputs.get(idx) ?? EMPTY
      const danglingList = lifecycle === null ? null : (nodeDanglingInputs.get(idx) ?? EMPTY)
      const restoredList = lifecycle === null ? null : lifecycle.getRestoredInputs(idx)
      if (danglingList !== null && danglingList.length > 0) {
        phaseBSeeds.push({ idx, origin: { kind: 'danglingReference', from: danglingList[0].from } })
      } else if (restoredList !== null && restoredList.length > 0 && !restoredList[0].proposed) {
        phaseBSeeds.push({ idx, origin: { kind: 'restoredInput', from: restoredList[0].from } })
      } else if (staleList.length > 0) {
        phaseBSeeds.push({ idx, origin: { kind: 'staleEdge', from: staleList[0].from } })
      } else if (unknownList.length > 0) {
        phaseBSeeds.push({ idx, origin: { kind: 'unknownVersionEdge', from: unknownList[0].from } })
      } else if (lifecycle !== null && unresolvedSet.has(idx)) {
        phaseBSeeds.push({ idx, origin: null })
      }
    }
  }

  if (!bfs(phaseBSeeds, null)) return null

  if (lifecycle === null) {
    return queue.map((idx) => {
      const staleInputs = (nodeStaleInputs.get(idx) ?? EMPTY).map((e) => ({ ...e }))
      const unknownVersionInputs = (nodeUnknownInputs.get(idx) ?? EMPTY).map((e) => ({ ...e }))
      const causes = []
      if (staleInputs.length > 0) causes.push('staleEdge')
      if (unknownVersionInputs.length > 0) causes.push('unknownVersionEdge')
      if (changeRootSet.has(idx)) causes.push('proposedChange')
      if (reachedTransitively.has(idx)) causes.push('transitive')
      const origin = originMap.get(idx)
      const p = parent.get(idx)
      return {
        id: ids[idx],
        via: p === -1 ? null : ids[p],
        origin: origin ? { ...origin } : null,
        assessment: 'possibleImpact',
        provenInvalid: false,
        causes,
        staleInputs,
        unknownVersionInputs,
      }
    })
  }

  return queue.map((idx) => {
    const staleInputs = (nodeStaleInputs.get(idx) ?? EMPTY).map((e) => ({ ...e }))
    const unknownVersionInputs = (nodeUnknownInputs.get(idx) ?? EMPTY).map((e) => ({ ...e }))
    const deletedInputs = lifecycle.getDeletedInputs(idx).map((e) => ({ ...e }))
    const danglingInputs = (nodeDanglingInputs.get(idx) ?? EMPTY).map((e) => ({ ...e }))
    const restoredInputs = lifecycle.getRestoredInputs(idx).map((e) => ({ ...e }))
    const isDeleted = lifecycle.deletedSet.has(idx)
    const causes = []
    if (isDeleted) causes.push('deletedNode')
    if (deletedInputs.length > 0) causes.push('deletedInput')
    if (danglingInputs.length > 0) causes.push('danglingReference')
    if (lifecycle.rootCause.has(idx)) causes.push(lifecycle.rootCause.get(idx))
    if (unresolvedSet.has(idx)) causes.push('unresolvedLineage')
    if (restoredInputs.length > 0) causes.push('restoredInput')
    if (staleInputs.length > 0) causes.push('staleEdge')
    if (unknownVersionInputs.length > 0) causes.push('unknownVersionEdge')
    if (changeRootSet.has(idx) || lifecycle.proposedDeletionSet.has(idx)) {
      causes.push('proposedChange')
    }
    if (deletionReached.has(idx) && !isDeleted && deletedInputs.length === 0) {
      causes.push('deletedUpstream')
    }
    if (reachedTransitively.has(idx)) causes.push('transitive')
    const origin = originMap.get(idx)
    const provenInvalid = provenInvalidSet.has(idx)
    const p = parent.get(idx)
    return {
      id: ids[idx],
      via: p === -1 ? null : ids[p],
      origin: origin ? { ...origin } : null,
      assessment: provenInvalid ? 'provenInvalid' : 'possibleImpact',
      provenInvalid,
      causes,
      staleInputs,
      unknownVersionInputs,
      deletedInputs,
      danglingInputs,
      restoredInputs,
      approvalInvalidated: restoredInputs.length > 0 || staleInputs.some((e) => e.lapsed === true),
    }
  })
}

function cloneVersionedImpactList(list, lifecycleAware) {
  if (list.length === 0) return []
  if (!lifecycleAware) {
    return list.map((item) => ({
      ...item,
      origin: item.origin ? { ...item.origin } : null,
      causes: [...item.causes],
      staleInputs: item.staleInputs.map((e) => ({ ...e })),
      unknownVersionInputs: item.unknownVersionInputs.map((e) => ({ ...e })),
    }))
  }
  return list.map((item) => ({
    ...item,
    origin: item.origin ? { ...item.origin } : null,
    causes: [...item.causes],
    staleInputs: item.staleInputs.map((e) => ({ ...e })),
    unknownVersionInputs: item.unknownVersionInputs.map((e) => ({ ...e })),
    deletedInputs: item.deletedInputs.map((e) => ({ ...e })),
    danglingInputs: item.danglingInputs.map((e) => ({ ...e })),
    restoredInputs: item.restoredInputs.map((e) => ({ ...e })),
  }))
}

function evaluateVersioned(state, proposedChanges, lifecycleAware, stats, visitBudget) {
  const {
    ids,
    idToIdx,
    deps,
    children,
    tombstones,
    tombstoneSet,
    observedSet,
    unresolvedSet,
    staleNodes,
    unknownNodes,
    deletedEdgeNodes,
    danglingNodes,
    restoredEdgeNodes,
    nodeStaleInputs,
    nodeUnknownInputs,
    nodeDeletedInputs,
    nodeDanglingInputs,
    nodeRestoredInputs,
    allEdgesByInput,
    complete,
  } = state

  if (!lifecycleAware) {
    let snapshotImpact
    if (state.cachedSnapshotImpactNonLifecycle !== null) {
      snapshotImpact = cloneVersionedImpactList(state.cachedSnapshotImpactNonLifecycle, false)
    } else {
      const computed = propagateVersionedSparse(state, EMPTY, null, stats, visitBudget)
      if (computed === null) return null
      state.cachedSnapshotImpactNonLifecycle = computed
      snapshotImpact = cloneVersionedImpactList(computed, false)
    }
    const affected =
      proposedChanges.length === 0
        ? cloneVersionedImpactList(snapshotImpact, false)
        : propagateVersionedSparse(
            state,
            proposedChanges.map((c) => idToIdx.get(c.id)),
            null,
            stats,
            visitBudget,
          )
    if (affected === null) return null

    const staleEdges = collectGlobalEdges(staleNodes, nodeStaleInputs)
    const unknownVersionEdges = collectGlobalEdges(unknownNodes, nodeUnknownInputs)
    return {
      complete,
      hasStaleEdges: staleEdges.length > 0,
      hasUnknownVersions: unknownVersionEdges.length > 0,
      staleEdges,
      unknownVersionEdges,
      snapshotImpact,
      proposedChanges,
      affected,
    }
  }

  const sortedTombstones = tombstoneSet.size > 0 ? [...tombstoneSet].sort(numAsc) : EMPTY
  const tombstoneRootIdxs = sortedTombstones.filter((idx) => children[idx].length > 0)
  const confirmedTombstoneIdxs = tombstoneRootIdxs.filter((idx) =>
    isConfirmedAbsent(tombstones[idx], complete),
  )

  let snapshotImpact
  if (state.cachedSnapshotImpactLifecycle !== null) {
    snapshotImpact = cloneVersionedImpactList(state.cachedSnapshotImpactLifecycle, true)
  } else {
    const computed = propagateVersionedSparse(
      state,
      EMPTY,
      {
        complete,
        deletionRootIdxs: tombstoneRootIdxs,
        confirmedRootIdxs: confirmedTombstoneIdxs,
        observedSet,
        deletedSet: tombstoneSet,
        proposedDeletionSet: new Set(),
        rootCause: new Map(),
        getDeletedInputs: (idx) => nodeDeletedInputs.get(idx) ?? EMPTY,
        getRestoredInputs: (idx) => nodeRestoredInputs.get(idx) ?? EMPTY,
      },
      stats,
      visitBudget,
    )
    if (computed === null) return null
    state.cachedSnapshotImpactLifecycle = computed
    snapshotImpact = cloneVersionedImpactList(computed, true)
  }

  const deletionByIdx = new Map()
  const restorationByIdx = new Map()
  const rootCause = new Map()
  const changeRootIdxs = []
  for (let i = 0; i < proposedChanges.length; i++) {
    const c = proposedChanges[i]
    const idx = idToIdx.get(c.id)
    if (c.kind === 'delete') {
      deletionByIdx.set(idx, c)
      continue
    }
    changeRootIdxs.push(idx)
    if (c.kind === 'restore' || c.kind === 'reappear') {
      restorationByIdx.set(idx, c)
      rootCause.set(idx, 'restoredNode')
    } else if (c.kind === 'regainVisibility') {
      rootCause.set(idx, 'regainedVisibility')
    } else if (c.kind === 'loseVisibility') {
      rootCause.set(idx, 'lostVisibility')
    }
  }

  const proposedDeletionSet = new Set(deletionByIdx.keys())
  const deletedSet = new Set(proposedDeletionSet)
  for (let i = 0; i < sortedTombstones.length; i++) {
    const idx = sortedTombstones[i]
    if (!restorationByIdx.has(idx)) deletedSet.add(idx)
  }

  let affectedDeletedOverrides = null
  let affectedRestoredOverrides = null
  if (deletionByIdx.size > 0 || restorationByIdx.size > 0) {
    const highestConsumed = new Map()
    for (const idx of restorationByIdx.keys()) {
      const edges = allEdgesByInput.get(ids[idx])
      let maxGen = 0
      if (edges !== undefined) {
        for (const e of edges) {
          if (e.consumedGeneration > maxGen) maxGen = e.consumedGeneration
        }
      }
      highestConsumed.set(idx, maxGen)
    }

    // Only direct live consumers of proposed deletions or restorations can differ.
    const touchedConsumers = new Set()
    for (const idx of deletionByIdx.keys()) {
      for (const v of children[idx]) touchedConsumers.add(v)
    }
    for (const idx of restorationByIdx.keys()) {
      for (const v of children[idx]) touchedConsumers.add(v)
    }

    affectedDeletedOverrides = new Map()
    affectedRestoredOverrides = new Map()
    for (const v of touchedConsumers) {
      const vId = ids[v]
      const deletedList = []
      const restoredList = (nodeRestoredInputs.get(v) ?? EMPTY).slice()
      const inputs = deps[v]
      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i]
        const u = inp.inputIdx
        const deletion = u === -1 ? undefined : deletionByIdx.get(u)
        const restoration = u === -1 ? undefined : restorationByIdx.get(u)
        if (deletion !== undefined) {
          deletedList.push({
            from: inp.id,
            to: vId,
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
            to: vId,
            consumedVersion: inp.consumedVersion,
            currentVersion: restoration.to,
            consumedGeneration: inp.consumedGeneration,
            currentGeneration: nextGeneration(tombstones[u].generation, highestConsumed.get(u) ?? 0),
            restoration: restoration.kind,
            versionMatches: inp.consumedVersion === restoration.to,
            status: 'restoredInput',
            approvalInvalidated: true,
            proposed: true,
          })
        } else if (u !== -1 && tombstoneSet.has(u)) {
          const existing = nodeDeletedInputs.get(v) ?? EMPTY
          for (let j = 0; j < existing.length; j++) {
            if (existing[j].from === inp.id) deletedList.push(existing[j])
          }
        }
      }
      affectedDeletedOverrides.set(v, deletedList)
      affectedRestoredOverrides.set(v, restoredList)
    }
  }

  let observedNow = observedSet
  if (observedSet.size > 0 && changeRootIdxs.length > 0) {
    observedNow = new Set(observedSet)
    for (let i = 0; i < changeRootIdxs.length; i++) observedNow.delete(changeRootIdxs[i])
  }

  const affected = propagateVersionedSparse(
    state,
    changeRootIdxs,
    {
      complete,
      deletionRootIdxs: [
        ...proposedDeletionSet,
        ...tombstoneRootIdxs.filter((idx) => !restorationByIdx.has(idx)),
      ],
      confirmedRootIdxs: [
        ...proposedDeletionSet,
        ...confirmedTombstoneIdxs.filter((idx) => !restorationByIdx.has(idx)),
      ],
      observedSet: observedNow,
      deletedSet,
      proposedDeletionSet,
      rootCause,
      getDeletedInputs: (idx) =>
        (affectedDeletedOverrides !== null && affectedDeletedOverrides.has(idx)
          ? affectedDeletedOverrides.get(idx)
          : nodeDeletedInputs.get(idx)) ?? EMPTY,
      getRestoredInputs: (idx) =>
        (affectedRestoredOverrides !== null && affectedRestoredOverrides.has(idx)
          ? affectedRestoredOverrides.get(idx)
          : nodeRestoredInputs.get(idx)) ?? EMPTY,
    },
    stats,
    visitBudget,
  )
  if (affected === null) return null

  const staleEdges = collectGlobalEdges(staleNodes, nodeStaleInputs)
  const unknownVersionEdges = collectGlobalEdges(unknownNodes, nodeUnknownInputs)
  const deletedInputEdges = collectGlobalEdges(deletedEdgeNodes, nodeDeletedInputs)
  const danglingReferences = collectGlobalEdges(danglingNodes, nodeDanglingInputs)
  const restoredInputEdges = collectGlobalEdges(restoredEdgeNodes, nodeRestoredInputs)

  const result = {
    complete,
    hasStaleEdges: staleEdges.length > 0,
    hasUnknownVersions: unknownVersionEdges.length > 0,
    hasDeletedInputs: deletedInputEdges.length > 0,
    hasDanglingReferences: danglingReferences.length > 0,
    hasRestoredInputs: restoredInputEdges.length > 0,
    staleEdges,
    unknownVersionEdges,
    deletedInputEdges,
    danglingReferences,
    restoredInputEdges,
    tombstones: sortedTombstones.map((idx) => tombstoneRecord(tombstones[idx], complete)),
    snapshotImpact,
    proposedChanges,
    affected,
  }
  if (unresolvedSet.size > 0) {
    result.unresolvedLineageNodes = [...unresolvedSet].sort(numAsc).map((idx) => ids[idx])
  }
  return result
}

// ---------------------------------------------------------------------------
// Alternatives shape (`evaluateAlternatives`) incremental evaluation
// ---------------------------------------------------------------------------

function isGroupSatisfiedIdx(g, freshArr) {
  const inputs = g.inputs
  if (g.mode === 'all-of') {
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i]
      if (inp.status !== EDGE_FRESH || freshArr[inp.inputIdx] === 0) return false
    }
    return true
  }
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i]
    if (inp.status === EDGE_FRESH && freshArr[inp.inputIdx] === 1) return true
  }
  return false
}

// Sparse local LFP for `provenInvalid`, matching `computeProvenInvalid` exactly.
function computeProvenInvalidSparse(state, seedDeletedSet, provableSet, stats, visitBudget) {
  const { deps, children, danglingNodes } = state
  const invalid = new Set()
  const queue = []

  for (const idx of seedDeletedSet) {
    invalid.add(idx)
    queue.push(idx)
  }

  // On complete manifests (`provableSet === null`), direct dangling-edge
  // consumers may be provenInvalid immediately.
  if (provableSet === null && danglingNodes.size > 0) {
    for (const v of danglingNodes) {
      if (invalid.has(v)) continue
      const groups = deps[v]
      let provenNow = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        let missing = 0
        for (let ii = 0; ii < g.inputs.length; ii++) {
          if (g.inputs[ii].status === EDGE_DANGLING) missing++
        }
        if (g.mode === 'all-of' ? missing > 0 : missing === g.inputs.length) {
          provenNow = true
          break
        }
      }
      if (provenNow) {
        invalid.add(v)
        queue.push(v)
      }
    }
  }

  const remainingByNode = new Map()
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi]
    stats.visitedNodes++
    if (stats.visitedNodes > visitBudget) return null
    const kids = children[u]
    for (let ki = 0; ki < kids.length; ki++) {
      const v = kids[ki]
      stats.visitedEdges++
      if (invalid.has(v)) continue
      if (provableSet !== null && !provableSet.has(v)) continue
      const groups = deps[v]
      let rem = remainingByNode.get(v)
      if (rem === undefined) {
        rem = new Int32Array(groups.length)
        for (let gi = 0; gi < groups.length; gi++) {
          const g = groups[gi]
          if (g.mode === 'all-of') {
            rem[gi] = 1
          } else {
            let missing = 0
            if (provableSet === null) {
              for (let ii = 0; ii < g.inputs.length; ii++) {
                if (g.inputs[ii].status === EDGE_DANGLING) missing++
              }
            }
            rem[gi] = g.inputs.length - missing
          }
        }
        remainingByNode.set(v, rem)
      }
      let becameInvalid = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const inp = g.inputs[ii]
          if (inp.status !== EDGE_DANGLING && inp.inputIdx === u) {
            rem[gi]--
            if (rem[gi] === 0) becameInvalid = true
            break
          }
        }
      }
      if (becameInvalid) {
        invalid.add(v)
        queue.push(v)
      }
    }
  }

  return invalid
}

function evaluateAlternativesIncremental(state, effectiveChanges, lifecycleAware, stats, visitBudget) {
  const {
    n,
    ids,
    idToIdx,
    deps,
    children,
    tombstones,
    tombstoneSet,
    unresolved,
    unresolvedSet,
    observedSet,
    staleNodes,
    unknownNodes,
    deletedEdgeNodes,
    danglingNodes,
    restoredEdgeNodes,
    nodeStaleInputs,
    nodeUnknownInputs,
    nodeDeletedInputs,
    nodeDanglingInputs,
    nodeRestoredInputs,
    allEdgesByInput,
    localLfp,
    localGfp,
    certifiedLfp,
    complete,
  } = state

  const changedIdxs = effectiveChanges.map((c) => idToIdx.get(c.id))
  const changedSet = new Set(changedIdxs)

  const proposedDeletionIdxs = []
  const deletionByIdx = new Map()
  const restorationByIdx = new Map()
  const visibilityKindByIdx = new Map()
  for (let i = 0; i < effectiveChanges.length; i++) {
    const c = effectiveChanges[i]
    const idx = changedIdxs[i]
    if (c.kind === 'delete') {
      proposedDeletionIdxs.push(idx)
      deletionByIdx.set(idx, c)
    } else if (c.kind === 'restore' || c.kind === 'reappear') {
      restorationByIdx.set(idx, c)
    } else if (c.kind === 'regainVisibility') {
      visibilityKindByIdx.set(idx, 'regainedVisibility')
    } else if (c.kind === 'loseVisibility') {
      visibilityKindByIdx.set(idx, 'lostVisibility')
    }
  }

  const sortedTombstones = tombstoneSet.size > 0 ? [...tombstoneSet].sort(numAsc) : EMPTY
  const deletionRootIdxs = [...proposedDeletionIdxs]
  for (let i = 0; i < sortedTombstones.length; i++) {
    const idx = sortedTombstones[i]
    if (!restorationByIdx.has(idx)) deletionRootIdxs.push(idx)
  }
  const deletedSet = new Set(deletionRootIdxs)

  // Overlay proposed deletedInput / restoredInput records ONLY on direct consumers.
  let proposedDeletedOverlay = null
  let proposedRestoredOverlay = null
  if (restorationByIdx.size > 0) {
    const highestConsumed = new Map()
    for (const idx of restorationByIdx.keys()) {
      const edges = allEdgesByInput.get(ids[idx])
      let maxGen = 0
      if (edges !== undefined) {
        for (const e of edges) {
          if (e.consumedGeneration > maxGen) maxGen = e.consumedGeneration
        }
      }
      highestConsumed.set(idx, maxGen)
    }
    const touchedConsumers = new Set()
    for (const idx of restorationByIdx.keys()) {
      for (const v of children[idx]) touchedConsumers.add(v)
    }
    proposedRestoredOverlay = new Map()
    for (const v of touchedConsumers) {
      const vId = ids[v]
      const list = (nodeRestoredInputs.get(v) ?? EMPTY).slice()
      const seen = new Set()
      const groups = deps[v]
      for (let gi = 0; gi < groups.length; gi++) {
        const inputs = groups[gi].inputs
        for (let ii = 0; ii < inputs.length; ii++) {
          const inp = inputs[ii]
          const u = inp.inputIdx
          const restoration = u === -1 ? undefined : restorationByIdx.get(u)
          if (restoration === undefined || seen.has(u)) continue
          seen.add(u)
          list.push({
            from: inp.id,
            to: vId,
            consumedVersion: inp.consumedVersion,
            currentVersion: restoration.to,
            consumedGeneration: inp.consumedGeneration,
            currentGeneration: nextGeneration(tombstones[u].generation, highestConsumed.get(u) ?? 0),
            restoration: restoration.kind,
            versionMatches: inp.consumedVersion === restoration.to,
            status: 'restoredInput',
            approvalInvalidated: true,
            proposed: true,
          })
        }
      }
      proposedRestoredOverlay.set(v, list)
    }
  }
  if (proposedDeletionIdxs.length > 0) {
    const touchedConsumers = new Set()
    for (let i = 0; i < proposedDeletionIdxs.length; i++) {
      for (const v of children[proposedDeletionIdxs[i]]) touchedConsumers.add(v)
    }
    proposedDeletedOverlay = new Map()
    for (const v of touchedConsumers) {
      const vId = ids[v]
      const list = (nodeDeletedInputs.get(v) ?? EMPTY).slice()
      const seen = new Set()
      const groups = deps[v]
      for (let gi = 0; gi < groups.length; gi++) {
        const inputs = groups[gi].inputs
        for (let ii = 0; ii < inputs.length; ii++) {
          const inp = inputs[ii]
          const u = inp.inputIdx
          const deletion = u === -1 ? undefined : deletionByIdx.get(u)
          if (deletion === undefined || seen.has(u)) continue
          seen.add(u)
          list.push({
            from: inp.id,
            to: vId,
            consumedVersion: inp.consumedVersion,
            deletedFromVersion: deletion.from,
            tombstoneAt: deletion.tombstoneAt,
            status: 'deletedInput',
            confirmed: true,
            proposed: true,
          })
        }
      }
      proposedDeletedOverlay.set(v, list)
    }
  }

  const getDeletedInputs = (v) =>
    (proposedDeletedOverlay !== null && proposedDeletedOverlay.has(v)
      ? proposedDeletedOverlay.get(v)
      : nodeDeletedInputs.get(v)) ?? EMPTY
  const getRestoredInputs = (v) =>
    (proposedRestoredOverlay !== null && proposedRestoredOverlay.has(v)
      ? proposedRestoredOverlay.get(v)
      : nodeRestoredInputs.get(v)) ?? EMPTY

  let undoLocalLfp = null
  let undoLocalGfp = null
  let undoCertLfp = null

  try {
    let lfpChanged = EMPTY
    let gfpRemoved = EMPTY

    if (changedIdxs.length > 0) {
      const isLocalBlocked = (idx) => unresolved[idx] === 1 || changedSet.has(idx)
      const lfpRes = localLfp.update(changedIdxs, isLocalBlocked, {
        commit: false,
        visitBudget,
        stats,
      })
      undoLocalLfp = lfpRes.undo
      if (lfpRes.overflow) return null
      lfpChanged = lfpRes.changedNodes

      const gfpRes = localGfp.removeSpeculative(changedIdxs, { visitBudget, stats })
      undoLocalGfp = gfpRes.undo
      if (gfpRes.overflow) return null
      gfpRemoved = gfpRes.removed
    }

    // Update unresolvedCycleSet for this evaluation without scanning all N nodes.
    let unresolvedCycleSet = state.unresolvedCycleSet
    if (changedIdxs.length > 0) {
      unresolvedCycleSet = new Set(state.unresolvedCycleSet)
      for (const idx of lfpChanged) {
        if (localGfp.inGfp[idx] === 1 && localLfp.grounded[idx] === 0) unresolvedCycleSet.add(idx)
        else unresolvedCycleSet.delete(idx)
      }
      for (let i = 0; i < gfpRemoved.length; i++) {
        unresolvedCycleSet.delete(gfpRemoved[i])
      }
    }
    const unresolvedCycleNodes =
      unresolvedCycleSet.size === 0 ? [] : [...unresolvedCycleSet].sort(numAsc).map((idx) => ids[idx])

    let observedNow = observedSet
    if (!complete && observedSet.size > 0 && changedIdxs.length > 0) {
      observedNow = new Set(observedSet)
      for (let i = 0; i < changedIdxs.length; i++) observedNow.delete(changedIdxs[i])
    }

    let freshEngine = localLfp
    if (!complete) {
      freshEngine = certifiedLfp
      if (changedIdxs.length > 0 && observedSet.size > 0) {
        const certSeeds = []
        for (let i = 0; i < changedIdxs.length; i++) {
          if (observedSet.has(changedIdxs[i])) certSeeds.push(changedIdxs[i])
        }
        if (certSeeds.length > 0) {
          const isCertBlocked = (idx) => !observedNow.has(idx)
          const certRes = certifiedLfp.update(certSeeds, isCertBlocked, {
            commit: false,
            visitBudget,
            stats,
          })
          undoCertLfp = certRes.undo
          if (certRes.overflow) return null
        }
      }
    }

    const freshArr = freshEngine.grounded

    // Compute affectedSet sparsely (zero O(N) scan!).
    const affectedSet = new Set()
    if (complete) {
      for (const idx of localLfp.nonFreshLive) affectedSet.add(idx)
      for (const idx of restorationByIdx.keys()) affectedSet.add(idx)
    } else {
      const disturbQueue = []
      for (let i = 0; i < changedIdxs.length; i++) {
        const idx = changedIdxs[i]
        if (!affectedSet.has(idx)) {
          affectedSet.add(idx)
          disturbQueue.push(idx)
        }
      }
      const disturbCands = new Set()
      for (const idx of staleNodes) disturbCands.add(idx)
      for (const idx of unknownNodes) disturbCands.add(idx)
      for (const idx of unresolvedCycleSet) disturbCands.add(idx)
      for (const idx of unresolvedSet) disturbCands.add(idx)
      for (const idx of restoredEdgeNodes) disturbCands.add(idx)
      for (const idx of deletedEdgeNodes) disturbCands.add(idx)
      for (const idx of danglingNodes) disturbCands.add(idx)
      if (proposedRestoredOverlay !== null) {
        for (const idx of proposedRestoredOverlay.keys()) disturbCands.add(idx)
      }
      if (proposedDeletedOverlay !== null) {
        for (const idx of proposedDeletedOverlay.keys()) disturbCands.add(idx)
      }
      if (disturbCands.size > 0) {
        const sortedCands = [...disturbCands].sort(numAsc)
        for (let i = 0; i < sortedCands.length; i++) {
          const idx = sortedCands[i]
          if (affectedSet.has(idx) || freshArr[idx] === 1) continue
          affectedSet.add(idx)
          disturbQueue.push(idx)
        }
      }
      for (let qi = 0; qi < disturbQueue.length; qi++) {
        const u = disturbQueue[qi]
        stats.visitedNodes++
        if (stats.visitedNodes > visitBudget) return null
        const kids = children[u]
        for (let ki = 0; ki < kids.length; ki++) {
          const next = kids[ki]
          stats.visitedEdges++
          if (affectedSet.has(next) || freshArr[next] === 1) continue
          affectedSet.add(next)
          disturbQueue.push(next)
        }
      }
    }

    if (affectedSet.size > visitBudget) return null

    // Precompute unsatisfied groups & causal inputs per affected node.
    const unsatisfiedGroupsByNode = new Map()
    const causalInputsByNode = new Map()
    for (const idx of affectedSet) {
      const groups = deps[idx]
      const unsat = []
      const causal = new Set()
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        if (!isGroupSatisfiedIdx(g, freshArr)) {
          unsat.push(gi)
          const inputs = g.inputs
          for (let ii = 0; ii < inputs.length; ii++) {
            const inp = inputs[ii]
            if (inp.status !== EDGE_FRESH || freshArr[inp.inputIdx] === 0) {
              causal.add(inp.id)
            }
          }
        }
      }
      if (
        unsat.length === 0 &&
        !complete &&
        !observedNow.has(idx) &&
        !changedSet.has(idx) &&
        !deletedSet.has(idx) &&
        unresolved[idx] === 0
      ) {
        for (let gi = 0; gi < groups.length; gi++) {
          const inputs = groups[gi].inputs
          for (let ii = 0; ii < inputs.length; ii++) {
            const inp = inputs[ii]
            if (inp.status !== EDGE_FRESH || freshArr[inp.inputIdx] === 0) {
              causal.add(inp.id)
            }
          }
        }
      }
      unsatisfiedGroupsByNode.set(idx, unsat)
      causalInputsByNode.set(idx, causal)
    }

    // Pull recorded tombstones into affectedSet if causally referenced.
    for (let i = 0; i < sortedTombstones.length; i++) {
      const idx = sortedTombstones[i]
      if (affectedSet.has(idx)) continue
      const tId = ids[idx]
      const kids = children[idx]
      for (let ki = 0; ki < kids.length; ki++) {
        const child = kids[ki]
        if (affectedSet.has(child) && causalInputsByNode.get(child).has(tId)) {
          affectedSet.add(idx)
          unsatisfiedGroupsByNode.set(idx, [])
          causalInputsByNode.set(idx, new Set())
          break
        }
      }
    }

    // ProvenInvalid sparse LFP.
    let provenInvalidSet = new Set()
    if (complete && lifecycleAware) {
      provenInvalidSet = computeProvenInvalidSparse(state, deletedSet, null, stats, visitBudget)
      if (provenInvalidSet === null) return null
    } else if (!complete) {
      const confirmedSet = new Set()
      for (let i = 0; i < deletionRootIdxs.length; i++) {
        const idx = deletionRootIdxs[i]
        if (deletionByIdx.has(idx) || isConfirmedAbsent(tombstones[idx], complete)) {
          confirmedSet.add(idx)
        }
      }
      if (confirmedSet.size > 0) {
        provenInvalidSet = computeProvenInvalidSparse(
          state,
          confirmedSet,
          observedNow,
          stats,
          visitBudget,
        )
        if (provenInvalidSet === null) return null
      }
    }

    // Witness BFS + Kosaraju SCCs over sorted affectedSet.
    const sortedAffected = affectedSet.size > 0 ? [...affectedSet].sort(numAsc) : EMPTY
    const parent = new Map()
    const originMap = new Map()
    const orderedAffected = []

    function bfsOverAffected(seedList, allowed) {
      const start = orderedAffected.length
      for (let i = 0; i < seedList.length; i++) {
        const { idx, origin } = seedList[i]
        if (!affectedSet.has(idx) || parent.has(idx)) continue
        if (allowed !== null && !allowed.has(idx)) continue
        parent.set(idx, -1)
        originMap.set(idx, origin)
        orderedAffected.push(idx)
      }
      for (let i = start; i < orderedAffected.length; i++) {
        const u = orderedAffected[i]
        const uId = ids[u]
        const uProven = provenInvalidSet.has(u)
        const kids = children[u]
        for (let ki = 0; ki < kids.length; ki++) {
          const next = kids[ki]
          if (!affectedSet.has(next) || parent.has(next)) continue
          if (allowed !== null && !allowed.has(next)) continue
          if (provenInvalidSet.has(next) && !uProven) continue
          if (!causalInputsByNode.get(next).has(uId)) continue
          parent.set(next, u)
          originMap.set(next, null)
          orderedAffected.push(next)
        }
      }
    }

    // Phase A: deletion roots.
    bfsOverAffected(
      deletionRootIdxs.map((idx) => ({ idx, origin: null })),
      null,
    )
    const deletionReached = new Set(orderedAffected)

    // Phase A2: complete manifest dangling provenInvalid roots.
    if (complete && provenInvalidSet.size > 0 && danglingNodes.size > 0) {
      const danglingProvenSeeds = []
      for (let i = 0; i < sortedAffected.length; i++) {
        const idx = sortedAffected[i]
        if (!provenInvalidSet.has(idx) || parent.has(idx)) continue
        const dList = nodeDanglingInputs.get(idx)
        if (dList === undefined) continue
        const causal = causalInputsByNode.get(idx)
        const firstDangling = dList.find((e) => causal.has(e.from))
        if (firstDangling !== undefined) {
          danglingProvenSeeds.push({
            idx,
            origin: { kind: 'danglingReference', from: firstDangling.from },
          })
        }
      }
      if (danglingProvenSeeds.length > 0) {
        bfsOverAffected(danglingProvenSeeds, provenInvalidSet)
      }
    }

    // Phase B: changedIds then sortedAffected snapshot seeds.
    const initialSeeds = []
    for (let i = 0; i < changedIdxs.length; i++) {
      initialSeeds.push({ idx: changedIdxs[i], origin: null })
    }
    for (let i = 0; i < sortedAffected.length; i++) {
      const idx = sortedAffected[i]
      if (changedSet.has(idx) || parent.has(idx)) continue
      const causal = causalInputsByNode.get(idx)
      const firstDangling = (nodeDanglingInputs.get(idx) ?? EMPTY).find((e) => causal.has(e.from))
      const firstRestored = getRestoredInputs(idx).find((e) => !e.proposed && causal.has(e.from))
      const firstStale = (nodeStaleInputs.get(idx) ?? EMPTY).find((e) => causal.has(e.from))
      const firstUnknown = (nodeUnknownInputs.get(idx) ?? EMPTY).find((e) => causal.has(e.from))
      if (firstDangling !== undefined) {
        initialSeeds.push({ idx, origin: { kind: 'danglingReference', from: firstDangling.from } })
      } else if (firstRestored !== undefined) {
        initialSeeds.push({ idx, origin: { kind: 'restoredInput', from: firstRestored.from } })
      } else if (firstStale !== undefined) {
        initialSeeds.push({ idx, origin: { kind: 'staleEdge', from: firstStale.from } })
      } else if (firstUnknown !== undefined) {
        initialSeeds.push({ idx, origin: { kind: 'unknownVersionEdge', from: firstUnknown.from } })
      } else if (unresolved[idx] === 1) {
        initialSeeds.push({ idx, origin: null })
      }
    }
    bfsOverAffected(initialSeeds, null)

    // Phase C: iterative Kosaraju SCCs on remaining unseeded affected nodes.
    const remaining = []
    for (let i = 0; i < sortedAffected.length; i++) {
      const idx = sortedAffected[i]
      if (!parent.has(idx)) remaining.push(idx)
    }
    if (remaining.length > 0) {
      const remSet = new Set(remaining)
      const fwd = new Map()
      const rev = new Map()
      for (let i = 0; i < remaining.length; i++) {
        fwd.set(remaining[i], [])
        rev.set(remaining[i], [])
      }
      for (let i = 0; i < remaining.length; i++) {
        const v = remaining[i]
        const causal = causalInputsByNode.get(v)
        for (const uId of causal) {
          const u = idToIdx.get(uId)
          if (u === undefined || !remSet.has(u)) continue
          fwd.get(u).push(v)
          rev.get(v).push(u)
        }
      }
      const visited = new Set()
      const finishOrder = []
      for (let i = 0; i < remaining.length; i++) {
        const start = remaining[i]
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
          const rList = rev.get(cur)
          for (let ri = 0; ri < rList.length; ri++) {
            const prev = rList[ri]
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
        for (let mi = 0; mi < members.length; mi++) {
          const rList = rev.get(members[mi])
          for (let ri = 0; ri < rList.length; ri++) {
            if (compId.get(rList[ri]) !== cid) {
              isSource = false
              break
            }
          }
          if (!isSource) break
        }
        if (!isSource) continue
        let seedIdx = members[0]
        for (let mi = 1; mi < members.length; mi++) {
          if (members[mi] < seedIdx) seedIdx = members[mi]
        }
        const memberSet = new Set(members)
        const causal = causalInputsByNode.get(seedIdx)
        const groups = deps[seedIdx]
        let cycleFrom = null
        let fallbackFrom = null
        for (let gi = 0; gi < groups.length; gi++) {
          const inputs = groups[gi].inputs
          for (let ii = 0; ii < inputs.length; ii++) {
            const inp = inputs[ii]
            if (!causal.has(inp.id)) continue
            if (fallbackFrom === null) fallbackFrom = inp.id
            if (inp.inputIdx !== -1 && memberSet.has(inp.inputIdx)) {
              cycleFrom = inp.id
              break
            }
          }
          if (cycleFrom !== null) break
        }
        const chosen = cycleFrom ?? fallbackFrom
        sourceSeeds.push({
          idx: seedIdx,
          origin: chosen !== null ? { kind: 'unresolvedCycle', from: chosen } : null,
        })
      }
      sourceSeeds.sort((a, b) => a.idx - b.idx)
      for (let i = 0; i < sourceSeeds.length; i++) {
        bfsOverAffected([sourceSeeds[i]], null)
      }
    }

    const affected = orderedAffected.map((idx) => {
      const unsatisfiedGroups = unsatisfiedGroupsByNode.get(idx)
      const causal = causalInputsByNode.get(idx)
      const reasons = []
      const isDeleted = deletedSet.has(idx)
      const delInputs = getDeletedInputs(idx)
      let hasDeletedInput = false
      for (let i = 0; i < delInputs.length; i++) {
        const rec = delInputs[i]
        const u = idToIdx.get(rec.from)
        if (u !== undefined && deletedSet.has(u) && causal.has(rec.from)) {
          hasDeletedInput = true
          break
        }
      }
      const restInputs = getRestoredInputs(idx)
      const stInputs = nodeStaleInputs.get(idx) ?? EMPTY
      const unkInputs = nodeUnknownInputs.get(idx) ?? EMPTY
      const dangInputs = nodeDanglingInputs.get(idx) ?? EMPTY
      const hasAnyRestoredInput = restInputs.length > 0
      const hasAnyLapsedInput = stInputs.some((e) => e.lapsed === true)
      const hasCausalRestoredInput = restInputs.some((e) => causal.has(e.from))
      const hasCausalDangling = dangInputs.some((e) => causal.has(e.from))
      const hasCausalStale = stInputs.some((e) => causal.has(e.from))
      const hasCausalUnknown = unkInputs.some((e) => causal.has(e.from))
      if (isDeleted) reasons.push('deletedNode')
      if (hasDeletedInput) reasons.push('deletedInput')
      if (hasCausalDangling) reasons.push('danglingReference')
      if (deletionReached.has(idx) && !isDeleted && !hasDeletedInput) {
        reasons.push('deletedUpstream')
      }
      if (restorationByIdx.has(idx)) reasons.push('restoredNode')
      if (unresolved[idx] === 1) reasons.push('unresolvedLineage')
      if (hasCausalRestoredInput) reasons.push('restoredInput')
      if (visibilityKindByIdx.has(idx)) reasons.push(visibilityKindByIdx.get(idx))
      if (changedSet.has(idx)) reasons.push('proposedChange')
      if (hasCausalStale) reasons.push('staleEdge')
      if (hasCausalUnknown) reasons.push('unknownVersionEdge')
      if (unresolvedCycleSet.has(idx)) reasons.push('unresolvedCycle')
      if (unsatisfiedGroups.length > 0) reasons.push('unsatisfiedGroup')
      if (!complete && localLfp.grounded[idx] === 1) reasons.push('incompleteCoverage')

      const origin = originMap.get(idx)
      const provenInvalid = provenInvalidSet.has(idx)
      const p = parent.get(idx)
      const entry = {
        id: ids[idx],
        via: p === -1 ? null : ids[p],
        origin: origin ? { ...origin } : null,
        assessment: provenInvalid ? 'provenInvalid' : 'possibleImpact',
        provenInvalid,
        reasons,
        unsatisfiedGroups,
      }
      if (lifecycleAware) entry.approvalInvalidated = hasAnyRestoredInput || hasAnyLapsedInput
      return entry
    })

    // Sparse `preserved`: fresh consumers of affectedSet union fresh nodes with any non-fresh edge.
    const preserved = []
    if (freshEngine.freshCount > 0) {
      const presCands = new Set()
      for (const u of affectedSet) {
        const kids = children[u]
        for (let ki = 0; ki < kids.length; ki++) {
          const v = kids[ki]
          if (freshArr[v] === 1) presCands.add(v)
        }
      }
      for (const v of staleNodes) if (freshArr[v] === 1) presCands.add(v)
      for (const v of unknownNodes) if (freshArr[v] === 1) presCands.add(v)
      for (const v of deletedEdgeNodes) if (freshArr[v] === 1) presCands.add(v)
      for (const v of danglingNodes) if (freshArr[v] === 1) presCands.add(v)
      for (const v of restoredEdgeNodes) if (freshArr[v] === 1) presCands.add(v)

      if (presCands.size > 0) {
        const sortedPres = [...presCands].sort(numAsc)
        for (let i = 0; i < sortedPres.length; i++) {
          const v = sortedPres[i]
          const groups = deps[v]
          const disturbedSet = new Set()
          const disturbedInputs = []
          const preservedBy = []
          for (let gi = 0; gi < groups.length; gi++) {
            const g = groups[gi]
            const inputs = g.inputs
            let groupDisturbed = false
            for (let ii = 0; ii < inputs.length; ii++) {
              const inp = inputs[ii]
              const isDisturbed =
                (inp.inputIdx !== -1 && affectedSet.has(inp.inputIdx)) || inp.status !== EDGE_FRESH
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
              for (let ii = 0; ii < inputs.length; ii++) {
                const inp = inputs[ii]
                if (inp.status === EDGE_FRESH && freshArr[inp.inputIdx] === 1) {
                  freshInputs.push(inp.id)
                }
              }
              preservedBy.push({ groupIndex: gi, mode: g.mode, freshInputs })
            }
          }
          if (disturbedInputs.length > 0) {
            preserved.push({ id: ids[v], disturbedInputs, preservedBy })
          }
        }
      }
    }

    // Materialize `fresh` (preallocated typed-array scan: < 1 ms for 100k nodes).
    const freshCount = freshEngine.freshCount
    const fresh = new Array(freshCount)
    let fi = 0
    if (freshCount > 0) {
      for (let i = 0; i < n; i++) {
        if (freshArr[i] === 1) fresh[fi++] = ids[i]
      }
    }

    const staleEdges = collectGlobalEdges(staleNodes, nodeStaleInputs)
    const unknownVersionEdges = collectGlobalEdges(unknownNodes, nodeUnknownInputs)

    if (!lifecycleAware) {
      return {
        complete,
        cycleSemantics: 'least-fixed-point-grounding',
        staleEdges,
        unknownVersionEdges,
        affected,
        preserved,
        fresh,
        unresolvedCycleNodes,
      }
    }

    const provenInvalidNodes =
      provenInvalidSet.size === 0 ? [] : [...provenInvalidSet].sort(numAsc).map((idx) => ids[idx])

    const possibleSet = new Set()
    for (const idx of affectedSet) {
      if (!provenInvalidSet.has(idx) && freshArr[idx] === 0) possibleSet.add(idx)
    }
    for (let i = 0; i < sortedTombstones.length; i++) {
      const idx = sortedTombstones[i]
      if (!provenInvalidSet.has(idx) && freshArr[idx] === 0) possibleSet.add(idx)
    }
    const possibleImpactNodes =
      possibleSet.size === 0 ? [] : [...possibleSet].sort(numAsc).map((idx) => ids[idx])

    let uncertifiedNodes
    if (complete) {
      // On complete manifests, every non-fresh non-tombstone node is in affectedSet.
      uncertifiedNodes = []
    } else {
      uncertifiedNodes = []
      for (let i = 0; i < n; i++) {
        if (
          !provenInvalidSet.has(i) &&
          freshArr[i] === 0 &&
          !affectedSet.has(i) &&
          tombstones[i] === null
        ) {
          uncertifiedNodes.push(ids[i])
        }
      }
    }

    // Share frozen grounding records to avoid 100k per-call object allocations.
    const grounding = new Array(freshCount)
    if (freshCount > 0) {
      const records = freshEngine.groundingRecords
      let gi = 0
      for (let i = 0; i < n; i++) {
        if (freshArr[i] === 1) grounding[gi++] = records[i]
      }
    }

    const result = {
      complete,
      cycleSemantics: 'least-fixed-point-grounding',
      staleEdges,
      unknownVersionEdges,
      deletedInputEdges: collectGlobalEdges(deletedEdgeNodes, nodeDeletedInputs),
      danglingReferences: collectGlobalEdges(danglingNodes, nodeDanglingInputs),
      restoredInputEdges: collectGlobalEdges(restoredEdgeNodes, nodeRestoredInputs),
      tombstones: sortedTombstones.map((idx) => tombstoneRecord(tombstones[idx], complete)),
      affected,
      preserved,
      fresh,
      unresolvedCycleNodes,
      provenInvalidNodes,
      possibleImpactNodes,
      uncertifiedNodes,
      grounding,
    }
    if (unresolvedSet.size > 0) {
      result.unresolvedLineageNodes = [...unresolvedSet].sort(numAsc).map((idx) => ids[idx])
    }
    return result
  } finally {
    if (undoCertLfp !== null) undoCertLfp()
    if (undoLocalGfp !== null) undoLocalGfp()
    if (undoLocalLfp !== null) undoLocalLfp()
  }
}

// ---------------------------------------------------------------------------
// Public constructor: `createIncrementalGraph(graph, options?)`
// ---------------------------------------------------------------------------

export function createIncrementalGraph(graph, options = {}) {
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!HANDLE_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }
  const { shape: requestedShape } = options
  if (requestedShape !== undefined && !SHAPES.has(requestedShape)) {
    throw new Error('invalid options')
  }

  const { scope, nodes, complete, reportDangling, lifecycleOptIn, strictApprovals } =
    validateGraphShell(graph, [], 'invalid graph')
  const rawNodes = readArray(nodes).map(readRawNodeOnce)

  // Determine shape: explicit option wins; otherwise infer like `readSnapshot`.
  let shape = requestedShape ?? null
  if (shape === null) {
    for (let i = 0; i < rawNodes.length; i++) {
      const raw = rawNodes[i]
      if (raw.tombstone) continue
      const s = shapeOfRawNode(raw)
      if (s === null) continue
      if (shape === null) shape = s
      else if (shape !== s) throw new Error('invalid node')
    }
    if (shape === null) {
      for (let i = 0; i < rawNodes.length; i++) {
        const raw = rawNodes[i]
        if (!raw.tombstone) continue
        if (Array.isArray(raw.groups) || Array.isArray(raw.formerGroups)) shape = 'alternatives'
        else if (shape === null) shape = shapeOfRawNode({ inputs: raw.formerInputs })
      }
    }
    if (shape === null) shape = 'versioned'
  }

  const initialShape = shape
  const n = rawNodes.length
  const ids = new Array(n)
  const idToIdx = new Map()
  const versions = new Array(n)
  const versionsMap = new Map()
  const tombstones = new Array(n).fill(null)
  const tombstonesMap = new Map()
  const tombstoneSet = new Set()
  const generations = new Array(n).fill(0)
  const restorations = new Array(n).fill(null)
  const unresolved = new Uint8Array(n)
  const unresolvedSet = new Set()
  const evidence = new Array(n).fill(null)
  const observedSet = new Set()
  const depKey = new Array(n).fill(null)
  const deps = new Array(n)
  const resolvedStandardInputs = shape === 'standard' ? new Array(n) : null
  const children = Array.from({ length: n }, () => [])
  const allEdgesByInput = shape === 'standard' ? null : new Map()

  let initialExplicitZeroGeneration = false
  let nonZeroGenCount = 0
  let lapsedEdgeCount = 0
  let evidenceCount = 0
  let totalDeclaredEdges = 0

  for (let i = 0; i < n; i++) {
    const raw = rawNodes[i]
    if (raw.generation !== undefined || raw.restoration !== undefined) {
      if (raw.generation === 0 && raw.restoration === undefined) {
        initialExplicitZeroGeneration = true
      }
    }
    if (raw.tombstone) {
      const tomb = parseTombstone(scope, shape, {
        nodeScope: raw.scope,
        id: raw.id,
        version: raw.version,
        inputs: raw.inputs,
        groups: raw.groups,
        deletedFromVersion: raw.deletedFromVersion,
        tombstoneAt: raw.tombstoneAt,
        generation: raw.generation,
        lineage: raw.lineage,
        formerInputs: raw.formerInputs,
        formerGroups: raw.formerGroups,
        evidence: raw.evidence,
      })
      if (idToIdx.has(raw.id) || raw.restoration !== undefined) throw new Error('invalid node')
      ids[i] = raw.id
      idToIdx.set(raw.id, i)
      versions[i] = null
      versionsMap.set(raw.id, null)
      tombstones[i] = tomb
      tombstonesMap.set(raw.id, tomb)
      tombstoneSet.add(i)
      generations[i] = tomb.generation
      if (tomb.generation > 0) nonZeroGenCount++
      if (tomb.evidence !== null) evidenceCount++
      depKey[i] = Array.isArray(raw.groups) ? 'groups' : Array.isArray(raw.inputs) ? 'inputs' : null
      deps[i] = []
      if (shape === 'standard') resolvedStandardInputs[i] = []
      if (tomb.former !== null) {
        totalDeclaredEdges += countDepsEdges(shape, tomb.former.deps)
        if (allEdgesByInput !== null) {
          forEachFormerEdge(tomb, (e) => indexEdgeInto(allEdgesByInput, e))
        }
      }
      continue
    }

    if (raw.scope !== scope || !isNonEmptyCode(raw.id) || idToIdx.has(raw.id)) {
      throw new Error('invalid node')
    }
    if (shape === 'alternatives') {
      if (!Array.isArray(raw.groups)) throw new Error('invalid node')
    } else if (!Array.isArray(raw.inputs)) {
      throw new Error('invalid node')
    }

    if (shape === 'standard' || complete) {
      if (!isNonEmptyCode(raw.version)) throw new Error('invalid node')
    } else if (!isOptionalVersion(raw.version)) {
      throw new Error('invalid node')
    }

    const gen = parseGeneration(raw.generation, 'invalid node')
    const rest = parseRestoration(raw.restoration, gen)
    const isUnres = parseLineage(raw, raw.inputs, raw.groups)
    const ev = parseEvidence(raw.evidence, {
      isTombstone: false,
      version: raw.version,
      unresolved: isUnres,
      complete,
    })

    let parsedDeps
    if (shape === 'standard') {
      const seen = new Set()
      parsedDeps = []
      for (let j = 0; j < raw.inputs.length; j++) {
        const inpId = raw.inputs[j]
        if (seen.has(inpId)) throw new Error('invalid node')
        seen.add(inpId)
        parsedDeps.push(inpId)
      }
    } else if (shape === 'versioned') {
      const seen = new Set()
      parsedDeps = []
      for (let j = 0; j < raw.inputs.length; j++) {
        const inp = raw.inputs[j]
        if (!isRecord(inp)) throw new Error('invalid edge')
        const {
          id: inpId,
          consumedVersion,
          consumedGeneration: rawCG,
          lapsed: rawLapsed,
        } = inp
        if (!isNonEmptyCode(inpId) || !isOptionalVersion(consumedVersion)) {
          throw new Error('invalid edge')
        }
        if (rawLapsed !== undefined && typeof rawLapsed !== 'boolean') {
          throw new Error('invalid edge')
        }
        const lapsed = rawLapsed === true
        if (lapsed) lapsedEdgeCount++
        const cg = parseGeneration(rawCG, 'invalid edge')
        if (rawCG !== undefined && cg === 0) initialExplicitZeroGeneration = true
        if (cg > 0) nonZeroGenCount++
        if (seen.has(inpId)) throw new Error('invalid node')
        seen.add(inpId)
        const edge = {
          id: inpId,
          inputIdx: -1,
          consumedVersion: normalizeOptionalVersion(consumedVersion),
          consumedGeneration: cg,
          lapsed,
          status: EDGE_FRESH,
        }
        parsedDeps.push(edge)
        indexEdgeInto(allEdgesByInput, edge)
      }
    } else {
      const inputVer = new Map()
      let inputGen = null
      const inputLapsed = new Map()
      parsedDeps = []
      for (let gi = 0; gi < raw.groups.length; gi++) {
        const g = raw.groups[gi]
        if (!isRecord(g)) throw new Error('invalid group')
        const { mode, inputs: rawInputs } = g
        const groupInputs = readArray(rawInputs)
        if ((mode !== 'all-of' && mode !== 'any-of') || !Array.isArray(groupInputs) || groupInputs.length === 0) {
          throw new Error('invalid group')
        }
        const seenInGroup = new Set()
        const normInputs = []
        for (let ii = 0; ii < groupInputs.length; ii++) {
          const inp = groupInputs[ii]
          if (!isRecord(inp)) throw new Error('invalid edge')
          const {
            id: inpId,
            consumedVersion: rawCV,
            consumedGeneration: rawCG,
            lapsed: rawLapsed,
          } = inp
          if (!isNonEmptyCode(inpId) || !isOptionalVersion(rawCV)) {
            throw new Error('invalid edge')
          }
          if (rawLapsed !== undefined && typeof rawLapsed !== 'boolean') {
            throw new Error('invalid edge')
          }
          const lapsed = rawLapsed === true
          if (lapsed) lapsedEdgeCount++
          let cg = 0
          if (rawCG !== undefined) {
            cg = parseGeneration(rawCG, 'invalid edge')
            if (cg === 0) initialExplicitZeroGeneration = true
            else nonZeroGenCount++
            if (inputGen === null) inputGen = new Map()
          }
          if (seenInGroup.has(inpId)) throw new Error('invalid group')
          seenInGroup.add(inpId)
          const cv = normalizeOptionalVersion(rawCV)
          if (inputVer.has(inpId)) {
            const priorGen = inputGen === null ? 0 : (inputGen.get(inpId) ?? 0)
            const priorLapsed = inputLapsed.get(inpId) ?? false
            if (inputVer.get(inpId) !== cv || priorGen !== cg || priorLapsed !== lapsed) {
              throw new Error('invalid group')
            }
          } else {
            inputVer.set(inpId, cv)
            if (cg !== 0) inputGen.set(inpId, cg)
            if (lapsed) inputLapsed.set(inpId, true)
          }
          const edge = {
            id: inpId,
            inputIdx: -1,
            consumedVersion: cv,
            consumedGeneration: cg,
            lapsed,
            status: EDGE_FRESH,
          }
          normInputs.push(edge)
          indexEdgeInto(allEdgesByInput, edge)
        }
        parsedDeps.push({ mode, inputs: normInputs })
      }
    }

    ids[i] = raw.id
    idToIdx.set(raw.id, i)
    const ver = normalizeOptionalVersion(raw.version)
    versions[i] = ver
    versionsMap.set(raw.id, ver)
    generations[i] = gen
    if (gen > 0) nonZeroGenCount++
    restorations[i] = rest
    if (isUnres) {
      unresolved[i] = 1
      unresolvedSet.add(i)
    }
    evidence[i] = ev
    if (ev !== null) evidenceCount++
    if (ev === 'observed') observedSet.add(i)
    depKey[i] = shape === 'alternatives' ? 'groups' : 'inputs'
    deps[i] = parsedDeps
    totalDeclaredEdges += countDepsEdges(shape, parsedDeps)
  }

  // Validate edge resolution and build `children` in exact declaration order.
  for (let v = 0; v < n; v++) {
    if (tombstones[v] !== null) continue
    if (shape === 'standard') {
      const list = deps[v]
      for (let i = 0; i < list.length; i++) {
        const inpId = list[i]
        const u = idToIdx.get(inpId)
        if (u !== undefined) {
          children[u].push(v)
        } else if (!reportDangling || !isNonEmptyCode(inpId)) {
          throw new Error('unresolved edge')
        }
      }
    } else if (shape === 'versioned') {
      const list = deps[v]
      for (let i = 0; i < list.length; i++) {
        const e = list[i]
        const u = idToIdx.get(e.id)
        if (u !== undefined) {
          e.inputIdx = u
          children[u].push(v)
        } else if (!reportDangling) {
          throw new Error('unresolved edge')
        } else {
          e.inputIdx = -1
        }
      }
    } else {
      const groups = deps[v]
      const seenChild = new Set()
      for (let gi = 0; gi < groups.length; gi++) {
        const inputs = groups[gi].inputs
        for (let ii = 0; ii < inputs.length; ii++) {
          const e = inputs[ii]
          const u = idToIdx.get(e.id)
          if (u !== undefined) {
            e.inputIdx = u
            if (!seenChild.has(u)) {
              seenChild.add(u)
              children[u].push(v)
            }
          } else if (!reportDangling) {
            throw new Error('unresolved edge')
          } else {
            e.inputIdx = -1
          }
        }
      }
    }
  }

  const state = {
    scope,
    complete,
    reportDangling,
    lifecycleOptIn,
    strictApprovals,
    shape,
    n,
    ids,
    idToIdx,
    versions,
    versionsMap,
    tombstones,
    tombstonesMap,
    tombstoneSet,
    generations,
    restorations,
    unresolved,
    unresolvedSet,
    evidence,
    observedSet,
    depKey,
    deps,
    resolvedStandardInputs,
    children,
    allEdgesByInput,
    staleNodes: new Set(),
    unknownNodes: new Set(),
    deletedEdgeNodes: new Set(),
    danglingNodes: new Set(),
    restoredEdgeNodes: new Set(),
    nodeStaleInputs: new Map(),
    nodeUnknownInputs: new Map(),
    nodeDeletedInputs: new Map(),
    nodeDanglingInputs: new Map(),
    nodeRestoredInputs: new Map(),
    initialExplicitZeroGeneration,
    nonZeroGenCount,
    lapsedEdgeCount,
    evidenceCount,
    totalDeclaredEdges,
    cachedSnapshotImpactNonLifecycle: null,
    cachedSnapshotImpactLifecycle: null,
    driftSnapshot: null,
    hasInvalidGeneration: false,
    localLfp: null,
    localGfp: null,
    certifiedLfp: null,
    unresolvedCycleSet: null,
  }

  for (let v = 0; v < n; v++) reclassifyConsumer(state, v)

  const visitBudget = Math.max(8192, n >> 2)
  const compactThreshold = Math.max(4096, n >> 4)

  if (shape === 'alternatives') {
    state.localLfp = new LfpEngine(state, complete)
    state.localGfp = new GfpEngine(state)
    state.localLfp.buildFull((idx) => unresolved[idx] === 1)
    state.localGfp.buildFull((idx) => unresolved[idx] === 1)
    state.unresolvedCycleSet = new Set()
    for (let i = 0; i < n; i++) {
      if (state.localGfp.inGfp[i] === 1 && state.localLfp.grounded[i] === 0) {
        state.unresolvedCycleSet.add(i)
      }
    }
    if (!complete) {
      state.certifiedLfp = new LfpEngine(state, false)
      state.certifiedLfp.buildFull((idx) => !observedSet.has(idx))
    }
  }

  let lastStats = { mode: 'incremental', visitedNodes: 0, visitedEdges: 0 }

  function rebuildAltEnginesFull() {
    state.localLfp.buildFull((idx) => state.unresolved[idx] === 1)
    state.localGfp.buildFull((idx) => state.unresolved[idx] === 1)
    state.unresolvedCycleSet.clear()
    for (let i = 0; i < state.n; i++) {
      if (state.localGfp.inGfp[i] === 1 && state.localLfp.grounded[i] === 0) {
        state.unresolvedCycleSet.add(i)
      }
    }
    if (!state.complete) {
      state.certifiedLfp.buildFull((idx) => !state.observedSet.has(idx))
    }
  }

  function updateAltEnginesAfterCommit(touchedSeeds) {
    const commitStats = { visitedNodes: 0, visitedEdges: 0 }
    const isLocalBlocked = (idx) => state.unresolved[idx] === 1
    const lfpRes = state.localLfp.update(touchedSeeds, isLocalBlocked, {
      commit: true,
      visitBudget,
      stats: commitStats,
    })
    if (lfpRes.overflow || state.localLfp.committedDirty.size > compactThreshold) {
      rebuildAltEnginesFull()
      return
    }
    const gfpRes = state.localGfp.updateCommit(touchedSeeds, isLocalBlocked, {
      visitBudget,
      stats: commitStats,
    })
    if (gfpRes.overflow) {
      rebuildAltEnginesFull()
      return
    }
    for (const idx of lfpRes.changedNodes) {
      if (state.localGfp.inGfp[idx] === 1 && state.localLfp.grounded[idx] === 0) {
        state.unresolvedCycleSet.add(idx)
      } else {
        state.unresolvedCycleSet.delete(idx)
      }
    }
    for (const idx of gfpRes.changed) {
      if (state.localGfp.inGfp[idx] === 1 && state.localLfp.grounded[idx] === 0) {
        state.unresolvedCycleSet.add(idx)
      } else {
        state.unresolvedCycleSet.delete(idx)
      }
    }
    if (!state.complete) {
      const certRes = state.certifiedLfp.update(touchedSeeds, (idx) => !state.observedSet.has(idx), {
        commit: true,
        visitBudget,
        stats: commitStats,
      })
      if (certRes.overflow || state.certifiedLfp.committedDirty.size > compactThreshold) {
        state.certifiedLfp.buildFull((idx) => !state.observedSet.has(idx))
      }
    }
  }

  function invalidateVersionedCache() {
    state.cachedSnapshotImpactNonLifecycle = null
    state.cachedSnapshotImpactLifecycle = null
  }

  function runFullEvaluator(rawChanges) {
    const snap = buildSnapshotFromState(state)
    let res
    if (shape === 'standard') res = impact(snap, rawChanges)
    else if (shape === 'versioned') res = validateSnapshot(snap, rawChanges)
    else res = evaluateAlternatives(snap, rawChanges)
    lastStats = { mode: 'full', visitedNodes: state.n, visitedEdges: state.totalDeclaredEdges }
    return res
  }

  function enterDriftAndRun(fn) {
    const snap = buildSnapshotFromState(state)
    const next = fn(snap)
    // Validate and infer the committed representation before publishing either field.
    const committed = readSnapshot(next, [], 'invalid graph', { defaultShape: shape })
    state.totalDeclaredEdges = committed.entries.reduce((sum, entry) =>
      sum + countDepsEdges(committed.shape, entry.tombstone?.former?.deps ?? entry.deps), 0)
    state.driftSnapshot = next
    shape = committed.shape
    state.initialExplicitZeroGeneration = false
  }

  function applyChangesOp(changes) {
    if (!Array.isArray(changes)) throw new Error('invalid change')
    const rawChanges = readChangesOnce(changes)
    if (state.driftSnapshot !== null || state.hasInvalidGeneration) {
      enterDriftAndRun((snap) => {
        const ws = readSnapshot(snap, rawChanges, 'invalid change')
        applyChangesInPlace(ws, rawChanges)
        return writeSnapshot(ws)
      })
      return
    }

    // Match public `applyChanges` on edgeless standard snapshots where
    // `readSnapshot` infers 'versioned' (allowing visibility changes).
    const allowVisibility = shape !== 'standard' || state.totalDeclaredEdges === 0
    const { effectiveChanges } = validateChanges(
      scope,
      versionsMap,
      rawChanges,
      complete,
      tombstonesMap,
      allowVisibility,
    )

    if (
      shape === 'standard' &&
      state.totalDeclaredEdges === 0 &&
      effectiveChanges.some((c) => c.kind === 'loseVisibility' || c.kind === 'regainVisibility')
    ) {
      enterDriftAndRun((snap) => {
        const ws = readSnapshot(snap, effectiveChanges, 'invalid change')
        applyChangesInPlace(ws, effectiveChanges)
        return writeSnapshot(ws)
      })
      return
    }

    // Pre-validate restorations before mutating any state.
    const highestConsumed = new Map()
    for (let i = 0; i < effectiveChanges.length; i++) {
      const c = effectiveChanges[i]
      if (c.kind === 'restore' || c.kind === 'reappear') {
        const idx = idToIdx.get(c.id)
        let maxGen = 0
        if (allEdgesByInput !== null) {
          const edges = allEdgesByInput.get(c.id)
          if (edges !== undefined) {
            for (const e of edges) {
              if (e.consumedGeneration > maxGen) maxGen = e.consumedGeneration
            }
          }
        }
        highestConsumed.set(idx, maxGen)
        if (!reportDangling && c.kind === 'restore') {
          const tomb = tombstones[idx]
          if (tomb.former !== null && c.to === tomb.deletedFromVersion) {
            const depIds = uniqueDeclaredIds(shape, tomb.former.deps)
            for (let j = 0; j < depIds.length; j++) {
              if (!idToIdx.has(depIds[j])) throw new Error('unresolved edge')
            }
          }
        }
      }
    }

    // All validation passed. Commit atomically.
    state.initialExplicitZeroGeneration = false
    invalidateVersionedCache()

    const touchedForReclassify = new Set()
    const touchedForAlt = new Set()

    for (let i = 0; i < effectiveChanges.length; i++) {
      const c = effectiveChanges[i]
      const idx = idToIdx.get(c.id)
      touchedForReclassify.add(idx)
      touchedForAlt.add(idx)

      if (c.kind === 'delete') {
        const oldDeps = deps[idx]
        const former = unresolved[idx] === 1 || c.from === null ? null : { shape, deps: oldDeps }
        // Remove idx from children of its old live inputs.
        const oldInputIds = uniqueDeclaredIds(shape, oldDeps)
        for (let j = 0; j < oldInputIds.length; j++) {
          const u = idToIdx.get(oldInputIds[j])
          if (u !== undefined) removeSorted(children[u], idx)
        }
        if (former === null) {
          state.totalDeclaredEdges -= countDepsEdges(shape, oldDeps)
          if (allEdgesByInput !== null) {
            forEachNodeDepsEdge(shape, oldDeps, (e) => unindexEdgeFrom(allEdgesByInput, e))
          }
        }
        if (evidence[idx] !== null) {
          state.evidenceCount--
          if (evidence[idx] === 'observed') observedSet.delete(idx)
        }
        const tombEv = c.evidence ?? null
        if (tombEv !== null) state.evidenceCount++
        const tomb = {
          id: c.id,
          deletedFromVersion: c.from,
          tombstoneAt: c.tombstoneAt,
          generation: generations[idx],
          former,
          evidence: tombEv,
        }
        tombstones[idx] = tomb
        tombstonesMap.set(c.id, tomb)
        tombstoneSet.add(idx)
        evidence[idx] = null
        versions[idx] = null
        versionsMap.set(c.id, null)
        restorations[idx] = null
        if (unresolved[idx] === 1) {
          unresolved[idx] = 0
          unresolvedSet.delete(idx)
        }
        deps[idx] = []
        if (shape === 'standard') resolvedStandardInputs[idx] = []
      } else if (c.kind === 'restore' || c.kind === 'reappear') {
        const tomb = tombstones[idx]
        const reinstated =
          c.kind === 'restore' && tomb.former !== null && c.to === tomb.deletedFromVersion
            ? tomb.former.deps
            : null
        if (reinstated === null && tomb.former !== null) {
          state.totalDeclaredEdges -= countDepsEdges(shape, tomb.former.deps)
          if (allEdgesByInput !== null) {
            forEachFormerEdge(tomb, (e) => unindexEdgeFrom(allEdgesByInput, e))
          }
        }
        const newGen = nextGeneration(tomb.generation, highestConsumed.get(idx))
        if (newGen >= Number.MAX_SAFE_INTEGER) state.hasInvalidGeneration = true
        generations[idx] = newGen
        restorations[idx] = c.kind
        if (tomb.evidence !== null) state.evidenceCount--
        tombstones[idx] = null
        tombstonesMap.delete(c.id)
        tombstoneSet.delete(idx)
        versions[idx] = c.to
        versionsMap.set(c.id, c.to)
        evidence[idx] = null
        depKey[idx] = shape === 'alternatives' ? 'groups' : 'inputs'
        if (reinstated === null) {
          unresolved[idx] = 1
          unresolvedSet.add(idx)
          deps[idx] = []
        } else {
          unresolved[idx] = 0
          unresolvedSet.delete(idx)
          deps[idx] = reinstated
          attachEdgeIndices(shape, reinstated, idToIdx)
          const newInputIds = uniqueDeclaredIds(shape, reinstated)
          for (let j = 0; j < newInputIds.length; j++) {
            const u = idToIdx.get(newInputIds[j])
            if (u !== undefined) insertSorted(children[u], idx)
          }
        }
      } else if (c.kind === 'loseVisibility') {
        versions[idx] = null
        versionsMap.set(c.id, null)
        if (evidence[idx] !== null) {
          if (evidence[idx] === 'observed') observedSet.delete(idx)
          evidence[idx] = 'unobserved'
        }
      } else {
        versions[idx] = c.to
        versionsMap.set(c.id, c.to)
        if (evidence[idx] !== null) {
          state.evidenceCount--
          if (evidence[idx] === 'observed') observedSet.delete(idx)
          evidence[idx] = null
        }
      }

      const kids = children[idx]
      for (let ki = 0; ki < kids.length; ki++) {
        touchedForReclassify.add(kids[ki])
        touchedForAlt.add(kids[ki])
      }
    }

    // Strict approvals lapsing (over live AND tombstone former edges).
    if (strictApprovals && shape !== 'standard') {
      for (let i = 0; i < effectiveChanges.length; i++) {
        const c = effectiveChanges[i]
        const edges = allEdgesByInput.get(c.id)
        if (edges === undefined) continue
        if (c.kind === undefined || c.kind === 'update') {
          for (const edge of edges) {
            if (edge.consumedVersion !== null) edge.lapsed = true
          }
        } else if (c.kind === 'regainVisibility') {
          for (const edge of edges) {
            if (edge.consumedVersion !== null && edge.consumedVersion !== c.to) edge.lapsed = true
          }
        } else if (c.kind === 'loseVisibility') {
          for (const edge of edges) {
            if (edge.consumedVersion !== null && edge.consumedVersion !== c.from) edge.lapsed = true
          }
        }
      }
    }

    for (const v of touchedForReclassify) {
      updateNodeCounts(v)
      reclassifyConsumer(state, v)
    }

    if (shape === 'alternatives' && touchedForAlt.size > 0) {
      updateAltEnginesAfterCommit([...touchedForAlt])
    }
  }

  // Per-node live lapsed and non-zero generation counters so global lifecycle
  // flags are always exact in O(deg(v)) without double-counting.
  const nodeLapsedCount = shape === 'standard' ? null : new Int32Array(n)
  const nodeNonZeroGenCount = new Int32Array(n)
  state.lapsedEdgeCount = 0
  state.nonZeroGenCount = 0
  for (let v = 0; v < n; v++) {
    let lc = 0
    let gc = generations[v] > 0 ? 1 : 0
    if (tombstones[v] === null && shape !== 'standard') {
      forEachNodeDepsEdge(shape, deps[v], (e) => {
        if (e.lapsed) lc++
        if (e.consumedGeneration > 0) gc++
      })
    }
    if (nodeLapsedCount !== null) {
      nodeLapsedCount[v] = lc
      state.lapsedEdgeCount += lc
    }
    nodeNonZeroGenCount[v] = gc
    state.nonZeroGenCount += gc
  }

  function updateNodeCounts(v) {
    let lc = 0
    let gc = generations[v] > 0 ? 1 : 0
    if (tombstones[v] === null && shape !== 'standard') {
      forEachNodeDepsEdge(shape, deps[v], (e) => {
        if (e.lapsed) lc++
        if (e.consumedGeneration > 0) gc++
      })
    }
    if (nodeLapsedCount !== null) {
      const prevL = nodeLapsedCount[v]
      if (lc !== prevL) {
        nodeLapsedCount[v] = lc
        state.lapsedEdgeCount += lc - prevL
      }
    }
    const prevG = nodeNonZeroGenCount[v]
    if (gc !== prevG) {
      nodeNonZeroGenCount[v] = gc
      state.nonZeroGenCount += gc - prevG
    }
  }

  function reverifyInputsOp(request) {
    if (state.hasInvalidGeneration) {
      readSnapshot(buildSnapshotFromState(state), [], 'invalid options')
    }
    if (!isRecord(request)) throw new Error('invalid options')
    for (const key of Object.keys(request)) {
      if (!REVERIFY_KEYS.has(key)) throw new Error('invalid options')
    }
    const { id, inputs: rawInputs } = request
    const inputsArr = rawInputs === undefined ? undefined : readArray(rawInputs)
    const reqCopy = inputsArr === undefined ? { id } : { id, inputs: inputsArr }

    if (state.driftSnapshot !== null) {
      enterDriftAndRun((snap) => {
        const ws = readSnapshot(snap, [], 'invalid options')
        reverifyInPlace(ws, reqCopy)
        return writeSnapshot(ws)
      })
      return
    }

    // Standard shape rejects reverifyInputs UNLESS the snapshot has zero edges
    // (where public `reverifyInputs` infers 'versioned' on an edgeless snapshot).
    if (shape === 'standard' && state.totalDeclaredEdges > 0) {
      throw new Error('invalid options')
    }

    const idx = idToIdx.get(id)
    if (idx === undefined || tombstones[idx] !== null) throw new Error('invalid options')
    const declared = uniqueDeclaredIds(shape, deps[idx])
    const usable = (inputId) => {
      const u = idToIdx.get(inputId)
      return u !== undefined && tombstones[u] === null && versions[u] !== null
    }
    let targets
    if (inputsArr === undefined) {
      targets = declared.filter(usable)
    } else {
      if (!Array.isArray(inputsArr)) throw new Error('invalid options')
      const declaredSet = new Set(declared)
      const seen = new Set()
      targets = []
      for (let i = 0; i < inputsArr.length; i++) {
        const inputId = inputsArr[i]
        if (!declaredSet.has(inputId) || seen.has(inputId) || !usable(inputId)) {
          throw new Error('invalid options')
        }
        seen.add(inputId)
        targets.push(inputId)
      }
    }

    state.initialExplicitZeroGeneration = false
    invalidateVersionedCache()
    if (targets.length === 0) return

    const targetSet = new Set(targets)
    forEachNodeDepsEdge(shape, deps[idx], (edge) => {
      if (!targetSet.has(edge.id)) return
      const u = edge.inputIdx
      edge.consumedVersion = versions[u]
      edge.consumedGeneration = generations[u]
      edge.lapsed = false
    })
    updateNodeCounts(idx)
    reclassifyConsumer(state, idx)
    if (shape === 'alternatives') {
      updateAltEnginesAfterCommit([idx])
    }
  }

  function rewireInputsOp(request) {
    if (!isRecord(request)) throw new Error('invalid options')
    for (const key of Object.keys(request)) {
      if (!REWIRE_KEYS.has(key)) throw new Error('invalid options')
    }
    const { id, inputs: rawInputs, groups: rawGroups } = request
    const inputs = readArray(rawInputs)
    const groups = readArray(rawGroups)

    if (state.driftSnapshot !== null || state.hasInvalidGeneration) {
      enterDriftAndRun((snap) => {
        const ws = readSnapshot(snap, [], 'invalid options', {
          defaultShape: shapeOfRawNode({ inputs, groups }),
        })
        rewireInPlace(ws, id, inputs, groups)
        return writeSnapshot(ws)
      })
      return
    }

    const idx = idToIdx.get(id)
    if (idx === undefined || tombstones[idx] !== null) throw new Error('invalid node')

    // On an edgeless snapshot, public `rewireInputs` infers shape from the request.
    if (state.totalDeclaredEdges === 0) {
      const reqShape = shapeOfRawNode({ inputs, groups })
      if (reqShape !== null && reqShape !== shape) {
        enterDriftAndRun((snap) => {
          const ws = readSnapshot(snap, [], 'invalid options', { defaultShape: reqShape })
          rewireInPlace(ws, id, inputs, groups)
          return writeSnapshot(ws)
        })
        return
      }
      if ((shape === 'standard' || shape === 'versioned') && groups !== undefined) {
        enterDriftAndRun((snap) => {
          const ws = readSnapshot(snap, [], 'invalid options', { defaultShape: 'alternatives' })
          rewireInPlace(ws, id, inputs, groups)
          return writeSnapshot(ws)
        })
        return
      }
    }

    if (shape === 'alternatives' ? inputs !== undefined : groups !== undefined) {
      throw new Error('invalid node')
    }

    const newDeps = parseDeps(shape, inputs, groups)
    if (!reportDangling) {
      const newIds = uniqueDeclaredIds(shape, newDeps)
      for (let i = 0; i < newIds.length; i++) {
        if (!idToIdx.has(newIds[i])) throw new Error('unresolved edge')
      }
    }

    // All validation passed. Commit atomically.
    state.initialExplicitZeroGeneration = false
    invalidateVersionedCache()

    const oldDeps = deps[idx]
    const oldIds = uniqueDeclaredIds(shape, oldDeps)
    for (let i = 0; i < oldIds.length; i++) {
      const u = idToIdx.get(oldIds[i])
      if (u !== undefined) removeSorted(children[u], idx)
    }
    state.totalDeclaredEdges -= countDepsEdges(shape, oldDeps)
    if (allEdgesByInput !== null) {
      forEachNodeDepsEdge(shape, oldDeps, (e) => unindexEdgeFrom(allEdgesByInput, e))
    }

    attachEdgeIndices(shape, newDeps, idToIdx)
    deps[idx] = newDeps
    state.totalDeclaredEdges += countDepsEdges(shape, newDeps)
    if (allEdgesByInput !== null) {
      forEachNodeDepsEdge(shape, newDeps, (e) => indexEdgeInto(allEdgesByInput, e))
    }
    const newIds = uniqueDeclaredIds(shape, newDeps)
    for (let i = 0; i < newIds.length; i++) {
      const u = idToIdx.get(newIds[i])
      if (u !== undefined) insertSorted(children[u], idx)
    }

    if (unresolved[idx] === 1) {
      unresolved[idx] = 0
      unresolvedSet.delete(idx)
    }
    if (evidence[idx] === 'observed') {
      evidence[idx] = null
      observedSet.delete(idx)
      state.evidenceCount--
    }

    updateNodeCounts(idx)
    reclassifyConsumer(state, idx)
    if (shape === 'alternatives') {
      updateAltEnginesAfterCommit([idx])
    }
  }

  function evaluateOp(changes = []) {
    if (!Array.isArray(changes)) {
      throw new Error(shape === 'standard' ? 'invalid graph' : 'invalid change')
    }
    const rawChanges = readChangesOnce(changes)
    if (state.driftSnapshot !== null || state.hasInvalidGeneration) {
      return runFullEvaluator(rawChanges)
    }

    const { effectiveChanges, usesKinds } = validateChanges(
      scope,
      versionsMap,
      rawChanges,
      complete,
      tombstonesMap,
      shape !== 'standard',
    )
    const lifecycleAware = isLifecycleAware(state, usesKinds)
    const stats = { mode: 'incremental', visitedNodes: 0, visitedEdges: 0 }

    let res
    if (shape === 'standard') {
      res = evaluateStandard(state, effectiveChanges, lifecycleAware, stats, visitBudget)
    } else if (shape === 'versioned') {
      res = evaluateVersioned(state, effectiveChanges, lifecycleAware, stats, visitBudget)
    } else {
      res = evaluateAlternativesIncremental(state, effectiveChanges, lifecycleAware, stats, visitBudget)
    }

    if (res === null) {
      return runFullEvaluator(rawChanges)
    }
    lastStats = stats
    return res
  }

  return {
    get rewiredShape() {
      return shape === initialShape ? undefined : shape
    },
    get shape() {
      return shape
    },
    evaluate: evaluateOp,
    applyChanges: applyChangesOp,
    reverifyInputs: reverifyInputsOp,
    rewireInputs: rewireInputsOp,
    snapshot: () => buildSnapshotFromState(state),
    stats: () => ({ ...lastStats }),
  }
}
