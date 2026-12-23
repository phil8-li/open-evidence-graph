// EG-08, EG-09, EG-13: Snapshot lifecycle helpers.
//
// A "working snapshot" is a private, normalized copy of a caller snapshot. Every
// helper reads the caller's objects once, works on the copy, and writes fresh
// plain objects, so inputs are never mutated or aliased.
// Trust boundary: never include caller identifiers or input values in Error messages.

import {
  isNonEmptyCode,
  isOptionalVersion,
  isRecord,
  isTombstoneState,
  nextGeneration,
  normalizeOptionalVersion,
  parseGeneration,
  parseRestoration,
  parseTombstone,
  validateChanges,
  validateGraphShell,
} from './validation.js'

function parseEdge(inp) {
  if (!isRecord(inp)) throw new Error('invalid edge')
  const { id, consumedVersion, consumedGeneration } = inp
  if (!isNonEmptyCode(id) || !isOptionalVersion(consumedVersion)) throw new Error('invalid edge')
  return {
    id,
    consumedVersion: normalizeOptionalVersion(consumedVersion),
    consumedGeneration: parseGeneration(consumedGeneration, 'invalid edge'),
  }
}

// Dependencies of one live node, validated to the same rules as the evaluators.
function parseDeps(shape, rawInputs, rawGroups) {
  if (shape === 'alternatives') {
    if (!Array.isArray(rawGroups)) throw new Error('invalid node')
    const consumedByInput = new Map()
    return rawGroups.map((g) => {
      if (!isRecord(g)) throw new Error('invalid group')
      const { mode, inputs } = g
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
            prior.consumedGeneration !== edge.consumedGeneration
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
  return rawInputs.map((inp) => {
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

function shapeOfRaw(raw) {
  if (Array.isArray(raw.groups)) return 'alternatives'
  if (Array.isArray(raw.inputs) && raw.inputs.length > 0) {
    return typeof raw.inputs[0] === 'string' ? 'standard' : 'versioned'
  }
  return null
}

// Read each caller node exactly once into a plain record.
function readRawNode(n) {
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
  } = n
  return {
    scope,
    id,
    version,
    inputs,
    groups,
    tombstone: isTombstoneState(state),
    deletedFromVersion,
    tombstoneAt,
    generation,
    restoration,
  }
}

function addNode(ws, raw) {
  let entry
  if (raw.tombstone) {
    const tombstone = parseTombstone(ws.scope, {
      nodeScope: raw.scope,
      id: raw.id,
      version: raw.version,
      inputs: raw.inputs,
      groups: raw.groups,
      deletedFromVersion: raw.deletedFromVersion,
      tombstoneAt: raw.tombstoneAt,
      generation: raw.generation,
    })
    if (raw.restoration !== undefined) throw new Error('invalid node')
    entry = {
      id: raw.id,
      tombstone,
      version: null,
      generation: tombstone.generation,
      restoration: null,
      deps: [],
      depKey: Array.isArray(raw.groups) ? 'groups' : Array.isArray(raw.inputs) ? 'inputs' : null,
    }
  } else {
    if (raw.scope !== ws.scope || !isNonEmptyCode(raw.id)) throw new Error('invalid node')
    // The standard shape always needs a version. The others need one only on a
    // complete manifest; the evaluators enforce that when the snapshot is used.
    if (ws.shape === 'standard' ? !isNonEmptyCode(raw.version) : !isOptionalVersion(raw.version)) {
      throw new Error('invalid node')
    }
    const generation = parseGeneration(raw.generation, 'invalid node')
    entry = {
      id: raw.id,
      tombstone: null,
      version: normalizeOptionalVersion(raw.version),
      generation,
      restoration: parseRestoration(raw.restoration, generation),
      deps: parseDeps(ws.shape, raw.inputs, raw.groups),
      depKey: ws.shape === 'alternatives' ? 'groups' : 'inputs',
    }
  }
  if (ws.byId.has(entry.id)) throw new Error('invalid node')
  ws.byId.set(entry.id, entry)
  ws.entries.push(entry)
  ws.versions.set(entry.id, entry.version)
  if (entry.tombstone !== null) ws.tombstones.set(entry.id, entry.tombstone)
  return entry
}

function inputIdsOf(ws, entry) {
  if (entry.tombstone !== null) return []
  if (ws.shape === 'standard') return entry.deps
  if (ws.shape === 'versioned') return entry.deps.map((e) => e.id)
  const out = []
  const seen = new Set()
  for (const g of entry.deps) {
    for (const e of g.inputs) {
      if (seen.has(e.id)) continue
      seen.add(e.id)
      out.push(e.id)
    }
  }
  return out
}

function requireResolved(ws, entry) {
  if (ws.reportDangling) return
  for (const inputId of inputIdsOf(ws, entry)) {
    if (!ws.byId.has(inputId)) throw new Error('unresolved edge')
  }
}

// `shapeHint` settles the shape of a snapshot that declares no edges yet.
export function readSnapshot(graph, changes, invalidChangesMessage, options = {}) {
  const { scope, nodes, complete, reportDangling, lifecycleOptIn } = validateGraphShell(
    graph,
    changes,
    invalidChangesMessage,
  )
  const rawNodes = nodes.map(readRawNode)
  let shape = null
  for (const raw of rawNodes) {
    if (raw.tombstone) continue
    const s = shapeOfRaw(raw)
    if (s === null) continue
    if (shape === null) shape = s
    else if (shape !== s) throw new Error('invalid node')
  }
  if (shape === null) {
    // No live node declares an edge. A tombstone written with `groups: []`
    // still says which shape the snapshot has.
    for (const raw of rawNodes) {
      if (raw.tombstone && Array.isArray(raw.groups)) shape = 'alternatives'
    }
  }
  if (options.shapeHint !== undefined) {
    if (shape !== null && shape !== options.shapeHint) throw new Error('invalid node')
    shape = options.shapeHint
  }
  // A snapshot with no edges at all is read as versioned.
  if (shape === null) shape = 'versioned'
  const ws = {
    scope,
    complete,
    reportDangling,
    lifecycleOptIn,
    shape,
    entries: [],
    byId: new Map(),
    versions: new Map(),
    tombstones: new Map(),
  }
  for (const raw of rawNodes) addNode(ws, raw)
  if (options.strict === true) {
    for (const entry of ws.entries) {
      if (complete && entry.tombstone === null && entry.version === null) {
        throw new Error('invalid node')
      }
      requireResolved(ws, entry)
    }
  }
  return ws
}

function writeEdge(e) {
  const out = { id: e.id, consumedVersion: e.consumedVersion }
  if (e.consumedGeneration > 0) out.consumedGeneration = e.consumedGeneration
  return out
}

function writeNode(ws, entry) {
  if (entry.tombstone !== null) {
    const t = entry.tombstone
    const node = { scope: ws.scope, id: entry.id, state: 'deleted', deletedFromVersion: t.deletedFromVersion }
    if (t.tombstoneAt !== null) node.tombstoneAt = t.tombstoneAt
    if (t.generation > 0) node.generation = t.generation
    node[entry.depKey ?? (ws.shape === 'alternatives' ? 'groups' : 'inputs')] = []
    return node
  }
  const node = { scope: ws.scope, id: entry.id, version: entry.version }
  if (entry.generation > 0) node.generation = entry.generation
  if (entry.restoration !== null) node.restoration = entry.restoration
  if (ws.shape === 'alternatives') {
    node.groups = entry.deps.map((g) => ({ mode: g.mode, inputs: g.inputs.map(writeEdge) }))
  } else if (ws.shape === 'standard') {
    node.inputs = entry.deps.slice()
  } else {
    node.inputs = entry.deps.map(writeEdge)
  }
  return node
}

// Fixed key order, so equal working snapshots serialize to identical JSON.
export function writeSnapshot(ws) {
  const graph = { scope: ws.scope, complete: ws.complete }
  if (ws.reportDangling) graph.danglingReferences = 'report'
  if (ws.lifecycleOptIn) graph.lifecycle = true
  graph.nodes = ws.entries.map((entry) => writeNode(ws, entry))
  return graph
}

// Validate every change against the current state, then apply them all.
// Nothing is mutated when any change is invalid.
export function applyChangesInPlace(ws, changes) {
  if (!Array.isArray(changes)) throw new Error('invalid change')
  const { effectiveChanges } = validateChanges(
    ws.scope,
    ws.versions,
    changes,
    ws.complete,
    ws.tombstones,
    ws.shape !== 'standard',
  )
  // The highest generation any edge claims to have approved, per returning node.
  const highestConsumed = new Map()
  for (const c of effectiveChanges) {
    if (c.kind === 'restore' || c.kind === 'reappear') highestConsumed.set(c.id, 0)
  }
  if (highestConsumed.size > 0 && ws.shape !== 'standard') {
    const visit = (edge) => {
      if (edge.consumedGeneration > (highestConsumed.get(edge.id) ?? Infinity)) {
        highestConsumed.set(edge.id, edge.consumedGeneration)
      }
    }
    for (const entry of ws.entries) {
      if (entry.tombstone !== null) continue
      if (ws.shape === 'alternatives') for (const g of entry.deps) g.inputs.forEach(visit)
      else entry.deps.forEach(visit)
    }
  }
  for (const c of effectiveChanges) {
    const entry = ws.byId.get(c.id)
    if (c.kind === 'delete') {
      entry.tombstone = {
        id: c.id,
        deletedFromVersion: c.from,
        tombstoneAt: c.tombstoneAt,
        generation: entry.generation,
      }
      entry.version = null
      entry.restoration = null
      entry.deps = []
      ws.tombstones.set(c.id, entry.tombstone)
    } else if (c.kind === 'restore' || c.kind === 'reappear') {
      // A node that comes back is a new incarnation. Approvals recorded against
      // the old one do not carry over, even when the version string is the same.
      entry.generation = nextGeneration(entry.tombstone.generation, highestConsumed.get(c.id))
      entry.restoration = c.kind
      entry.tombstone = null
      entry.version = c.to
      entry.deps = []
      entry.depKey = ws.shape === 'alternatives' ? 'groups' : 'inputs'
      ws.tombstones.delete(c.id)
    } else if (c.kind === 'loseVisibility') {
      entry.version = null
    } else {
      // update and regainVisibility both set a known version
      entry.version = c.to
    }
    ws.versions.set(c.id, entry.version)
  }
  return effectiveChanges
}

const REVERIFY_KEYS = new Set(['id', 'inputs'])

export function reverifyInPlace(ws, request) {
  if (!isRecord(request) || ws.shape === 'standard') throw new Error('invalid options')
  for (const key of Object.keys(request)) {
    if (!REVERIFY_KEYS.has(key)) throw new Error('invalid options')
  }
  const { id, inputs: rawInputs } = request
  const entry = ws.byId.get(id)
  if (entry === undefined || entry.tombstone !== null) throw new Error('invalid options')
  const declared = inputIdsOf(ws, entry)
  const usable = (inputId) => {
    const target = ws.byId.get(inputId)
    return target !== undefined && target.tombstone === null && target.version !== null
  }
  let targets
  if (rawInputs === undefined) {
    targets = declared.filter(usable)
  } else {
    if (!Array.isArray(rawInputs)) throw new Error('invalid options')
    const declaredSet = new Set(declared)
    const seen = new Set()
    targets = []
    for (const inputId of rawInputs) {
      // A consumer can only be re-verified against an input that exists now.
      if (!declaredSet.has(inputId) || seen.has(inputId) || !usable(inputId)) {
        throw new Error('invalid options')
      }
      seen.add(inputId)
      targets.push(inputId)
    }
  }
  const targetSet = new Set(targets)
  const refresh = (edge) => {
    if (!targetSet.has(edge.id)) return
    const target = ws.byId.get(edge.id)
    edge.consumedVersion = target.version
    edge.consumedGeneration = target.generation
  }
  if (ws.shape === 'alternatives') {
    for (const g of entry.deps) g.inputs.forEach(refresh)
  } else {
    entry.deps.forEach(refresh)
  }
  return targets
}

export function declareInPlace(ws, nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('invalid node')
  const rawNodes = nodes.map(readRawNode)
  for (const raw of rawNodes) {
    if (raw.tombstone) continue
    const s = shapeOfRaw(raw)
    if (s !== null && s !== ws.shape) throw new Error('invalid node')
  }
  const added = rawNodes.map((raw) => addNode(ws, raw))
  for (const entry of added) {
    if (ws.complete && entry.tombstone === null && entry.version === null) {
      throw new Error('invalid node')
    }
    requireResolved(ws, entry)
  }
  return added.map((entry) => entry.id)
}

export function rewireInPlace(ws, id, rawInputs, rawGroups) {
  const entry = ws.byId.get(id)
  if (entry === undefined || entry.tombstone !== null) throw new Error('invalid node')
  if (ws.shape === 'alternatives' ? rawInputs !== undefined : rawGroups !== undefined) {
    throw new Error('invalid node')
  }
  const deps = parseDeps(ws.shape, rawInputs, rawGroups)
  const previous = entry.deps
  entry.deps = deps
  try {
    requireResolved(ws, entry)
  } catch (err) {
    entry.deps = previous
    throw err
  }
}

export function setCoverageInPlace(ws, complete) {
  if (typeof complete !== 'boolean') throw new Error('invalid graph')
  if (complete) {
    // A complete manifest knows every live node's version.
    for (const entry of ws.entries) {
      if (entry.tombstone === null && entry.version === null) throw new Error('invalid node')
    }
  }
  ws.complete = complete
}

// EG-08. Apply confirmed deletions to a snapshot. Each deleted node becomes a
// tombstone in place (declaration order is preserved) and drops its own
// dependencies. Consumers keep their declared edges, so analysis of the result
// still reports every former consumer through `deletedInputEdges`.
export function applyDeletion(graph, changes) {
  const ws = readSnapshot(graph, changes, 'invalid change')
  for (const c of changes) {
    if (!isRecord(c) || c.kind !== 'delete') throw new Error('invalid change')
  }
  applyChangesInPlace(ws, changes)
  return writeSnapshot(ws)
}

// EG-09. Apply any mix of changes and return the next snapshot. An update moves
// the version and leaves consumer edges alone, so they become stale. A deletion
// becomes a tombstone. A restoration or reappearance raises the generation.
export function applyChanges(graph, changes) {
  const ws = readSnapshot(graph, changes, 'invalid change')
  applyChangesInPlace(ws, changes)
  return writeSnapshot(ws)
}

// EG-09. Record that a consumer was re-verified against the current version and
// generation of its inputs. Nothing else reinstates an invalidated approval.
export function reverifyInputs(graph, request) {
  const ws = readSnapshot(graph, [], 'invalid options')
  reverifyInPlace(ws, request)
  return writeSnapshot(ws)
}

const MIGRATION_OPTION_KEYS = new Set(['deleted', 'sentinelVersions'])

// EG-08. Upgrade a pre-tombstone snapshot. `deleted` names nodes the caller
// confirms were removed: a node still present is replaced in place, a node that
// was omitted but is still referenced is appended. `sentinelVersions` lists fake
// version labels (for example '__DELETED__') that earlier callers stored on a
// deleted node. References that remain unresolved are returned, never guessed.
export function migrateToTombstoneSnapshot(graph, options = {}) {
  const ws = readSnapshot(graph, [], 'invalid options')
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

  const referenced = new Set()
  for (const entry of ws.entries) {
    for (const inputId of inputIdsOf(ws, entry)) referenced.add(inputId)
  }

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
    const entry = ws.byId.get(id)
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

  for (const entry of ws.entries) {
    if (entry.tombstone !== null) continue
    const decl = declared.get(entry.id)
    const isSentinel = entry.version !== null && sentinelSet.has(entry.version)
    if (decl === undefined && !isSentinel) continue
    // A sentinel label is not a real version, so it is never kept as one.
    let deletedFromVersion = isSentinel ? null : entry.version
    if (decl !== undefined && decl.explicitVersion) deletedFromVersion = decl.deletedFromVersion
    entry.tombstone = {
      id: entry.id,
      deletedFromVersion,
      tombstoneAt: decl === undefined ? null : decl.tombstoneAt,
      generation: entry.generation,
    }
    entry.version = null
    entry.restoration = null
    entry.deps = []
    created.push({
      id: entry.id,
      deletedFromVersion,
      tombstoneAt: entry.tombstone.tombstoneAt,
      origin: decl !== undefined ? 'declared' : 'sentinelVersion',
    })
  }

  for (const [id, decl] of declared) {
    if (ws.byId.has(id)) continue
    const entry = {
      id,
      tombstone: {
        id,
        deletedFromVersion: decl.deletedFromVersion,
        tombstoneAt: decl.tombstoneAt,
        generation: 0,
      },
      version: null,
      generation: 0,
      restoration: null,
      deps: [],
      depKey: null,
    }
    ws.byId.set(id, entry)
    ws.entries.push(entry)
    created.push({
      id,
      deletedFromVersion: decl.deletedFromVersion,
      tombstoneAt: decl.tombstoneAt,
      origin: 'danglingReference',
    })
  }

  // An incomplete manifest cannot confirm that anything was removed.
  if (created.length > 0 && !ws.complete) throw new Error('unconfirmed deletion')

  const unresolvedReferences = []
  for (const entry of ws.entries) {
    for (const inputId of inputIdsOf(ws, entry)) {
      if (!ws.byId.has(inputId)) unresolvedReferences.push({ from: inputId, to: entry.id })
    }
  }

  return { graph: writeSnapshot(ws), tombstones: created, unresolvedReferences }
}
