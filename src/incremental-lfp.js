// Incremental least-fixed-point (LFP) grounding with exact FIFO discovery-order
// equivalence, plus incremental greatest-fixed-point (GFP) maintenance for
// alternatives graphs with cycles and any-of groups.
//
// Browser-safe (zero node:* imports), iterative (no recursion over graph depth),
// prototype-safe (dense integer node indices 0..N-1).

export const EDGE_FRESH = 0
export const EDGE_STALE = 1
export const EDGE_UNKNOWN = 2
export const EDGE_DELETED = 3
export const EDGE_RESTORED = 4
export const EDGE_DANGLING = 5

const EMPTY_INT32 = new Int32Array(0)

// Exact closed-form discovery-order comparison (pos(a) vs pos(b)) for two
// currently grounded nodes. Outside the dirty set, `basePos` preserves the
// exact relative order of `computeLocalLfp`'s BFS queue; inside the dirty set,
// walking `via` terminates at most |dirty| steps before both chains exit dirty.
function cmpPos(eng, a, b, evalDirty) {
  if (a === b) return 0
  const da = eng.depth[a]
  const db = eng.depth[b]
  if (da !== db) return da - db
  let x = a
  let y = b
  let lastX = x
  let lastY = y
  const cDirty = eng.committedDirty
  while (x !== y && (cDirty.has(x) || cDirty.has(y) || (evalDirty !== null && (evalDirty.has(x) || evalDirty.has(y))))) {
    lastX = x
    lastY = y
    x = eng.via[x]
    y = eng.via[y]
    if (x === -1) break
  }
  if (x === y || x === -1) return lastX - lastY
  return eng.basePos[x] - eng.basePos[y]
}

function cmpHeapEntry(eng, a, b, evalDirty) {
  if (a.depth !== b.depth) return a.depth - b.depth
  if (a.depth === 0) return a.idx - b.idx
  const c = cmpPos(eng, a.via, b.via, evalDirty)
  if (c !== 0) return c
  return a.idx - b.idx
}

function heapPush(heap, entry, eng, evalDirty) {
  let i = heap.length
  heap.push(entry)
  while (i > 0) {
    const p = (i - 1) >>> 1
    if (cmpHeapEntry(eng, heap[p], entry, evalDirty) <= 0) break
    heap[i] = heap[p]
    i = p
  }
  heap[i] = entry
}

function heapPop(heap, eng, evalDirty) {
  const top = heap[0]
  const last = heap.pop()
  const len = heap.length
  if (len > 0) {
    let i = 0
    while (true) {
      let best = i
      const l = (i << 1) + 1
      const r = l + 1
      if (l < len && cmpHeapEntry(eng, heap[l], last, evalDirty) < 0) best = l
      if (r < len && cmpHeapEntry(eng, heap[r], best === i ? last : heap[l], evalDirty) < 0) best = r
      if (best === i) break
      heap[i] = heap[best]
      i = best
    }
    heap[i] = last
  }
  return top
}

function heapify(heap, eng, evalDirty) {
  const len = heap.length
  for (let start = (len >>> 1) - 1; start >= 0; start--) {
    let i = start
    const cur = heap[i]
    while (true) {
      let best = i
      const l = (i << 1) + 1
      const r = l + 1
      if (l < len && cmpHeapEntry(eng, heap[l], cur, evalDirty) < 0) best = l
      if (r < len && cmpHeapEntry(eng, heap[r], best === i ? cur : heap[l], evalDirty) < 0) best = r
      if (best === i) break
      heap[i] = heap[best]
      i = best
    }
    heap[i] = cur
  }
}

export class LfpEngine {
  constructor(state, trackNonFreshLive = false) {
    this.state = state
    const n = state.n
    this.trackNonFreshLive = trackNonFreshLive
    this.grounded = new Uint8Array(n)
    this.depth = new Int32Array(n).fill(-1)
    this.via = new Int32Array(n).fill(-1)
    this.groupIndex = new Int32Array(n).fill(-1)
    this.groupWinners = new Array(n).fill(null)
    this.supportInputs = new Array(n).fill(null)
    this.supportChildren = Array.from({ length: n }, () => new Set())
    this.basePos = new Int32Array(n).fill(-1)
    this.committedDirty = new Set()
    this.groundingRecords = new Array(n).fill(null)
    this.freshCount = 0
    this.nonFreshLive = trackNonFreshLive ? new Set() : null
  }

  _registerSupport(idx, groups, winners) {
    if (groups.length === 0) {
      this.supportInputs[idx] = EMPTY_INT32
      return
    }
    let seen = null
    const list = []
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (g.mode === 'all-of') {
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const u = g.inputs[ii].inputIdx
          if (list.length === 0) {
            list.push(u)
          } else if (list.length === 1) {
            if (list[0] !== u) list.push(u)
          } else {
            if (seen === null) seen = new Set(list)
            if (!seen.has(u)) {
              seen.add(u)
              list.push(u)
            }
          }
        }
      } else {
        const u = winners[gi]
        if (list.length === 0) {
          list.push(u)
        } else if (list.length === 1) {
          if (list[0] !== u) list.push(u)
        } else {
          if (seen === null) seen = new Set(list)
          if (!seen.has(u)) {
            seen.add(u)
            list.push(u)
          }
        }
      }
    }
    const arr = new Int32Array(list)
    this.supportInputs[idx] = arr
    for (let i = 0; i < arr.length; i++) {
      this.supportChildren[arr[i]].add(idx)
    }
  }

  _unregisterSupport(idx) {
    const arr = this.supportInputs[idx]
    if (arr !== null) {
      for (let i = 0; i < arr.length; i++) {
        this.supportChildren[arr[i]].delete(idx)
      }
      this.supportInputs[idx] = null
    }
  }

  _makeRecord(idx, viaIdx, groupIndex, depth) {
    return Object.freeze({
      id: this.state.ids[idx],
      via: viaIdx === -1 ? null : this.state.ids[viaIdx],
      groupIndex: viaIdx === -1 ? null : groupIndex,
      depth,
    })
  }

  // Exact O(N + E) initial build / compaction matching `computeLocalLfp`.
  buildFull(isBlocked) {
    const { n, deps, versions, tombstones } = this.state
    this.grounded.fill(0)
    this.depth.fill(-1)
    this.via.fill(-1)
    this.groupIndex.fill(-1)
    this.basePos.fill(-1)
    this.committedDirty.clear()
    this.freshCount = 0
    if (this.nonFreshLive !== null) this.nonFreshLive.clear()

    const listeners = Array.from({ length: n }, () => [])
    const remainingByNode = new Array(n).fill(null)
    const unsatisfiedCount = new Int32Array(n)
    const queue = []

    for (let i = 0; i < n; i++) {
      this.groupWinners[i] = null
      this.supportInputs[i] = null
      this.supportChildren[i].clear()
      this.groundingRecords[i] = null
    }

    for (let id = 0; id < n; id++) {
      if (isBlocked(id) || versions[id] === null) continue
      const groups = deps[id]
      if (groups.length === 0) {
        this.grounded[id] = 1
        this.depth[id] = 0
        this.via[id] = -1
        this.groupIndex[id] = -1
        this.groupWinners[id] = EMPTY_INT32
        this.supportInputs[id] = EMPTY_INT32
        this.groundingRecords[id] = this._makeRecord(id, -1, -1, 0)
        this.basePos[id] = queue.length
        this.freshCount++
        queue.push(id)
        continue
      }

      const remaining = new Int32Array(groups.length)
      let impossible = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        if (g.mode === 'all-of') {
          let allFresh = true
          for (let ii = 0; ii < g.inputs.length; ii++) {
            if (g.inputs[ii].status !== EDGE_FRESH) {
              allFresh = false
              break
            }
          }
          if (!allFresh) {
            remaining[gi] = -1
            impossible = true
          } else {
            remaining[gi] = g.inputs.length
          }
        } else {
          let freshCount = 0
          for (let ii = 0; ii < g.inputs.length; ii++) {
            if (g.inputs[ii].status === EDGE_FRESH) freshCount++
          }
          if (freshCount === 0) {
            remaining[gi] = -1
            impossible = true
          } else {
            remaining[gi] = 1
          }
        }
      }
      if (impossible) continue

      remainingByNode[id] = remaining
      unsatisfiedCount[id] = groups.length
      this.groupWinners[id] = new Int32Array(groups.length).fill(-1)

      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const inp = g.inputs[ii]
          if (inp.status === EDGE_FRESH) {
            listeners[inp.inputIdx].push(id, gi)
          }
        }
      }
    }

    for (let qi = 0; qi < queue.length; qi++) {
      const u = queue[qi]
      const list = listeners[u]
      for (let li = 0; li < list.length; li += 2) {
        const nodeId = list[li]
        const gi = list[li + 1]
        if (this.grounded[nodeId] === 1) continue
        const remaining = remainingByNode[nodeId]
        if (remaining[gi] <= 0) continue
        remaining[gi]--
        if (remaining[gi] === 0) {
          if (deps[nodeId][gi].mode === 'any-of') {
            this.groupWinners[nodeId][gi] = u
          }
          const nextUnsat = unsatisfiedCount[nodeId] - 1
          unsatisfiedCount[nodeId] = nextUnsat
          if (nextUnsat === 0) {
            const d = this.depth[u] + 1
            this.grounded[nodeId] = 1
            this.depth[nodeId] = d
            this.via[nodeId] = u
            this.groupIndex[nodeId] = gi
            this.basePos[nodeId] = queue.length
            this.freshCount++
            this._registerSupport(nodeId, deps[nodeId], this.groupWinners[nodeId])
            this.groundingRecords[nodeId] = this._makeRecord(nodeId, u, gi, d)
            queue.push(nodeId)
          }
        }
      }
    }

    // Clear partial groupWinners left on ungrounded nodes and populate nonFreshLive.
    for (let i = 0; i < n; i++) {
      if (this.grounded[i] === 0) {
        this.groupWinners[i] = null
        if (this.nonFreshLive !== null && tombstones[i] === null) {
          this.nonFreshLive.add(i)
        }
      }
    }
  }

  _computeCandidate(idx, isBlocked, evalDirty) {
    const { deps, versions } = this.state
    if (isBlocked(idx) || versions[idx] === null) return null
    const groups = deps[idx]
    if (groups.length === 0) {
      return { idx, depth: 0, via: -1, groupIndex: -1, winners: EMPTY_INT32 }
    }
    const winners = new Int32Array(groups.length)
    let bestVia = -1
    let bestGi = -1
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      const inputs = g.inputs
      let grpWin = -1
      if (g.mode === 'all-of') {
        winners[gi] = -1
        for (let ii = 0; ii < inputs.length; ii++) {
          const inp = inputs[ii]
          if (inp.status !== EDGE_FRESH) return null
          const u = inp.inputIdx
          if (this.grounded[u] === 0) return null
          if (grpWin === -1 || cmpPos(this, u, grpWin, evalDirty) > 0) grpWin = u
        }
      } else {
        for (let ii = 0; ii < inputs.length; ii++) {
          const inp = inputs[ii]
          if (inp.status !== EDGE_FRESH) continue
          const u = inp.inputIdx
          if (this.grounded[u] === 0) continue
          if (grpWin === -1 || cmpPos(this, u, grpWin, evalDirty) < 0) grpWin = u
        }
        if (grpWin === -1) return null
        winners[gi] = grpWin
      }
      if (bestVia === -1 || cmpPos(this, grpWin, bestVia, evalDirty) >= 0) {
        bestVia = grpWin
        bestGi = gi
      }
    }
    return {
      idx,
      depth: this.depth[bestVia] + 1,
      via: bestVia,
      groupIndex: bestGi,
      winners,
    }
  }

  // Incremental DRed update.
  // - When `commit === false` (speculative `evaluate`), `seeds` are newly
  //   blocked nodes; returns `{ overflow, undo, changedGrounded }` where `undo()`
  //   restores the exact prior state.
  // - When `commit === true` (committed mutation), `seeds` are all nodes whose
  //   own blocked/version/edge state may have changed (both removals and
  //   potential improvements); also runs Step 4 any-of improvement detection.
  update(seeds, isBlocked, { commit, visitBudget, stats }) {
    const { deps, children, tombstones } = this.state
    const evalDirty = commit ? null : new Set()
    const saved = commit ? null : new Map()
    const changedNodes = new Set()

    const saveBeforeModify = (idx) => {
      if (saved === null || saved.has(idx)) return
      saved.set(idx, {
        grounded: this.grounded[idx],
        depth: this.depth[idx],
        via: this.via[idx],
        groupIndex: this.groupIndex[idx],
        groupWinners: this.groupWinners[idx],
        supportInputs: this.supportInputs[idx],
        groundingRecord: this.groundingRecords[idx],
        wasNonFreshLive: this.nonFreshLive !== null ? this.nonFreshLive.has(idx) : false,
      })
    }

    const markDirty = (idx) => {
      changedNodes.add(idx)
      if (commit) this.committedDirty.add(idx)
      else evalDirty.add(idx)
    }

    const unground = (idx) => {
      if (this.grounded[idx] === 0) return false
      saveBeforeModify(idx)
      markDirty(idx)
      this._unregisterSupport(idx)
      this.grounded[idx] = 0
      this.depth[idx] = -1
      this.via[idx] = -1
      this.groupIndex[idx] = -1
      this.groupWinners[idx] = null
      this.groundingRecords[idx] = null
      this.freshCount--
      if (this.nonFreshLive !== null && tombstones[idx] === null) {
        this.nonFreshLive.add(idx)
      }
      return true
    }

    const setGrounded = (idx, cand) => {
      saveBeforeModify(idx)
      markDirty(idx)
      this.grounded[idx] = 1
      this.depth[idx] = cand.depth
      this.via[idx] = cand.via
      this.groupIndex[idx] = cand.groupIndex
      this.groupWinners[idx] = cand.winners
      this._registerSupport(idx, deps[idx], cand.winners)
      this.groundingRecords[idx] = this._makeRecord(idx, cand.via, cand.groupIndex, cand.depth)
      this.freshCount++
      if (this.nonFreshLive !== null) this.nonFreshLive.delete(idx)
    }

    const undo = () => {
      if (saved === null) return
      // First clear current support registrations for all modified nodes,
      // then restore fields, then re-register saved supports.
      for (const idx of saved.keys()) {
        this._unregisterSupport(idx)
      }
      for (const [idx, rec] of saved) {
        if (this.grounded[idx] !== rec.grounded) {
          this.freshCount += rec.grounded - this.grounded[idx]
        }
        this.grounded[idx] = rec.grounded
        this.depth[idx] = rec.depth
        this.via[idx] = rec.via
        this.groupIndex[idx] = rec.groupIndex
        this.groupWinners[idx] = rec.groupWinners
        this.supportInputs[idx] = rec.supportInputs
        this.groundingRecords[idx] = rec.groundingRecord
        if (this.nonFreshLive !== null) {
          if (rec.wasNonFreshLive) this.nonFreshLive.add(idx)
          else this.nonFreshLive.delete(idx)
        }
      }
      for (const [idx, rec] of saved) {
        const arr = rec.supportInputs
        if (arr !== null) {
          for (let i = 0; i < arr.length; i++) {
            this.supportChildren[arr[i]].add(idx)
          }
        }
      }
    }

    // Step 2: Over-delete along support edges from all seeds.
    const delQueue = []
    const inDeleted = new Set()

    const enqueueOverDelete = (startList) => {
      const newlyDeleted = []
      for (let i = 0; i < startList.length; i++) {
        const idx = startList[i]
        if (inDeleted.has(idx)) continue
        inDeleted.add(idx)
        delQueue.push(idx)
        newlyDeleted.push(idx)
      }
      for (let qi = delQueue.length - newlyDeleted.length; qi < delQueue.length; qi++) {
        const u = delQueue[qi]
        stats.visitedNodes++
        if (stats.visitedNodes > visitBudget) return null
        if (this.grounded[u] === 1) {
          const kids = this.supportChildren[u]
          if (kids.size > 0) {
            for (const v of kids) {
              stats.visitedEdges++
              if (!inDeleted.has(v)) {
                inDeleted.add(v)
                delQueue.push(v)
                newlyDeleted.push(v)
              }
            }
          }
          unground(u)
        }
      }
      return newlyDeleted
    }

    const initialDeleted = enqueueOverDelete(seeds)
    if (initialDeleted === null) {
      if (!commit) undo()
      return { overflow: true, undo, changedNodes }
    }

    // Step 3: Seed re-derivation min-heap with any node in `inDeleted` that is
    // currently locally satisfiable from surviving grounded nodes.
    const heap = []
    for (let i = 0; i < initialDeleted.length; i++) {
      const idx = initialDeleted[i]
      if (this.grounded[idx] === 1) continue
      const cand = this._computeCandidate(idx, isBlocked, evalDirty)
      if (cand !== null) heapPush(heap, cand, this, evalDirty)
    }

    // Also on commit, keep nonFreshLive accurate for any seed that became a
    // tombstone or became live ungrounded.
    if (commit && this.nonFreshLive !== null) {
      for (let i = 0; i < seeds.length; i++) {
        const idx = seeds[i]
        if (this.grounded[idx] === 0) {
          if (tombstones[idx] === null) this.nonFreshLive.add(idx)
          else this.nonFreshLive.delete(idx)
        }
      }
    }

    while (heap.length > 0) {
      const top = heapPop(heap, this, evalDirty)
      const u = top.idx
      if (this.grounded[u] === 1) continue
      // Re-validate candidate (protects against stale heap entries).
      const freshCand = this._computeCandidate(u, isBlocked, evalDirty)
      if (freshCand === null) continue
      if (
        freshCand.depth !== top.depth ||
        freshCand.via !== top.via ||
        freshCand.groupIndex !== top.groupIndex
      ) {
        heapPush(heap, freshCand, this, evalDirty)
        continue
      }

      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) {
        if (!commit) undo()
        return { overflow: true, undo, changedNodes }
      }

      setGrounded(u, freshCand)

      const kids = children[u]
      const improvedTargets = commit ? [] : null

      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        stats.visitedEdges++
        if (this.grounded[v] === 0) {
          const cand = this._computeCandidate(v, isBlocked, evalDirty)
          if (cand !== null) heapPush(heap, cand, this, evalDirty)
        } else if (commit) {
          // Step 4: Check if newly grounded/improved `u` beats the current
          // chosen winner of any `any-of` group of grounded consumer `v`.
          const vGroups = deps[v]
          const vWinners = this.groupWinners[v]
          let improved = false
          for (let gi = 0; gi < vGroups.length; gi++) {
            const g = vGroups[gi]
            if (g.mode !== 'any-of') continue
            const curWin = vWinners[gi]
            if (curWin === u) continue
            for (let ii = 0; ii < g.inputs.length; ii++) {
              const inp = g.inputs[ii]
              if (inp.inputIdx === u && inp.status === EDGE_FRESH) {
                if (cmpPos(this, u, curWin, evalDirty) < 0) {
                  improved = true
                }
                break
              }
            }
            if (improved) break
          }
          if (improved) improvedTargets.push(v)
        }
      }

      if (commit && improvedTargets.length > 0) {
        // Over-delete improved consumers and their support closures on the fly.
        // Every such node has old pos > pos(u) and new pos > pos(u), so no
        // already-popped node depended on them.
        const extraDeleted = enqueueOverDelete(improvedTargets)
        if (extraDeleted === null) {
          return { overflow: true, undo, changedNodes }
        }
        // Purge any queued heap entries whose `via` was just over-deleted,
        // then re-heapify and push ready newly-deleted nodes.
        let write = 0
        for (let hi = 0; hi < heap.length; hi++) {
          const e = heap[hi]
          if (e.via === -1 || this.grounded[e.via] === 1) {
            heap[write++] = e
          }
        }
        if (write < heap.length) {
          heap.length = write
          heapify(heap, this, evalDirty)
        }
        for (let i = 0; i < extraDeleted.length; i++) {
          const idx = extraDeleted[i]
          if (this.grounded[idx] === 1) continue
          const cand = this._computeCandidate(idx, isBlocked, evalDirty)
          if (cand !== null) heapPush(heap, cand, this, evalDirty)
        }
      }
    }

    return { overflow: false, undo, changedNodes }
  }
}

export class GfpEngine {
  constructor(state) {
    this.state = state
    const n = state.n
    this.inGfp = new Uint8Array(n)
    this.alive = new Array(n).fill(null)
  }

  buildFull(isBlocked) {
    const { n, deps, versions } = this.state
    this.inGfp.fill(1)
    const listeners = Array.from({ length: n }, () => [])
    const removeQueue = []

    for (let id = 0; id < n; id++) {
      this.alive[id] = null
      if (isBlocked(id) || versions[id] === null) {
        this.inGfp[id] = 0
        removeQueue.push(id)
        continue
      }
      const groups = deps[id]
      const aliveCounts = new Int32Array(groups.length)
      let impossible = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        if (g.mode === 'all-of') {
          let allFresh = true
          for (let ii = 0; ii < g.inputs.length; ii++) {
            if (g.inputs[ii].status !== EDGE_FRESH) {
              allFresh = false
              break
            }
          }
          if (!allFresh) {
            impossible = true
            break
          }
          aliveCounts[gi] = g.inputs.length
        } else {
          let count = 0
          for (let ii = 0; ii < g.inputs.length; ii++) {
            if (g.inputs[ii].status === EDGE_FRESH) count++
          }
          if (count === 0) {
            impossible = true
            break
          }
          aliveCounts[gi] = count
        }
      }
      if (impossible) {
        this.inGfp[id] = 0
        removeQueue.push(id)
        continue
      }
      this.alive[id] = aliveCounts
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const inp = g.inputs[ii]
          if (inp.status === EDGE_FRESH) {
            listeners[inp.inputIdx].push(id, gi)
          }
        }
      }
    }

    for (let qi = 0; qi < removeQueue.length; qi++) {
      const u = removeQueue[qi]
      const list = listeners[u]
      for (let li = 0; li < list.length; li += 2) {
        const nodeId = list[li]
        const gi = list[li + 1]
        if (this.inGfp[nodeId] === 0) continue
        if (deps[nodeId][gi].mode === 'all-of') {
          this.inGfp[nodeId] = 0
          this.alive[nodeId] = null
          removeQueue.push(nodeId)
        } else {
          const counts = this.alive[nodeId]
          counts[gi]--
          if (counts[gi] === 0) {
            this.inGfp[nodeId] = 0
            this.alive[nodeId] = null
            removeQueue.push(nodeId)
          }
        }
      }
    }
  }

  _locallyPossible(idx, isBlocked) {
    const { deps, versions } = this.state
    if (isBlocked(idx) || versions[idx] === null) return false
    const groups = deps[idx]
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]
      if (g.mode === 'all-of') {
        for (let ii = 0; ii < g.inputs.length; ii++) {
          if (g.inputs[ii].status !== EDGE_FRESH) return false
        }
      } else {
        let hasFresh = false
        for (let ii = 0; ii < g.inputs.length; ii++) {
          if (g.inputs[ii].status === EDGE_FRESH) {
            hasFresh = true
            break
          }
        }
        if (!hasFresh) return false
      }
    }
    return true
  }

  // Speculative removal-only update for `evaluate(changes)`.
  removeSpeculative(seeds, { visitBudget, stats }) {
    const { deps, children } = this.state
    const savedInGfp = new Map()
    const savedAlive = new Map()
    const removed = []

    const saveNode = (idx) => {
      if (!savedInGfp.has(idx)) {
        savedInGfp.set(idx, this.inGfp[idx])
        const arr = this.alive[idx]
        savedAlive.set(idx, arr === null ? null : arr.slice())
      }
    }

    const undo = () => {
      for (const [idx, val] of savedInGfp) {
        this.inGfp[idx] = val
        this.alive[idx] = savedAlive.get(idx)
      }
    }

    const queue = []
    for (let i = 0; i < seeds.length; i++) {
      const idx = seeds[i]
      if (this.inGfp[idx] === 1) {
        saveNode(idx)
        this.inGfp[idx] = 0
        this.alive[idx] = null
        queue.push(idx)
        removed.push(idx)
      }
    }

    for (let qi = 0; qi < queue.length; qi++) {
      const u = queue[qi]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) {
        undo()
        return { overflow: true, undo, removed }
      }
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        stats.visitedEdges++
        if (this.inGfp[v] === 0) continue
        const vGroups = deps[v]
        for (let gi = 0; gi < vGroups.length; gi++) {
          const g = vGroups[gi]
          let hasFreshFromU = false
          for (let ii = 0; ii < g.inputs.length; ii++) {
            const inp = g.inputs[ii]
            if (inp.inputIdx === u && inp.status === EDGE_FRESH) {
              hasFreshFromU = true
              break
            }
          }
          if (!hasFreshFromU) continue
          if (g.mode === 'all-of') {
            saveNode(v)
            this.inGfp[v] = 0
            this.alive[v] = null
            queue.push(v)
            removed.push(v)
            break
          } else {
            saveNode(v)
            const counts = this.alive[v]
            counts[gi]--
            if (counts[gi] === 0) {
              this.inGfp[v] = 0
              this.alive[v] = null
              queue.push(v)
              removed.push(v)
              break
            }
          }
        }
      }
    }

    return { overflow: false, undo, removed }
  }

  // Committed update: recompute alive counts on touched nodes, propagate
  // removals, then expand candidate non-members and prune to exact new GFP.
  updateCommit(touchedSeeds, isBlocked, { visitBudget, stats }) {
    const { deps, children } = this.state
    const changed = new Set()

    // Phase 1a: Recompute alive counts on all currently-in-GFP touched nodes
    // BEFORE removing any node from `inGfp`, so removals in Phase 1c never
    // double-decrement a consumer that was also in `touchedSeeds`.
    const toRemove = []
    const seenTouched = new Set()
    for (let i = 0; i < touchedSeeds.length; i++) {
      const idx = touchedSeeds[i]
      if (seenTouched.has(idx) || this.inGfp[idx] === 0) continue
      seenTouched.add(idx)
      if (!this._locallyPossible(idx, isBlocked)) {
        toRemove.push(idx)
        continue
      }
      const groups = deps[idx]
      const counts = new Int32Array(groups.length)
      let fail = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        let cnt = 0
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const inp = g.inputs[ii]
          if (inp.status === EDGE_FRESH && this.inGfp[inp.inputIdx] === 1) cnt++
        }
        if (g.mode === 'all-of' ? cnt < g.inputs.length : cnt === 0) {
          fail = true
          break
        }
        counts[gi] = cnt
      }
      if (fail) toRemove.push(idx)
      else this.alive[idx] = counts
    }

    // Phase 1b: Remove failing touched nodes and drain propagation queue.
    const removeQueue = []
    for (let i = 0; i < toRemove.length; i++) {
      const idx = toRemove[i]
      this.inGfp[idx] = 0
      this.alive[idx] = null
      removeQueue.push(idx)
      changed.add(idx)
    }

    for (let qi = 0; qi < removeQueue.length; qi++) {
      const u = removeQueue[qi]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) return { overflow: true, changed }
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        stats.visitedEdges++
        if (this.inGfp[v] === 0) continue
        const vGroups = deps[v]
        for (let gi = 0; gi < vGroups.length; gi++) {
          const g = vGroups[gi]
          let hasFreshFromU = false
          for (let ii = 0; ii < g.inputs.length; ii++) {
            const inp = g.inputs[ii]
            if (inp.inputIdx === u && inp.status === EDGE_FRESH) {
              hasFreshFromU = true
              break
            }
          }
          if (!hasFreshFromU) continue
          if (g.mode === 'all-of') {
            this.inGfp[v] = 0
            this.alive[v] = null
            removeQueue.push(v)
            changed.add(v)
            break
          } else {
            const counts = this.alive[v]
            counts[gi]--
            if (counts[gi] === 0) {
              this.inGfp[v] = 0
              this.alive[v] = null
              removeQueue.push(v)
              changed.add(v)
              break
            }
          }
        }
      }
    }

    // Phase 2: Candidate non-members reachable from touchedSeeds through non-members.
    const candSet = new Set()
    const candList = []
    for (let i = 0; i < touchedSeeds.length; i++) {
      const idx = touchedSeeds[i]
      if (this.inGfp[idx] === 0 && !candSet.has(idx) && this._locallyPossible(idx, isBlocked)) {
        candSet.add(idx)
        candList.push(idx)
      }
    }
    for (let qi = 0; qi < candList.length; qi++) {
      const u = candList[qi]
      stats.visitedNodes++
      if (stats.visitedNodes > visitBudget) return { overflow: true, changed }
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        stats.visitedEdges++
        if (this.inGfp[v] === 0 && !candSet.has(v) && this._locallyPossible(v, isBlocked)) {
          candSet.add(v)
          candList.push(v)
        }
      }
    }

    if (candList.length === 0) return { overflow: false, changed }

    // Assume all candidates alive, compute counts BEFORE setting any to 0
    // (so pruneQueue never double-decrements a later candidate), then prune.
    for (let i = 0; i < candList.length; i++) this.inGfp[candList[i]] = 1

    const pruneQueue = []
    for (let i = 0; i < candList.length; i++) {
      const idx = candList[i]
      const groups = deps[idx]
      const counts = new Int32Array(groups.length)
      let fail = false
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        let cnt = 0
        for (let ii = 0; ii < g.inputs.length; ii++) {
          const inp = g.inputs[ii]
          if (inp.status === EDGE_FRESH && this.inGfp[inp.inputIdx] === 1) cnt++
        }
        if (g.mode === 'all-of' ? cnt < g.inputs.length : cnt === 0) {
          fail = true
          break
        }
        counts[gi] = cnt
      }
      if (fail) pruneQueue.push(idx)
      else this.alive[idx] = counts
    }
    for (let i = 0; i < pruneQueue.length; i++) {
      const idx = pruneQueue[i]
      this.inGfp[idx] = 0
      this.alive[idx] = null
    }

    for (let qi = 0; qi < pruneQueue.length; qi++) {
      const u = pruneQueue[qi]
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        if (!candSet.has(v) || this.inGfp[v] === 0) continue
        const vGroups = deps[v]
        for (let gi = 0; gi < vGroups.length; gi++) {
          const g = vGroups[gi]
          let hasFreshFromU = false
          for (let ii = 0; ii < g.inputs.length; ii++) {
            const inp = g.inputs[ii]
            if (inp.inputIdx === u && inp.status === EDGE_FRESH) {
              hasFreshFromU = true
              break
            }
          }
          if (!hasFreshFromU) continue
          if (g.mode === 'all-of') {
            this.inGfp[v] = 0
            this.alive[v] = null
            pruneQueue.push(v)
            break
          } else {
            const counts = this.alive[v]
            counts[gi]--
            if (counts[gi] === 0) {
              this.inGfp[v] = 0
              this.alive[v] = null
              pruneQueue.push(v)
              break
            }
          }
        }
      }
    }

    // Surviving candidates joined GFP; increment alive counts on already-GFP consumers.
    for (let i = 0; i < candList.length; i++) {
      const u = candList[i]
      if (this.inGfp[u] === 0) continue
      changed.add(u)
      const kids = children[u]
      for (let ki = 0; ki < kids.length; ki++) {
        const v = kids[ki]
        if (candSet.has(v) || this.inGfp[v] === 0) continue
        const vGroups = deps[v]
        const counts = this.alive[v]
        for (let gi = 0; gi < vGroups.length; gi++) {
          const g = vGroups[gi]
          for (let ii = 0; ii < g.inputs.length; ii++) {
            const inp = g.inputs[ii]
            if (inp.inputIdx === u && inp.status === EDGE_FRESH) {
              counts[gi]++
              break
            }
          }
        }
      }
    }

    return { overflow: false, changed }
  }
}
