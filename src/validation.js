// Shared boundary validation helpers.
// Trust boundary: never include caller identifiers or input values in Error messages.

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Copy a caller's array so that each element is read once. A hole becomes
// `undefined` and is then rejected like any other bad element. Anything that is
// not an array is returned as it is, for the caller to reject.
export function readArray(value) {
  if (!Array.isArray(value)) return value
  const { length } = value
  const out = []
  for (let i = 0; i < length; i++) out.push(value[i])
  return out
}

export function isNonEmptyCode(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function isOptionalVersion(value) {
  return value === undefined || value === null || isNonEmptyCode(value)
}

export function normalizeOptionalVersion(value) {
  return value === undefined || value === null ? null : value
}

export function isBudgetInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// EG-09: `generation` counts incarnations of a node. Absent means 0.
export function parseGeneration(value, message) {
  if (value === undefined) return 0
  // Strictly below the largest safe integer, so the next incarnation is
  // always representable.
  if (!isBudgetInteger(value) || value >= Number.MAX_SAFE_INTEGER) throw new Error(message)
  return value
}

// EG-09: the generation a tombstone gets when it comes back. It is above the
// deleted incarnation AND above every generation any edge claims to have
// approved, so no recorded approval can ever match the new incarnation.
export function nextGeneration(tombstoneGeneration, highestConsumedGeneration) {
  return Math.max(tombstoneGeneration, highestConsumedGeneration) + 1
}

// EG-09: how the current incarnation came back. Only a later incarnation has one.
export function parseRestoration(value, generation) {
  if (value === undefined) return null
  if ((value !== 'restore' && value !== 'reappear') || generation < 1) {
    throw new Error('invalid node')
  }
  return value
}

export function parseEdge(inp) {
  if (!isRecord(inp)) throw new Error('invalid edge')
  const { id, consumedVersion, consumedGeneration, lapsed } = inp
  if (!isNonEmptyCode(id) || !isOptionalVersion(consumedVersion)) throw new Error('invalid edge')
  if (lapsed !== undefined && typeof lapsed !== 'boolean') throw new Error('invalid edge')
  return {
    id,
    consumedVersion: normalizeOptionalVersion(consumedVersion),
    consumedGeneration: parseGeneration(consumedGeneration, 'invalid edge'),
    lapsed: lapsed === true,
  }
}

// Dependencies of one live node, validated to the same rules as the evaluators.
export function parseDeps(shape, rawInputs, rawGroups) {
  if (shape === 'alternatives') {
    if (!Array.isArray(rawGroups)) throw new Error('invalid node')
    const consumedByInput = new Map()
    return readArray(rawGroups).map((g) => {
      if (!isRecord(g)) throw new Error('invalid group')
      const { mode, inputs: rawMembers } = g
      const inputs = readArray(rawMembers)
      if ((mode !== 'all-of' && mode !== 'any-of') || !Array.isArray(inputs) || inputs.length === 0) {
        throw new Error('invalid group')
      }
      const seen = new Set()
      return {
        mode,
        inputs: inputs.map((inp) => {
          const edge = parseEdge(inp)
          if (seen.has(edge.id)) throw new Error('invalid group')
          seen.add(edge.id)
          const prior = consumedByInput.get(edge.id)
          if (prior === undefined) {
            consumedByInput.set(edge.id, edge)
          } else if (
            prior.consumedVersion !== edge.consumedVersion ||
            prior.consumedGeneration !== edge.consumedGeneration ||
            prior.lapsed !== edge.lapsed
          ) {
            throw new Error('invalid group')
          }
          return edge
        }),
      }
    })
  }
  if (!Array.isArray(rawInputs)) throw new Error('invalid node')
  const seen = new Set()
  return readArray(rawInputs).map((inp) => {
    if (shape === 'standard') {
      if (!isNonEmptyCode(inp)) throw new Error('invalid edge')
      if (seen.has(inp)) throw new Error('invalid node')
      seen.add(inp)
      return inp
    }
    const edge = parseEdge(inp)
    if (seen.has(edge.id)) throw new Error('invalid node')
    seen.add(edge.id)
    return edge
  })
}

// EG-14b: what a tombstone remembers about the dependencies of the version that
// was deleted. `null` means nothing was recorded, which is not the same as an
// empty record: an empty record says the deleted node was a source.
// A restoration turns the record into live edges, so it must have the shape of
// the snapshot: `formerGroups` with `groups`, `formerInputs` with `inputs`, and
// the same kind of element. An empty record under the wrong key is refused too.
function parseFormerDeps(shape, formerInputs, formerGroups) {
  if (formerInputs === undefined && formerGroups === undefined) return null
  if (shape === 'alternatives') {
    if (formerInputs !== undefined) throw new Error('invalid node')
    return { shape, deps: parseDeps(shape, undefined, formerGroups) }
  }
  const inputs = readArray(formerInputs)
  if (formerGroups !== undefined || !Array.isArray(inputs)) throw new Error('invalid node')
  if (inputs.length > 0 && (typeof inputs[0] === 'string') !== (shape === 'standard')) {
    throw new Error('invalid node')
  }
  return { shape, deps: parseDeps(shape, inputs, undefined) }
}

// Every approval a tombstone remembers. The standard shape records none.
export function forEachFormerEdge(tombstone, visit) {
  const { former } = tombstone
  if (former === null) return
  if (former.shape === 'versioned') former.deps.forEach(visit)
  else if (former.shape === 'alternatives') for (const g of former.deps) g.inputs.forEach(visit)
}

// EG-14b: `lineage: 'unresolved'` on a live node says its dependencies are not
// known. Such a node declares none, and is never read as a source. Returns
// `true` when unresolved.
export function parseLineage(node, inputs, groups) {
  const { lineage, formerInputs, formerGroups } = node
  // Former dependencies belong to a tombstone. On a live node they would be a
  // second, contradicting dependency list.
  if (formerInputs !== undefined || formerGroups !== undefined) throw new Error('invalid node')
  if (lineage === undefined) return false
  if (lineage !== 'unresolved' || !isAbsentOrEmptyArray(inputs) || !isAbsentOrEmptyArray(groups)) {
    throw new Error('invalid node')
  }
  return true
}

// EG-14: what a node states about itself, whatever the manifest as a whole says.
//   'observed'        a live node: its version and its full dependency list were
//                     seen.
//   'unobserved'      a live node: nothing about it was seen, not even whether it
//                     still exists.
//   'confirmedAbsent' a tombstone: the removal was confirmed independently.
// Absent (`null` here) means no statement: only the manifest's `complete` counts.
// A statement that contradicts the node or the manifest is rejected.
export function parseEvidence(value, { isTombstone, version, unresolved, complete }) {
  if (value === undefined) return null
  const known = version !== undefined && version !== null
  const holds = isTombstone
    ? value === 'confirmedAbsent'
    : value === 'observed'
      ? known && !unresolved
      : value === 'unobserved' && !known && !complete
  if (!holds) throw new Error('invalid node')
  return value
}

// A removal is confirmed by a complete manifest or by the tombstone's own evidence.
export function isConfirmedAbsent(tombstone, complete) {
  return complete || tombstone.evidence === 'confirmedAbsent'
}

export function validateGraphShell(graph, changes, invalidChangesMessage = 'invalid change') {
  if (!isRecord(graph)) throw new Error('invalid graph')
  const { scope, nodes, complete, danglingReferences, lifecycle, strictApprovals } = graph
  if (!isNonEmptyCode(scope) || typeof complete !== 'boolean' || !Array.isArray(nodes)) {
    throw new Error('invalid graph')
  }
  // EG-08: `danglingReferences` is a reserved snapshot policy. Absent or 'reject'
  // keeps the 0.1 contract (an unresolved edge fails the whole call).
  if (
    danglingReferences !== undefined &&
    danglingReferences !== 'reject' &&
    danglingReferences !== 'report'
  ) {
    throw new Error('invalid graph')
  }
  // EG-08: `lifecycle: true` asks for lifecycle-aware results even when the
  // snapshot currently holds no tombstone.
  if (lifecycle !== undefined && typeof lifecycle !== 'boolean') {
    throw new Error('invalid graph')
  }
  if (strictApprovals !== undefined && typeof strictApprovals !== 'boolean') {
    throw new Error('invalid graph')
  }
  if (!Array.isArray(changes)) {
    throw new Error(invalidChangesMessage)
  }
  return {
    scope,
    nodes,
    complete,
    reportDangling: danglingReferences === 'report',
    lifecycleOptIn: lifecycle === true,
    strictApprovals: strictApprovals === true,
  }
}

// EG-08: `state` is a reserved node discriminator. Absent or 'live' is an
// ordinary node; 'deleted' is a tombstone. Any other value fails the call.
export function isTombstoneState(state) {
  if (state === undefined || state === 'live') return false
  if (state === 'deleted') return true
  throw new Error('invalid node')
}

function isAbsentOrEmptyArray(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0)
}

// A tombstone records that a node existed and was removed. It carries no
// current version and no live dependencies. What it depended on may be recorded
// apart, as `formerInputs` or `formerGroups` (EG-14b), in the snapshot's `shape`.
export function parseTombstone(scope, shape, fields) {
  const {
    nodeScope,
    id,
    version,
    inputs,
    groups,
    deletedFromVersion,
    tombstoneAt,
    generation,
    lineage,
    formerInputs,
    formerGroups,
    evidence,
  } = fields
  if (
    nodeScope !== scope ||
    !isNonEmptyCode(id) ||
    (version !== undefined && version !== null) ||
    !isOptionalVersion(deletedFromVersion) ||
    !isOptionalVersion(tombstoneAt) ||
    !isAbsentOrEmptyArray(inputs) ||
    !isAbsentOrEmptyArray(groups) ||
    lineage !== undefined
  ) {
    throw new Error('invalid node')
  }
  return {
    id,
    deletedFromVersion: normalizeOptionalVersion(deletedFromVersion),
    tombstoneAt: normalizeOptionalVersion(tombstoneAt),
    generation: parseGeneration(generation, 'invalid node'),
    former: parseFormerDeps(shape, formerInputs, formerGroups),
    evidence: parseEvidence(evidence, { isTombstone: true }),
  }
}

// `versions` maps every declared node id to its current version, or `null` when
// the version is unknown or the node is a tombstone. `tombstones` maps the id of
// each tombstone to its record.
//
// Update: { scope, id, from, to } (0.1 contract; `kind: 'update'` is optional).
// Delete: { scope, id, kind: 'delete', from } with no `to` (EG-08). A deletion
//   asserts confirmed removal, so it is refused on an incomplete manifest unless
//   the change itself says how it is known: `evidence: 'confirmedAbsent'`
//   (EG-14). With that evidence `from` may be `null`, for a node whose version
//   was not known when it was removed.
// Restore / reappear: { scope, id, kind, to } with no `from` (EG-09). The target
//   must be a tombstone.
// Regain visibility: { scope, id, kind: 'regainVisibility', to }. The target
//   must be live with an unknown version.
// Lose visibility: { scope, id, kind: 'loseVisibility', from }. Only an
//   incomplete manifest can hold an unknown version.
const CHANGE_KINDS = new Set([
  'update',
  'delete',
  'restore',
  'reappear',
  'regainVisibility',
  'loseVisibility',
])

export function validateChanges(
  scope,
  versions,
  changes,
  complete = true,
  tombstones = null,
  allowVisibility = true,
) {
  const seen = new Set()
  const effectiveChanges = []
  let usesKinds = false
  let unconfirmedDeletion = false
  for (const c of changes) {
    if (!isRecord(c)) throw new Error('invalid change')
    const { scope: cScope, id, kind, from, to, tombstoneAt, evidence } = c
    if (kind !== undefined && !CHANGE_KINDS.has(kind)) throw new Error('invalid change')
    // Only a removal carries evidence, and only one kind of it. A partition that
    // was not read, an unknown version or a possible move is none.
    if (evidence !== undefined && (kind !== 'delete' || evidence !== 'confirmedAbsent')) {
      throw new Error('invalid change')
    }
    if (cScope !== scope || !versions.has(id) || seen.has(id)) throw new Error('invalid change')
    const currentVersion = versions.get(id)

    if (kind === 'restore' || kind === 'reappear') {
      const tombstone = tombstones === null ? undefined : tombstones.get(id)
      if (tombstone === undefined || from !== undefined || !isNonEmptyCode(to)) {
        throw new Error('invalid change')
      }
      seen.add(id)
      usesKinds = true
      effectiveChanges.push({ scope: cScope, id, kind, to })
      continue
    }
    // Every other kind targets a live node.
    if (tombstones !== null && tombstones.has(id)) throw new Error('invalid change')

    if (kind === 'regainVisibility') {
      if (!allowVisibility || currentVersion !== null || from !== undefined || !isNonEmptyCode(to)) {
        throw new Error('invalid change')
      }
      seen.add(id)
      usesKinds = true
      effectiveChanges.push({ scope: cScope, id, kind, to })
      continue
    }

    const isDelete = kind === 'delete'
    const isLose = kind === 'loseVisibility'
    // The one change that may name an unknown version: a confirmed removal.
    const fromUnknown = from === null && currentVersion === null && evidence !== undefined
    if (
      (!fromUnknown && !isNonEmptyCode(from)) ||
      (isDelete
        ? to !== undefined || !isOptionalVersion(tombstoneAt)
        : isLose
          ? to !== undefined || !allowVisibility || complete
          : !isNonEmptyCode(to))
    ) {
      throw new Error('invalid change')
    }
    if (!fromUnknown && (currentVersion === null || currentVersion !== from)) {
      throw new Error('invalid change')
    }
    seen.add(id)
    if (kind !== undefined) usesKinds = true
    if (isDelete) {
      if (!complete && evidence === undefined) unconfirmedDeletion = true
      const change = {
        scope: cScope,
        id,
        kind: 'delete',
        from,
        tombstoneAt: normalizeOptionalVersion(tombstoneAt),
      }
      if (evidence !== undefined) change.evidence = evidence
      effectiveChanges.push(change)
    } else if (isLose) {
      effectiveChanges.push({ scope: cScope, id, kind, from })
    } else if (to !== from) {
      effectiveChanges.push({
        scope: cScope,
        id,
        from,
        to,
      })
    }
  }
  // Malformed input is reported first; a well-formed deletion on an incomplete
  // manifest is a distinct, fixed failure.
  if (unconfirmedDeletion) throw new Error('unconfirmed deletion')
  return { effectiveChanges, usesKinds }
}
