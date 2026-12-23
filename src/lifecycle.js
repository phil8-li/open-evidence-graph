// EG-08: Snapshot lifecycle helpers.
// `applyDeletion` turns confirmed deletions into tombstones without losing the
// edges that former consumers still declare. `migrateToTombstoneSnapshot`
// upgrades a pre-tombstone snapshot (omitted nodes, sentinel versions).
// Both return new plain objects and never mutate or alias their inputs.
// Trust boundary: never include caller identifiers or input values in Error messages.

import {
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  isTombstoneState,
  normalizeOptionalVersion,
  parseTombstone,
  validateGraphShell,
} from './validation.js'

function copyInput(inp) {
  if (typeof inp === 'string') {
    if (!isNonEmptyCode(inp)) throw new Error('invalid edge')
    return { id: inp, copy: inp }
  }
  if (!isRecord(inp)) throw new Error('invalid edge')
  const { id, consumedVersion } = inp
  if (!isNonEmptyCode(id) || !isOptionalVersion(consumedVersion)) throw new Error('invalid edge')
  return { id, copy: { id, consumedVersion: normalizeOptionalVersion(consumedVersion) } }
}

function tombstoneNode(scope, shape, tombstone) {
  const node = { scope, id: tombstone.id, state: 'deleted' }
  node.deletedFromVersion = tombstone.deletedFromVersion
  if (tombstone.tombstoneAt !== null) node.tombstoneAt = tombstone.tombstoneAt
  node[shape] = []
  return node
}

// Read a snapshot of any of the three public shapes into normalized copies.
function readSnapshot(graph, changes, invalidChangesMessage) {
  const { scope, nodes, complete, reportDangling, lifecycleOptIn } = validateGraphShell(
    graph,
    changes,
    invalidChangesMessage,
  )
  const entries = []
  const byId = new Map()
  const references = []
  let graphShape = 'inputs'

  for (const n of nodes) {
    if (!isRecord(n)) throw new Error('invalid node')
    const {
      scope: nodeScope,
      id,
      version,
      inputs: rawInputs,
      groups: rawGroups,
      state,
      deletedFromVersion,
      tombstoneAt,
    } = n
    let entry
    if (isTombstoneState(state)) {
      const tombstone = parseTombstone(scope, {
        nodeScope,
        id,
        version,
        inputs: rawInputs,
        groups: rawGroups,
        deletedFromVersion,
        tombstoneAt,
      })
      entry = { id, tombstone, shape: Array.isArray(rawGroups) ? 'groups' : 'inputs', inputIds: [] }
    } else {
      if (nodeScope !== scope || !isNonEmptyCode(id) || !isOptionalVersion(version)) {
        throw new Error('invalid node')
      }
      const inputIds = []
      const node = { scope, id, version: normalizeOptionalVersion(version) }
      let shape
      if (Array.isArray(rawGroups)) {
        shape = 'groups'
        graphShape = 'groups'
        node.groups = rawGroups.map((g) => {
          if (!isRecord(g)) throw new Error('invalid group')
          const { mode, inputs } = g
          if ((mode !== 'all-of' && mode !== 'any-of') || !Array.isArray(inputs)) {
            throw new Error('invalid group')
          }
          return {
            mode,
            inputs: inputs.map((inp) => {
              const { id: inputId, copy } = copyInput(inp)
              inputIds.push(inputId)
              return copy
            }),
          }
        })
      } else if (Array.isArray(rawInputs)) {
        shape = 'inputs'
        node.inputs = rawInputs.map((inp) => {
          const { id: inputId, copy } = copyInput(inp)
          inputIds.push(inputId)
          return copy
        })
      } else {
        throw new Error('invalid node')
      }
      entry = { id, node, shape, inputIds, tombstone: null }
    }
    if (byId.has(id)) throw new Error('invalid node')
    byId.set(id, entry)
    entries.push(entry)
  }

  for (const entry of entries) {
    for (const inputId of entry.inputIds) references.push({ from: inputId, to: entry.id })
  }

  return { scope, complete, reportDangling, lifecycleOptIn, entries, byId, references, graphShape }
}

function writeSnapshot(snapshot) {
  const graph = { scope: snapshot.scope, complete: snapshot.complete }
  if (snapshot.reportDangling) graph.danglingReferences = 'report'
  if (snapshot.lifecycleOptIn) graph.lifecycle = true
  graph.nodes = snapshot.entries.map((entry) =>
    entry.tombstone !== null
      ? tombstoneNode(snapshot.scope, entry.shape, entry.tombstone)
      : entry.node,
  )
  return graph
}

// Apply confirmed deletions to a snapshot. Each deleted node becomes a tombstone
// in place (declaration order is preserved) and drops its own dependencies.
// Consumers keep their declared edges, so analysis of the result still reports
// every former consumer through `deletedInputEdges`.
export function applyDeletion(graph, changes) {
  const snapshot = readSnapshot(graph, changes, 'invalid change')
  const seen = new Set()
  let unconfirmed = false
  for (const c of changes) {
    if (!isRecord(c)) throw new Error('invalid change')
    const { scope: cScope, id, kind, from, to, tombstoneAt } = c
    const entry = snapshot.byId.get(id)
    if (
      kind !== 'delete' ||
      cScope !== snapshot.scope ||
      entry === undefined ||
      entry.tombstone !== null ||
      !isNonEmptyCode(from) ||
      to !== undefined ||
      !isOptionalVersion(tombstoneAt) ||
      seen.has(id) ||
      entry.node.version !== from
    ) {
      throw new Error('invalid change')
    }
    seen.add(id)
    if (!snapshot.complete) unconfirmed = true
    entry.tombstone = {
      id,
      deletedFromVersion: from,
      tombstoneAt: normalizeOptionalVersion(tombstoneAt),
    }
  }
  if (unconfirmed) throw new Error('unconfirmed deletion')
  return writeSnapshot(snapshot)
}

const MIGRATION_OPTION_KEYS = new Set(['deleted', 'sentinelVersions'])

// Upgrade a pre-tombstone snapshot. `deleted` names nodes the caller confirms
// were removed: a node still present is replaced in place, a node that was
// omitted but is still referenced is appended. `sentinelVersions` lists fake
// version labels (for example '__DELETED__') that earlier callers stored on a
// deleted node. References that remain unresolved are returned, never guessed.
export function migrateToTombstoneSnapshot(graph, options = {}) {
  const snapshot = readSnapshot(graph, [], 'invalid options')
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!MIGRATION_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }
  const { deleted: rawDeleted, sentinelVersions: rawSentinels } = options
  const deleted = rawDeleted === undefined ? [] : rawDeleted
  const sentinels = rawSentinels === undefined ? [] : rawSentinels
  if (!Array.isArray(deleted) || !Array.isArray(sentinels)) throw new Error('invalid options')

  const sentinelSet = new Set()
  for (const label of sentinels) {
    if (!isNonEmptyCode(label) || sentinelSet.has(label)) throw new Error('invalid options')
    sentinelSet.add(label)
  }

  const referenced = new Set(snapshot.references.map((r) => r.from))
  const created = []
  const declared = new Map()
  for (const d of deleted) {
    if (!isRecord(d)) throw new Error('invalid options')
    const { id, deletedFromVersion, tombstoneAt } = d
    if (
      !isNonEmptyCode(id) ||
      declared.has(id) ||
      !isOptionalVersion(deletedFromVersion) ||
      !isOptionalVersion(tombstoneAt)
    ) {
      throw new Error('invalid options')
    }
    const entry = snapshot.byId.get(id)
    // A declared deletion must name something the snapshot knows about.
    if (entry === undefined ? !referenced.has(id) : entry.tombstone !== null) {
      throw new Error('invalid options')
    }
    declared.set(id, {
      explicitVersion: deletedFromVersion !== undefined && deletedFromVersion !== null,
      deletedFromVersion: normalizeOptionalVersion(deletedFromVersion),
      tombstoneAt: normalizeOptionalVersion(tombstoneAt),
    })
  }

  for (const entry of snapshot.entries) {
    if (entry.tombstone !== null) continue
    const decl = declared.get(entry.id)
    const isSentinel = entry.node.version !== null && sentinelSet.has(entry.node.version)
    if (decl === undefined && !isSentinel) continue
    // A sentinel label is not a real version, so it is never kept as one.
    let deletedFromVersion = isSentinel ? null : entry.node.version
    if (decl !== undefined && decl.explicitVersion) deletedFromVersion = decl.deletedFromVersion
    entry.tombstone = {
      id: entry.id,
      deletedFromVersion,
      tombstoneAt: decl === undefined ? null : decl.tombstoneAt,
    }
    created.push({
      ...entry.tombstone,
      origin: decl !== undefined ? 'declared' : 'sentinelVersion',
    })
  }

  for (const [id, decl] of declared) {
    if (snapshot.byId.has(id)) continue
    const entry = {
      id,
      shape: snapshot.graphShape,
      inputIds: [],
      tombstone: { id, deletedFromVersion: decl.deletedFromVersion, tombstoneAt: decl.tombstoneAt },
    }
    snapshot.byId.set(id, entry)
    snapshot.entries.push(entry)
    created.push({ ...entry.tombstone, origin: 'danglingReference' })
  }

  // An incomplete manifest cannot confirm that anything was removed.
  if (created.length > 0 && !snapshot.complete) throw new Error('unconfirmed deletion')

  const unresolvedReferences = []
  for (const entry of snapshot.entries) {
    if (entry.tombstone !== null) continue
    for (const inputId of entry.inputIds) {
      if (!snapshot.byId.has(inputId)) unresolvedReferences.push({ from: inputId, to: entry.id })
    }
  }

  return { graph: writeSnapshot(snapshot), tombstones: created, unresolvedReferences }
}
