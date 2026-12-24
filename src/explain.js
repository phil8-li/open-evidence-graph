// EG-07: Bounded iterative causal path explanations (simple paths only)
// with explicit root, depth, path, and step budgets and non-silent truncation.
// EG-08: Deleted nodes and tombstones are roots. A deleted node starts a path and
// never appears in the middle of one.

import { buildStandardGraph } from './impact.js'
import { isBudgetInteger, isNonEmptyCode, isRecord } from './validation.js'

export const DEFAULT_EXPLAIN_LIMITS = Object.freeze({
  maxRoots: 64,
  maxDepth: 64,
  maxPaths: 256,
  maxSteps: 10000,
})

const REASON_ORDER = Object.freeze([
  'maxRoots',
  'maxDepth',
  'maxPaths',
  'maxSteps',
  'consumerStopped',
])

// Iterators created by a lifecycle-aware call (EG-08). Kept off the public
// iterator surface so 0.1 callers see an unchanged object.
const lifecycleIterators = new WeakSet()

const ALLOWED_OPTION_KEYS = new Set([
  'roots',
  'targets',
  'maxRoots',
  'maxDepth',
  'maxPaths',
  'maxSteps',
])

function validateIdSubset(list, allowedSet) {
  if (!Array.isArray(list)) throw new Error('invalid options')
  const seen = new Set()
  const out = []
  for (let i = 0; i < list.length; i++) {
    const id = list[i]
    if (!isNonEmptyCode(id) || seen.has(id) || !allowedSet.has(id)) {
      throw new Error('invalid options')
    }
    seen.add(id)
    out.push(id)
  }
  return out
}

function parseExplainOptions(options, children, effectiveRootIds) {
  if (options === undefined) {
    return {
      requestedRoots: [...effectiveRootIds],
      targetSet: null,
      maxRoots: DEFAULT_EXPLAIN_LIMITS.maxRoots,
      maxDepth: DEFAULT_EXPLAIN_LIMITS.maxDepth,
      maxPaths: DEFAULT_EXPLAIN_LIMITS.maxPaths,
      maxSteps: DEFAULT_EXPLAIN_LIMITS.maxSteps,
    }
  }
  if (!isRecord(options)) throw new Error('invalid options')

  for (const key of Object.keys(options)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }

  const {
    roots: optRoots,
    targets: optTargets,
    maxRoots: optMaxRoots,
    maxDepth: optMaxDepth,
    maxPaths: optMaxPaths,
    maxSteps: optMaxSteps,
  } = options

  const maxRoots = optMaxRoots === undefined ? DEFAULT_EXPLAIN_LIMITS.maxRoots : optMaxRoots
  const maxDepth = optMaxDepth === undefined ? DEFAULT_EXPLAIN_LIMITS.maxDepth : optMaxDepth
  const maxPaths = optMaxPaths === undefined ? DEFAULT_EXPLAIN_LIMITS.maxPaths : optMaxPaths
  const maxSteps = optMaxSteps === undefined ? DEFAULT_EXPLAIN_LIMITS.maxSteps : optMaxSteps

  if (
    !isBudgetInteger(maxRoots) ||
    !isBudgetInteger(maxDepth) ||
    !isBudgetInteger(maxPaths) ||
    !isBudgetInteger(maxSteps)
  ) {
    throw new Error('invalid options')
  }

  const effectiveRootSet = new Set(effectiveRootIds)
  const requestedRoots =
    optRoots === undefined
      ? [...effectiveRootIds]
      : validateIdSubset(optRoots, effectiveRootSet)

  const targetSet =
    optTargets === undefined
      ? null
      : new Set(validateIdSubset(optTargets, children))

  return {
    requestedRoots,
    targetSet,
    maxRoots,
    maxDepth,
    maxPaths,
    maxSteps,
  }
}

export function iterateCausalPaths(graph, changes, options) {
  const g = buildStandardGraph(graph, changes, 'invalid change')
  const { complete, inputsByNode, effectiveChanges, lifecycle } = g
  let { children } = g

  // Root order. 0.1 inputs: effective changes in change order. Lifecycle-aware
  // calls: deletions first (proposed, then tombstones), then updates, then
  // consumers of dangling references and nodes of unresolved lineage in
  // declaration order.
  let effectiveRootIds
  const rootKind = new Map()
  const proposedDeletionSet = new Set()
  if (!lifecycle) {
    effectiveRootIds = effectiveChanges.map((c) => c.id)
  } else {
    effectiveRootIds = []
    for (const d of g.deletions) {
      if (d.source === 'change') proposedDeletionSet.add(d.id)
    }
    for (const id of g.deletionRootIds) {
      effectiveRootIds.push(id)
      rootKind.set(id, 'delete')
    }
    for (const r of g.restorations) {
      effectiveRootIds.push(r.id)
      rootKind.set(r.id, 'restore')
    }
    for (const id of g.updateIds) {
      effectiveRootIds.push(id)
      rootKind.set(id, 'update')
    }
    for (const id of g.nodeOrder) {
      if (rootKind.has(id)) continue
      const dangling = g.danglingByNode.has(id)
      if (!dangling && !g.unresolvedSet.has(id)) continue
      effectiveRootIds.push(id)
      rootKind.set(id, dangling ? 'dangling' : 'lineage')
    }
    if (proposedDeletionSet.size > 0) {
      // A node that is being deleted cannot carry another root's change onward.
      const filteredChildren = new Map()
      for (const [id, kids] of children) {
        filteredChildren.set(
          id,
          kids.filter((kid) => !proposedDeletionSet.has(kid)),
        )
      }
      children = filteredChildren
    }
  }
  const parsed = parseExplainOptions(options, children, effectiveRootIds)

  function witness(root, target, path, depth) {
    if (!lifecycle) return { root, target, path, depth }
    const kind = rootKind.get(root)
    let cause
    if (kind === 'delete') {
      cause = depth === 0 ? 'deletedNode' : depth === 1 ? 'deletedInput' : 'deletedUpstream'
    } else if (kind === 'restore') {
      cause = depth === 0 ? 'restoredNode' : depth === 1 ? 'restoredInput' : 'restoredUpstream'
    } else if (depth > 0) {
      cause = 'transitive'
    } else {
      cause =
        kind === 'update'
          ? 'proposedChange'
          : kind === 'lineage'
            ? 'unresolvedLineage'
            : 'danglingReference'
    }
    return { root, target, path, depth, cause }
  }

  const selectedRoots = parsed.requestedRoots.slice(0, parsed.maxRoots)
  const omittedRoots = parsed.requestedRoots.slice(parsed.maxRoots)
  const reasonSet = new Set()
  if (omittedRoots.length > 0) reasonSet.add('maxRoots')

  // When targets are provided, precompute reverse reachability in O(V + E) so
  // dead branches cannot waste steps or trigger false maxDepth/maxSteps truncation.
  let adj = children
  let canReachTarget = null
  if (parsed.targetSet !== null) {
    canReachTarget = new Set()
    const revQueue = []
    for (const targetId of parsed.targetSet) {
      canReachTarget.add(targetId)
      revQueue.push(targetId)
    }
    for (let i = 0; i < revQueue.length; i++) {
      const cur = revQueue[i]
      // A proposed deletion may start a path but no path runs through it.
      if (proposedDeletionSet.has(cur)) continue
      for (const prev of inputsByNode.get(cur)) {
        if (canReachTarget.has(prev)) continue
        canReachTarget.add(prev)
        revQueue.push(prev)
      }
    }
    adj = new Map()
    for (const id of canReachTarget) {
      const filtered = []
      for (const child of children.get(id)) {
        if (canReachTarget.has(child)) filtered.push(child)
      }
      adj.set(id, filtered)
    }
  }

  let visitedSteps = 0
  let emittedPaths = 0
  let cyclesSkipped = 0
  let examinedEdges = 0
  let started = false
  let done = false

  function* run() {
    let finishedNaturally = false
    try {
      outer: for (let r = 0; r < selectedRoots.length; r++) {
        const root = selectedRoots[r]
        if (canReachTarget !== null && !canReachTarget.has(root)) {
          continue
        }
        if (visitedSteps >= parsed.maxSteps) {
          reasonSet.add('maxSteps')
          break outer
        }
        visitedSteps++

        let remainingTargets = parsed.targetSet === null ? -1 : parsed.targetSet.size
        if (parsed.targetSet === null || parsed.targetSet.has(root)) {
          if (emittedPaths >= parsed.maxPaths) {
            reasonSet.add('maxPaths')
            break outer
          }
          emittedPaths++
          yield witness(root, root, [root], 0)
          if (parsed.targetSet !== null) {
            remainingTargets--
            if (remainingTargets === 0) continue
          }
        }

        const path = [root]
        const onPath = new Set([root])
        const childIdx = [0]

        while (path.length > 0) {
          const depth = path.length - 1
          const current = path[depth]
          const kids = adj.get(current)
          const idx = childIdx[depth]

          if (idx >= kids.length) {
            path.pop()
            childIdx.pop()
            onPath.delete(current)
            if (parsed.targetSet !== null && parsed.targetSet.has(current)) {
              remainingTargets++
            }
            continue
          }

          childIdx[depth] = idx + 1
          const next = kids[idx]
          examinedEdges++

          if (onPath.has(next)) {
            cyclesSkipped++
            continue
          }

          if (depth >= parsed.maxDepth) {
            reasonSet.add('maxDepth')
            // One non-path child proves depth truncation; pop immediately instead
            // of scanning remaining children at this depth.
            path.pop()
            childIdx.pop()
            onPath.delete(current)
            if (parsed.targetSet !== null && parsed.targetSet.has(current)) {
              remainingTargets++
            }
            continue
          }

          if (visitedSteps >= parsed.maxSteps) {
            reasonSet.add('maxSteps')
            break outer
          }
          visitedSteps++

          path.push(next)
          onPath.add(next)
          childIdx.push(0)

          if (parsed.targetSet === null || parsed.targetSet.has(next)) {
            if (emittedPaths >= parsed.maxPaths) {
              reasonSet.add('maxPaths')
              break outer
            }
            emittedPaths++
            yield witness(root, next, path.slice(), path.length - 1)
            if (parsed.targetSet !== null) {
              remainingTargets--
              if (remainingTargets === 0) {
                // Every requested target is already on this simple path; no simple
                // extension can hit another target without repeating a node.
                path.pop()
                childIdx.pop()
                onPath.delete(next)
                remainingTargets++
              }
            }
          }
        }
      }
      finishedNaturally = true
    } finally {
      if (!finishedNaturally) {
        reasonSet.add('consumerStopped')
      }
      done = true
    }
  }

  const generator = run()

  const iterator = {
    [Symbol.iterator]() {
      return this
    },
    next() {
      started = true
      return generator.next()
    },
    return(value) {
      if (!done && !started) {
        reasonSet.add('consumerStopped')
        done = true
      }
      return generator.return(value)
    },
    throw(err) {
      if (!done && !started) {
        reasonSet.add('consumerStopped')
        done = true
      }
      return generator.throw(err)
    },
    get complete() {
      return complete
    },
    get done() {
      return done
    },
    get roots() {
      return [...selectedRoots]
    },
    get omittedRoots() {
      return [...omittedRoots]
    },
    get deletedRoots() {
      return selectedRoots.filter((id) => rootKind.get(id) === 'delete')
    },
    get truncated() {
      return !done || reasonSet.size > 0
    },
    get reasons() {
      return REASON_ORDER.filter((r) => reasonSet.has(r))
    },
    get stats() {
      return { visitedSteps, emittedPaths, cyclesSkipped, examinedEdges }
    },
  }
  if (lifecycle) lifecycleIterators.add(iterator)
  return iterator
}

export function explainImpact(graph, changes, options) {
  const iter = iterateCausalPaths(graph, changes, options)
  const paths = []
  for (const witness of iter) {
    paths.push(witness)
  }
  if (!lifecycleIterators.has(iter)) {
    return {
      complete: iter.complete,
      roots: iter.roots,
      omittedRoots: iter.omittedRoots,
      paths,
      truncated: iter.truncated,
      reasons: iter.reasons,
      stats: iter.stats,
    }
  }
  return {
    complete: iter.complete,
    roots: iter.roots,
    omittedRoots: iter.omittedRoots,
    deletedRoots: iter.deletedRoots,
    paths,
    truncated: iter.truncated,
    reasons: iter.reasons,
    stats: iter.stats,
  }
}
