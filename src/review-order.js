// Review dependencies can be cyclic. Collapse SCCs before ordering or counting.
// The two iterative DFS passes leave components in upstream-first order.
export function components(nodes) {
  const seen = new Set()
  const finished = []
  for (const root of nodes) {
    if (seen.has(root)) continue
    const stack = [{ node: root, next: 0 }]
    seen.add(root)
    while (stack.length) {
      const frame = stack.at(-1)
      const child = frame.node.children[frame.next++]
      if (!child) {
        finished.push(frame.node)
        stack.pop()
      } else if (!seen.has(child)) {
        seen.add(child)
        stack.push({ node: child, next: 0 })
      }
    }
  }
  const groups = []
  for (const root of finished.reverse()) {
    if (root.group) continue
    const group = { members: [], children: new Set(), indegree: 0, count: null }
    groups.push(group)
    root.group = group
    const stack = [root]
    while (stack.length) {
      for (const parent of stack.pop().parents) {
        if (parent.group) continue
        parent.group = group
        stack.push(parent)
      }
    }
  }
  for (const node of nodes) {
    const group = node.group
    group.members.push(node)
    for (const { group: child } of node.children) {
      if (group === child || group.children.has(child)) continue
      group.children.add(child)
      child.indegree++
    }
  }
  return groups
}

function popcount(bits) {
  bits -= (bits >>> 1) & 0x55555555
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333)
  return (((bits + (bits >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

// A target contributes just one bit even at a diamond join. Count the entire
// component, then subtract the item itself. Memory is linear, not a closure.
function countTargets(groups, nodes, budget) {
  const work = groups.reduce((sum, g) => sum + 1 + g.children.size, 0)
  if (work * Math.ceil(nodes.length / 32) > budget) return false
  for (const g of groups) g.count = -1
  for (let start = 0; start < nodes.length; start += 32) {
    for (const g of groups) g.bits = 0
    for (let i = start; i < Math.min(start + 32, nodes.length); i++) {
      nodes[i].group.bits |= 1 << (i - start)
    }
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i]
      for (const child of g.children) g.bits |= child.bits
      g.count += popcount(g.bits)
    }
  }
  return true
}

// Kahn's ready set, prioritized by first declaration. Used when the downstream
// count tie-break is unavailable. A heap also handles a very wide fan-out.
function declarationOrder(groups) {
  const heap = []
  const first = g => g.members[0].index
  function push(g) {
    let i = heap.length
    while (i > 0) {
      const parent = (i - 1) >>> 1
      if (first(heap[parent]) < first(g)) break
      heap[i] = heap[parent]
      i = parent
    }
    heap[i] = g
  }
  const order = []
  for (const g of groups) if (!g.indegree) push(g)
  while (heap.length) {
    const g = heap[0]
    order.push(g)
    const last = heap.pop()
    if (heap.length) {
      let i = 0
      while (2 * i + 1 < heap.length) {
        let j = 2 * i + 1
        if (j + 1 < heap.length && first(heap[j + 1]) < first(heap[j])) j++
        if (first(last) < first(heap[j])) break
        heap[i] = heap[j]
        i = j
      }
      heap[i] = last
    }
    for (const child of g.children) if (--child.indegree === 0) push(child)
  }
  return order
}

export function reviewOrder(groups, nodes, budget) {
  const counted = countTargets(groups, nodes, budget)
  // Every component strictly outranks each child by reachability count, so the
  // sorted order is exactly the priority Kahn order when counts are present.
  const order = counted
    ? groups.slice().sort((a, b) => b.count - a.count || a.members[0].index - b.members[0].index)
    : declarationOrder(groups)
  return { ordered: order.flatMap(g => g.members), truncated: !counted }
}

// Multi-source BFS. A failing edge starts at the *input*, which need not be
// affected (or even declared). A local lineage seed has depth zero.
export function tracePaths(nodes, indexes) {
  const roots = new Map()
  for (const n of nodes) if (n.localRoot) roots.set(n.id, n)
  for (const n of nodes) {
    for (const id of n.seeds) {
      if (!roots.has(id)) roots.set(id, { id, children: [] })
      const root = roots.get(id)
      if (!root.localRoot) root.children.push(n)
    }
  }
  const index = n => indexes.get(n.id) ?? Infinity
  const queue = [...roots.values()].sort((a, b) => index(a) - index(b))
  function walk(queue) {
    for (const root of queue) {
      root.depth = 0
      root.root = root.id
    }
    for (const n of queue) {
      for (const child of n.children) {
        if (child.depth !== undefined) continue
        child.root = n.root
        child.depth = n.depth + 1
        child.parent = n
        queue.push(child)
      }
    }
  }
  walk(queue)
  // Only source components unreachable from a failure need a cycle seed.
  walk(nodes.filter(n => n.depth === undefined && n.group.indegree === 0))
}

export function pathFields(node, limit) {
  const shortestPathLength = node.depth ?? 0
  const pathTruncated = shortestPathLength >= limit
  const shortestPath = []
  for (let n = node; n && shortestPath.length < limit - 1; n = n.parent) shortestPath.push(n.id)
  if (shortestPathLength >= limit - 1) shortestPath.push(node.root)
  return { shortestPath: shortestPath.reverse(), shortestPathLength, pathTruncated }
}
