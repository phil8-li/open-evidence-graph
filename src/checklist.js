// A review is a conditional experiment, not a mutation or an approval. Use
// the same change, verification and evaluation paths as the public operations.
import { evaluateAlternatives } from './alternatives.js'
import { validateSnapshot } from './versioned.js'
import { applyChangesInPlace, readSnapshot, reverifyInPlace, writeSnapshot } from './lifecycle.js'
import { isBudgetInteger, isRecord, readArray, validateChanges } from './validation.js'
import { components, pathFields, reviewOrder, tracePaths } from './review-order.js'

const keys = new Set(['inferredEdges', 'maxPathNodes', 'maxDownstreamWork'])

function readOptions(options) {
  if (!isRecord(options) || Object.keys(options).some(k => !keys.has(k))) throw new Error('invalid options')
  const { inferredEdges = [], maxPathNodes = 32, maxDownstreamWork = 50_000_000 } = options
  if (!Array.isArray(inferredEdges) || !isBudgetInteger(maxPathNodes) || maxPathNodes < 2 ||
      !isBudgetInteger(maxDownstreamWork)) throw new Error('invalid options')
  return { inferredEdges: readArray(inferredEdges), maxPathNodes, maxDownstreamWork }
}

function initialEdge(ws, id) {
  const input = ws.byId.get(id)
  return {
    id,
    consumedVersion: input?.version ?? input?.tombstone?.deletedFromVersion ?? null,
    consumedGeneration: input?.generation ?? 0,
    lapsed: false,
  }
}

// String inputs cannot record approvals. Assume a match only for ordering;
// no projected clearance on this private lift can be certified.
function lift(ws) {
  ws.shape = 'versioned'
  for (const entry of ws.entries) {
    entry.deps = entry.deps.map(id => initialEdge(ws, id))
    const former = entry.tombstone?.former
    if (former) {
      former.shape = 'versioned'
      former.deps = former.deps.map(id => ({ id, consumedVersion: null, consumedGeneration: 0 }))
    }
  }
}

function groupsOf(ws, entry) {
  return ws.shape === 'alternatives' ? entry.deps : [{ mode: 'all-of', inputs: entry.deps }]
}

function addInferences(ws, edges) {
  const known = new Map()
  const inferred = new Map()
  for (const pair of edges) {
    if (!isRecord(pair)) throw new Error('invalid options')
    const { from, to } = pair
    const entry = ws.byId.get(to)
    if (!ws.byId.has(from) || !entry || entry.tombstone) throw new Error('invalid options')
    if (entry.unresolved) continue
    if (!known.has(to)) {
      known.set(to, new Set(groupsOf(ws, entry).flatMap(g => g.inputs.map(e => e.id))))
    }
    if (known.get(to).has(from)) continue
    known.get(to).add(from)
    if (!inferred.has(to)) inferred.set(to, new Set())
    inferred.get(to).add(from)
    const edge = initialEdge(ws, from)
    if (ws.shape === 'alternatives') entry.deps.push({ mode: 'all-of', inputs: [edge] })
    else entry.deps.push(edge)
  }
  return inferred
}

function evaluate(ws) {
  const snapshot = writeSnapshot(ws)
  const result = ws.shape === 'alternatives' ? evaluateAlternatives(snapshot) : validateSnapshot(snapshot)
  return {
    result,
    affected: new Map(result.affected.map(item => [item.id, item])),
    cycles: new Set(result.unresolvedCycleNodes),
    fresh: new Set(result.fresh),
  }
}

// Index the evaluator's classifications instead of duplicating generation,
// approval, missing-version and deletion precedence in this planner.
function failedEdges(result) {
  const byTarget = new Map()
  for (const list of [result.staleEdges, result.unknownVersionEdges, result.deletedInputEdges,
    result.danglingReferences, result.restoredInputEdges]) {
    for (const edge of list ?? []) {
      if (!byTarget.has(edge.to)) byTarget.set(edge.to, new Set())
      byTarget.get(edge.to).add(edge.from)
    }
  }
  return byTarget
}

function reviewNodes(ws, before, explicit, inferred, indexes) {
  const failures = failedEdges(before.result)
  const nodes = []
  for (const entry of ws.entries) {
    const { id, unresolved } = entry
    const finding = before.affected.get(id)
    if (!finding || entry.tombstone) continue
    const truth = explicit.affected.get(id)
    const needsConfirmation = !truth
    const reasons = [...(finding.reasons ?? finding.causes)]
    const failed = failures.get(id) ?? new Set()
    const inferredInputs = [...(inferred.get(id) ?? [])].filter(from => failed.has(from) || before.affected.has(from))
    if (needsConfirmation || inferredInputs.length) reasons.push('inferredDependency')
    const node = {
      id, index: indexes.get(id), reasons, needsConfirmation, inferredInputs,
      provenInvalid: truth?.provenInvalid ?? false,
      parents: [], children: [], seeds: new Set(),
      localRoot: unresolved,
      must: unresolved, unresolved, replace: false, recover: false, usableFailedGroups: new Set(),
    }
    const unsatisfied = new Set(finding.unsatisfiedGroups)
    const causes = new Set()
    for (const [i, group] of groupsOf(ws, entry).entries()) {
      const fails = edge => failed.has(edge.id)
      if (group.mode === 'all-of' ? group.inputs.some(fails) : group.inputs.every(fails)) node.must = true
      for (const { id: from } of group.inputs) {
        if (!failed.has(from)) continue
        const source = ws.byId.get(from)
        if (source && !source.tombstone && source.version !== null) node.usableFailedGroups.add(i)
      }
      if (unsatisfied.size && !unsatisfied.has(i)) continue
      for (const { id: from } of group.inputs) {
        if (failed.has(from)) {
          node.seeds.add(from)
          const source = ws.byId.get(from)
          if (group.mode === 'all-of' || !node.usableFailedGroups.has(i)) {
            if (!source || source.tombstone) node.replace = true
            else if (source.version === null) node.recover = true
          }
        }
        if (before.affected.has(from)) causes.add(from)
      }
    }
    node.causes = causes
    nodes.push(node)
  }
  return nodes
}

function linkNodes(nodes) {
  const byId = new Map(nodes.map(n => [n.id, n]))
  for (const node of nodes) {
    for (const id of node.causes) {
      const parent = byId.get(id)
      if (parent) {
        node.parents.push(parent)
        parent.children.push(node)
      }
    }
  }
  return components(nodes)
}

// Verifications write only the consumer's own edges and commute at fixed
// versions. A fresh-looking any-of edge may lead to a blocked input; try the
// earliest upstream escape before asking for checks deeper in the same cone.
function simulate(ws, groups, before) {
  let after = before
  let pending = groups.flatMap(g => g.members.filter(n => n.must))
  for (let round = 0; ; round++) {
    for (const node of pending) {
      node.must = true
      reverifyInPlace(ws, { id: node.id })
    }
    if (pending.length) after = evaluate(ws)
    pending = []
    const deferred = new Set()
    for (const group of groups) {
      const eligible = n => {
        if (n.must || !n.usableFailedGroups.size) return false
        const finding = after.affected.get(n.id)
        if (!finding) return false
        const unsat = finding.unsatisfiedGroups
        return !unsat?.length || unsat.some(i => n.usableFailedGroups.has(i))
      }
      // Bound the number of whole-snapshot projections, not the checks.
      if (round >= 8) {
        for (const n of group.members) if (eligible(n)) pending.push(n)
      } else {
        const next = !deferred.has(group) && group.members.find(eligible)
        if (next) pending.push(next)
        if (next || deferred.has(group)) for (const child of group.children) deferred.add(child)
      }
    }
    if (!pending.length) return after
  }
}

function unobservedClosure(ws) {
  const children = new Map()
  const unobserved = new Set()
  for (const { id, evidence, deps } of ws.entries) {
    if (evidence !== 'observed') unobserved.add(id)
    for (const edge of deps) {
      if (!children.has(edge.id)) children.set(edge.id, [])
      children.get(edge.id).push(id)
    }
  }
  for (const id of unobserved) for (const child of children.get(id) ?? []) unobserved.add(child)
  return unobserved
}

function action(node, after, certified) {
  if (certified) return 'none'
  if (node.needsConfirmation && node.inferredInputs.length) return 'confirmInput'
  if (node.unresolved) return 'rewire'
  if (node.replace) return 'replaceInput'
  if (node.recover) return 'recoverVersion'
  if (node.must) return 'reverify'
  if (after.cycles.has(node.id)) return 'resolveCycle'
  return after.affected.has(node.id) ? 'waitForUpstream' : 'none'
}

export function planReview(graph, changes = [], options = {}) {
  const { inferredEdges, maxPathNodes, maxDownstreamWork } = readOptions(options)
  const ws = readSnapshot(graph, changes, 'invalid change')
  const { shape, complete } = ws
  const { effectiveChanges } = validateChanges(ws.scope, ws.versions, readArray(changes), complete,
    ws.tombstones, shape !== 'standard')
  if (shape === 'standard') lift(ws)
  const indexes = new Map(ws.entries.map((e, i) => [e.id, i]))
  const original = inferredEdges.length
    ? readSnapshot(writeSnapshot(ws), [], 'invalid change', { shapeHint: ws.shape })
    : ws
  const inferred = addInferences(ws, inferredEdges)
  applyChangesInPlace(original, effectiveChanges)
  const explicit = evaluate(original)
  const nodes = reviewNodes(original, explicit, explicit, new Map(), indexes)
  let groups = linkNodes(nodes)
  const confirmed = simulate(original, groups, explicit)
  const unobserved = !complete && shape === 'versioned' ? unobservedClosure(original) : new Set()

  // Only new items can depend on guesses. Project them separately, then
  // link the combined list once for paths, ordering and the count budget.
  let tentative
  const doubtful = new Set()
  if (inferred.size) {
    applyChangesInPlace(ws, effectiveChanges)
    const before = evaluate(ws)
    const candidates = reviewNodes(ws, before, explicit, inferred, indexes)
    tentative = simulate(ws, linkNodes(candidates), before)
    const known = new Map(nodes.map(n => [n.id, n]))
    for (const n of candidates) {
      if (n.needsConfirmation) nodes.push(n)
      else if (n.inferredInputs.length) {
        const item = known.get(n.id)
        item.inferredInputs = n.inferredInputs
        if (!item.must) doubtful.add(item)
      }
    }
    nodes.sort((a, b) => a.index - b.index)
    for (const n of nodes) {
      n.parents = []
      n.children = []
      n.group = undefined
    }
    groups = linkNodes(nodes)
    // An open question about an item is also open for everything after it.
    for (const n of doubtful) for (const child of n.children) doubtful.add(child)
  }
  tracePaths(nodes, indexes)
  const { ordered, truncated } = reviewOrder(groups, nodes, maxDownstreamWork)
  const mustCheck = [], afterUpstream = [], blocked = []
  let clearsIfUnchangedCount = 0, needsConfirmationCount = 0, paths = false
  for (const n of ordered) {
    const { id, reasons, provenInvalid, needsConfirmation, inferredInputs } = n
    const after = needsConfirmation ? tentative : confirmed
    const waiting = !n.must && !after.affected.has(id)
    const clears = waiting && !provenInvalid && !needsConfirmation &&
      (shape === 'alternatives' ? after.fresh.has(id) : shape === 'versioned' && !unobserved.has(id))
    const certified = clears && !doubtful.has(n)
    const path = pathFields(n, maxPathNodes)
    if (path.pathTruncated) paths = true
    if (certified) clearsIfUnchangedCount++
    if (needsConfirmation) needsConfirmationCount++
    const bucket = n.must ? mustCheck : waiting ? afterUpstream : blocked
    bucket.push({
      id, tier: n.must ? 'mustCheck' : waiting ? 'afterUpstream' : 'blocked',
      mustCheckFirst: n.must, clearsIfUnchanged: certified,
      clearance: certified ? 'certified' : waiting ? 'uncertified' : null,
      reasons, ...path, downstreamAffected: n.group.count,
      assessment: provenInvalid ? 'provenInvalid' : 'possibleImpact',
      provenInvalid, needsConfirmation, inferredInputs, action: action(n, after, clears),
    })
  }
  return {
    shape, complete, items: mustCheck.concat(afterUpstream, blocked), totalCount: nodes.length,
    mustCheckFirstCount: mustCheck.length, clearsIfUnchangedCount,
    uncertifiedIfUnchangedCount: afterUpstream.length - clearsIfUnchangedCount,
    blockedCount: blocked.length, remainingIfChangedCount: nodes.length - mustCheck.length,
    needsConfirmationCount, truncated: { paths, downstream: truncated },
  }
}
