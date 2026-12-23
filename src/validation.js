// Shared boundary validation helpers.
// Trust boundary: never include caller identifiers or input values in Error messages.

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

export function validateGraphShell(graph, changes, invalidChangesMessage = 'invalid change') {
  if (!isRecord(graph)) throw new Error('invalid graph')
  const { scope, nodes, complete, danglingReferences, lifecycle } = graph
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
  if (!Array.isArray(changes)) {
    throw new Error(invalidChangesMessage)
  }
  return {
    scope,
    nodes,
    complete,
    reportDangling: danglingReferences === 'report',
    lifecycleOptIn: lifecycle === true,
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
// current version and no dependencies of its own.
export function parseTombstone(scope, fields) {
  const { nodeScope, id, version, inputs, groups, deletedFromVersion, tombstoneAt, generation } =
    fields
  if (
    nodeScope !== scope ||
    !isNonEmptyCode(id) ||
    (version !== undefined && version !== null) ||
    !isOptionalVersion(deletedFromVersion) ||
    !isOptionalVersion(tombstoneAt) ||
    !isAbsentOrEmptyArray(inputs) ||
    !isAbsentOrEmptyArray(groups)
  ) {
    throw new Error('invalid node')
  }
  return {
    id,
    deletedFromVersion: normalizeOptionalVersion(deletedFromVersion),
    tombstoneAt: normalizeOptionalVersion(tombstoneAt),
    generation: parseGeneration(generation, 'invalid node'),
  }
}

// `versions` maps every declared node id to its current version, or `null` when
// the version is unknown or the node is a tombstone. `tombstones` maps the id of
// each tombstone to its record.
//
// Update: { scope, id, from, to } (0.1 contract; `kind: 'update'` is optional).
// Delete: { scope, id, kind: 'delete', from } with no `to` (EG-08). A deletion
//   asserts confirmed removal, so it is refused on an incomplete manifest.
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
    const { scope: cScope, id, kind, from, to, tombstoneAt } = c
    if (kind !== undefined && !CHANGE_KINDS.has(kind)) throw new Error('invalid change')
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
    if (
      !isNonEmptyCode(from) ||
      (isDelete
        ? to !== undefined || !isOptionalVersion(tombstoneAt)
        : isLose
          ? to !== undefined || !allowVisibility || complete
          : !isNonEmptyCode(to))
    ) {
      throw new Error('invalid change')
    }
    if (currentVersion === null || currentVersion !== from) {
      throw new Error('invalid change')
    }
    seen.add(id)
    if (kind !== undefined) usesKinds = true
    if (isDelete) {
      if (!complete) unconfirmedDeletion = true
      effectiveChanges.push({
        scope: cScope,
        id,
        kind: 'delete',
        from,
        tombstoneAt: normalizeOptionalVersion(tombstoneAt),
      })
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
