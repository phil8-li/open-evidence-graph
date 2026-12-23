// Prototype B — the REJECTED design. Kept only so the experiment in
// `prototypes/experiment.mjs` can be re-run. Nothing in `src/` imports this file.
//
// Explanation: breadth-first enumeration of every simple path from a root, with
// no reverse-reachability pruning. Each queue entry is a whole path array.
//
// History: a full deep copy of the snapshot is stored for every revision, so
// reading a revision is an array lookup.
//
// See docs/BENCHMARKS.md for the measurements and the reasons this design lost.

import { applyChanges, reverifyInputs } from '../index.js'

export function explainNaiveBfs(children, root, targets, limits) {
  const { maxDepth, maxPaths, maxSteps, maxStoredElements } = limits
  const targetSet = new Set(targets)
  const queue = [[root]]
  const paths = []
  const reasons = new Set()
  let head = 0
  let visitedSteps = 0
  let storedElements = 1
  let peakStoredElements = 1

  while (head < queue.length) {
    if (visitedSteps >= maxSteps) {
      reasons.add('maxSteps')
      break
    }
    const path = queue[head]
    queue[head++] = undefined
    storedElements -= path.length
    visitedSteps++
    const current = path[path.length - 1]
    if (targetSet.has(current)) {
      if (paths.length >= maxPaths) {
        reasons.add('maxPaths')
        break
      }
      paths.push({ root, target: current, path, depth: path.length - 1 })
    }
    const kids = children.get(current) ?? []
    if (path.length - 1 >= maxDepth) {
      if (kids.some((kid) => !path.includes(kid))) reasons.add('maxDepth')
      continue
    }
    for (const kid of kids) {
      if (path.includes(kid)) continue
      queue.push([...path, kid])
      storedElements += path.length + 1
      if (storedElements > peakStoredElements) peakStoredElements = storedElements
    }
    // Without this guard the queue of prefix paths grows quadratically on a
    // chain and exponentially on dense diamonds, and the process dies.
    if (storedElements > maxStoredElements) {
      reasons.add('memoryGuard')
      break
    }
  }
  return {
    paths,
    truncated: reasons.size > 0,
    reasons: [...reasons],
    stats: { visitedSteps, emittedPaths: paths.length, peakStoredElements },
  }
}

export function childrenOf(standardGraph) {
  const children = new Map(standardGraph.nodes.map((n) => [n.id, []]))
  for (const n of standardGraph.nodes) {
    for (const input of n.inputs ?? []) children.get(input).push(n.id)
  }
  return children
}

function applyEventByCopy(snapshot, event) {
  if (event.type === 'change') return applyChanges(snapshot, event.changes)
  if (event.type === 'reverify') return reverifyInputs(snapshot, { id: event.id })
  throw new Error('prototype B supports change and reverify events only')
}

// One full snapshot per revision.
export function buildFullCloneHistory(baseline, events) {
  const snapshots = [structuredClone(baseline)]
  for (const event of events) {
    snapshots.push(applyEventByCopy(snapshots[snapshots.length - 1], event))
  }
  return {
    head: events.length,
    reconstruct(revision) {
      return snapshots[revision]
    },
  }
}
