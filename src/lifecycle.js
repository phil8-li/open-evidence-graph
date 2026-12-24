// EG-08, EG-09, EG-13: Snapshot lifecycle helpers.
//
// A "working snapshot" is a private, normalized copy of a caller snapshot. Every
// helper reads the caller's objects once, works on the copy, and writes fresh
// plain objects, so inputs are never mutated or aliased.
// Trust boundary: never include caller identifiers or input values in Error messages.

import { canonicalJson } from './digest.js'
import {
  forEachFormerEdge,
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

// Internal diagnostic counter (not re-exported by index.js).
export const _lifecycleStats = { lapseEdgeVisits: 0 }

function forEachDepsEdge(shape, deps, fn) {
  if (shape === 'alternatives') {
    for (const g of deps) {
      for (const e of g.inputs) fn(e)
    }
  } else if (shape === 'versioned') {
    for (const e of deps) fn(e)
  }
}

function indexEdge(index, edge) {
  let set = index.get(edge.id)
  if (set === undefined) {
    set = new Set()
    index.set(edge.id, set)
  }
  set.add(edge)
}

function unindexEdge(index, edge) {
  const set = index.get(edge.id)
  if (set === undefined) return
  set.delete(edge)
  if (set.size === 0) index.delete(edge.id)
}

function indexEntryEdges(ws, entry) {
  const index = ws.edgesByInput
  if (index === null || ws.shape === 'standard') return
  if (entry.tombstone !== null) {
    forEachFormerEdge(entry.tombstone, (e) => indexEdge(index, e))
  } else {
    forEachDepsEdge(ws.shape, entry.deps, (e) => indexEdge(index, e))
  }
}

function ensureEdgeIndex(ws) {
  if (ws.edgesByInput !== null) return ws.edgesByInput
  const index = new Map()
  ws.edgesByInput = index
  for (const entry of ws.entries) indexEntryEdges(ws, entry)
  return index
}

function shapeOfRaw(raw) {
  if (Array.isArray(raw.groups)) return 'alternatives'
  if (Array.isArray(raw.inputs) && raw.inputs.length > 0) {
    return typeof raw.inputs[0] === 'string' ? 'standard' : 'versioned'
  }
  return null
}

// Read each caller node exactly once into a plain record. The arrays are copied
// too: `shapeOfRaw` looks at an element that `parseDeps` reads again.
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

// EG-14: a live entry's evidence, checked against its state and the manifest.
function readEvidence(ws, entry, value) {
  const { version, unresolved } = entry
  return parseEvidence(value, { isTombstone: false, version, unresolved, complete: ws.complete })
}

function addNode(ws, raw) {
  let entry
  if (raw.tombstone) {
    const tombstone = parseTombstone(ws.scope, ws.shape, {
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
    if (raw.restoration !== undefined) throw new Error('invalid node')
    entry = {
      id: raw.id,
      tombstone,
      version: null,
      generation: tombstone.generation,
      restoration: null,
      unresolved: false,
      evidence: null,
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
      unresolved: parseLineage(raw, raw.inputs, raw.groups),
      evidence: null,
      deps: parseDeps(ws.shape, raw.inputs, raw.groups),
      depKey: ws.shape === 'alternatives' ? 'groups' : 'inputs',
    }
    entry.evidence = readEvidence(ws, entry, raw.evidence)
  }
  if (ws.byId.has(entry.id)) throw new Error('invalid node')
  ws.byId.set(entry.id, entry)
  ws.entries.push(entry)
  ws.versions.set(entry.id, entry.version)
  if (entry.tombstone !== null) ws.tombstones.set(entry.id, entry.tombstone)
  if (ws.edgesByInput !== null) indexEntryEdges(ws, entry)
  return entry
}

function inputIdsOf(ws, entry) {
  return entry.tombstone !== null ? [] : depIds(ws.shape, entry.deps)
}

function depIds(shape, deps) {
  if (shape === 'standard') return deps
  if (shape === 'versioned') return deps.map((e) => e.id)
  const out = []
  const seen = new Set()
  for (const g of deps) {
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
  const { scope, nodes, complete, reportDangling, lifecycleOptIn, strictApprovals } = validateGraphShell(
    graph,
    changes,
    invalidChangesMessage,
  )
  const rawNodes = readArray(nodes).map(readRawNode)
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
    // So does what a tombstone remembers of its former dependencies.
    for (const raw of rawNodes) {
      if (!raw.tombstone) continue
      if (Array.isArray(raw.groups) || Array.isArray(raw.formerGroups)) shape = 'alternatives'
      else if (shape === null) shape = shapeOfRaw({ inputs: raw.formerInputs })
    }
  }
  if (options.shapeHint !== undefined) {
    if (shape !== null && shape !== options.shapeHint) throw new Error('invalid node')
    shape = options.shapeHint
  }
  // A snapshot with no edges at all is read as versioned, unless the request
  // that comes with it names the shape.
  if (shape === null) shape = options.defaultShape ?? 'versioned'
  const ws = {
    scope,
    complete,
    reportDangling,
    lifecycleOptIn,
    strictApprovals,
    shape,
    entries: [],
    byId: new Map(),
    versions: new Map(),
    tombstones: new Map(),
    edgesByInput: null,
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
  if (e.lapsed === true) out.lapsed = true
  return out
}

export function writeDeps(ws, deps) {
  if (ws.shape === 'standard') return deps.slice()
  if (ws.shape === 'versioned') return deps.map(writeEdge)
  return deps.map((g) => ({ mode: g.mode, inputs: g.inputs.map(writeEdge) }))
}

function writeNode(ws, entry) {
  if (entry.tombstone !== null) {
    const t = entry.tombstone
    const node = { scope: ws.scope, id: entry.id, state: 'deleted', deletedFromVersion: t.deletedFromVersion }
    if (t.tombstoneAt !== null) node.tombstoneAt = t.tombstoneAt
    if (t.generation > 0) node.generation = t.generation
    if (t.evidence !== null) node.evidence = t.evidence
    node[entry.depKey ?? (ws.shape === 'alternatives' ? 'groups' : 'inputs')] = []
    if (t.former !== null) {
      node[ws.shape === 'alternatives' ? 'formerGroups' : 'formerInputs'] = writeDeps(ws, t.former.deps)
    }
    return node
  }
  const node = { scope: ws.scope, id: entry.id, version: entry.version }
  if (entry.generation > 0) node.generation = entry.generation
  if (entry.restoration !== null) node.restoration = entry.restoration
  if (entry.unresolved) node.lineage = 'unresolved'
  if (entry.evidence !== null) node.evidence = entry.evidence
  node[ws.shape === 'alternatives' ? 'groups' : 'inputs'] = writeDeps(ws, entry.deps)
  return node
}

// Fixed key order, so equal working snapshots serialize to identical JSON.
export function writeSnapshot(ws) {
  const graph = { scope: ws.scope, complete: ws.complete }
  if (ws.reportDangling) graph.danglingReferences = 'report'
  if (ws.lifecycleOptIn) graph.lifecycle = true
  if (ws.strictApprovals) graph.strictApprovals = true
  graph.nodes = ws.entries.map((entry) => writeNode(ws, entry))
  return graph
}

// EG-14b. The dependencies a returning node gets back, or `null` when they are
// not known. Only a `restore` of exactly the version whose dependencies were
// recorded has any: another version may have been built from something else, and
// a `reappear` claims no continuity with what was deleted. Never inferred from
// the id.
function reinstatedDeps(c, tombstone) {
  if (c.kind !== 'restore' || tombstone.former === null) return null
  return c.to === tombstone.deletedFromVersion ? tombstone.former.deps : null
}

// How a deletion and a return treat dependencies (EG-13, EG-14b).
//   `current`: a tombstone records them, a restoration reinstates them.
//   `recorded-v1`: exactly what 0.2 did. Both drop them, and the returning node
//     is left looking like a source. Used only to read back an answer 0.2 gave.
//   `distrust-v1`: the same history as 0.3 reads it now. Nothing was recorded,
//     so a returning node has unresolved lineage.
export const LINEAGE_RULES = Object.freeze({
  current: 'current',
  recordedV1: 'recorded-v1',
  distrustV1: 'distrust-v1',
})

// 0.2 left a returned node without dependencies and without a word about it. In
// data that 0.2 wrote, that is the only trace of the lost dependencies.
export function markReturnedWithoutDeps(ws, entries = ws.entries) {
  for (const entry of entries) {
    if (entry.tombstone === null && entry.restoration !== null && entry.deps.length === 0) {
      entry.unresolved = true
      // `'observed'` promised the full dependency list, which is now not known.
      if (entry.evidence === 'observed') entry.evidence = null
    }
  }
}

// Validate every change against the current state, then apply them all.
// Nothing is mutated when any change is invalid.
export function applyChangesInPlace(ws, changes, rules = LINEAGE_RULES.current) {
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
    if (ws.edgesByInput !== null) {
      for (const id of highestConsumed.keys()) {
        const edges = ws.edgesByInput.get(id)
        if (edges === undefined) continue
        let maxGen = 0
        for (const edge of edges) {
          if (edge.consumedGeneration > maxGen) maxGen = edge.consumedGeneration
        }
        highestConsumed.set(id, maxGen)
      }
    } else {
      const visit = (edge) => {
        if (edge.consumedGeneration > (highestConsumed.get(edge.id) ?? Infinity)) {
          highestConsumed.set(edge.id, edge.consumedGeneration)
        }
      }
      for (const entry of ws.entries) {
        // An approval that a tombstone remembers may be reinstated, now or later,
        // so the new generation has to be above that claim too.
        if (entry.tombstone !== null) forEachFormerEdge(entry.tombstone, visit)
        else if (ws.shape === 'alternatives') for (const g of entry.deps) g.inputs.forEach(visit)
        else entry.deps.forEach(visit)
      }
    }
  }
  if (!ws.reportDangling) {
    for (const c of effectiveChanges) {
      if (c.kind !== 'restore') continue
      const deps = reinstatedDeps(c, ws.byId.get(c.id).tombstone)
      if (deps === null) continue
      for (const inputId of depIds(ws.shape, deps)) {
        if (!ws.byId.has(inputId)) throw new Error('unresolved edge')
      }
    }
  }
  for (const c of effectiveChanges) {
    const entry = ws.byId.get(c.id)
    if (c.kind === 'delete') {
      const former =
        rules !== LINEAGE_RULES.current || entry.unresolved || c.from === null
          ? null
          : { shape: ws.shape, deps: entry.deps }
      if (former === null && ws.edgesByInput !== null) {
        forEachDepsEdge(ws.shape, entry.deps, (e) => unindexEdge(ws.edgesByInput, e))
      }
      entry.tombstone = {
        id: c.id,
        deletedFromVersion: c.from,
        tombstoneAt: c.tombstoneAt,
        generation: entry.generation,
        // The edges as they were approved. A node whose own lineage is not known
        // leaves no record, because an empty one would call it a source. Nor does
        // one whose version is not known: nobody saw what that version was built
        // from, and no restoration could name it.
        former,
        evidence: c.evidence ?? null,
      }
      entry.evidence = null
      entry.version = null
      entry.restoration = null
      entry.unresolved = false
      entry.deps = []
      ws.tombstones.set(c.id, entry.tombstone)
    } else if (c.kind === 'restore' || c.kind === 'reappear') {
      // A node that comes back is a new incarnation. Approvals recorded against
      // the old one do not carry over, even when the version string is the same.
      // Its own dependencies come back exactly as they were approved, never
      // refreshed: what happened to an input in the meantime shows on the edge.
      const deps = rules === LINEAGE_RULES.current ? reinstatedDeps(c, entry.tombstone) : null
      if (deps === null && entry.tombstone.former !== null && ws.edgesByInput !== null) {
        forEachFormerEdge(entry.tombstone, (e) => unindexEdge(ws.edgesByInput, e))
      }
      entry.generation = nextGeneration(entry.tombstone.generation, highestConsumed.get(c.id))
      entry.restoration = c.kind
      entry.tombstone = null
      entry.version = c.to
      entry.unresolved = deps === null && rules !== LINEAGE_RULES.recordedV1
      entry.deps = deps ?? []
      entry.evidence = null
      entry.depKey = ws.shape === 'alternatives' ? 'groups' : 'inputs'
      ws.tombstones.delete(c.id)
    } else if (c.kind === 'loseVisibility') {
      entry.version = null
      // A node that was stated to be observed is now stated not to be.
      if (entry.evidence !== null) entry.evidence = 'unobserved'
    } else {
      // update and regainVisibility both set a known version. Neither says that
      // the dependency list of that version was seen, so earlier evidence ends.
      entry.version = c.to
      entry.evidence = null
    }
    ws.versions.set(c.id, entry.version)
  }
  // Under `strictApprovals`, a known version change lapses every earlier
  // approval targeting the moved node (including edges remembered on
  // tombstones), so a later reversion to the same version label never
  // silently reinstates an approval. On `loseVisibility`, any edge already
  // stale against the version being lost lapses before that version is
  // forgotten. A clean `loseVisibility` + `regainVisibility` at the approved
  // version keeps its approval; regaining at a different version lapses it.
  if (ws.strictApprovals && ws.shape !== 'standard') {
    const updatedIds = new Set()
    const regainedVersions = new Map()
    const lostVersions = new Map()
    for (const c of effectiveChanges) {
      if (c.kind === undefined || c.kind === 'update') updatedIds.add(c.id)
      else if (c.kind === 'regainVisibility') regainedVersions.set(c.id, c.to)
      else if (c.kind === 'loseVisibility') lostVersions.set(c.id, c.from)
    }
    if (updatedIds.size > 0 || regainedVersions.size > 0 || lostVersions.size > 0) {
      const index = ensureEdgeIndex(ws)
      for (const id of updatedIds) {
        const edges = index.get(id)
        if (edges === undefined) continue
        for (const edge of edges) {
          _lifecycleStats.lapseEdgeVisits++
          if (edge.consumedVersion !== null) edge.lapsed = true
        }
      }
      for (const [id, toVersion] of regainedVersions) {
        const edges = index.get(id)
        if (edges === undefined) continue
        for (const edge of edges) {
          _lifecycleStats.lapseEdgeVisits++
          if (edge.consumedVersion !== null && edge.consumedVersion !== toVersion) {
            edge.lapsed = true
          }
        }
      }
      for (const [id, fromVersion] of lostVersions) {
        const edges = index.get(id)
        if (edges === undefined) continue
        for (const edge of edges) {
          _lifecycleStats.lapseEdgeVisits++
          if (edge.consumedVersion !== null && edge.consumedVersion !== fromVersion) {
            edge.lapsed = true
          }
        }
      }
    }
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
  const approved = []
  const recorded = new Set()
  const refresh = (edge) => {
    if (!targetSet.has(edge.id)) return
    const target = ws.byId.get(edge.id)
    edge.consumedVersion = target.version
    edge.consumedGeneration = target.generation
    edge.lapsed = false
    if (!recorded.has(edge.id)) {
      recorded.add(edge.id)
      approved.push({
        id: edge.id,
        consumedVersion: target.version,
        consumedGeneration: target.generation,
      })
    }
  }
  if (ws.shape === 'alternatives') {
    for (const g of entry.deps) g.inputs.forEach(refresh)
  } else {
    entry.deps.forEach(refresh)
  }
  return approved
}

// Replay a recorded `reverify` event with the exact versions and generations
// that were approved when the event was appended. An earlier correction can
// never turn this into an approval of a version or input nobody reviewed.
// When `approved` is `null` (derivation of a legacy `reverify` was not
// possible), mark every targeted edge as `lapsed: true` so the older approval
// can never silently match.
export function applyRecordedReverifyInPlace(ws, id, approved, targetInputs) {
  if (ws.shape === 'standard') throw new Error('invalid options')
  const entry = ws.byId.get(id)
  if (entry === undefined || entry.tombstone !== null) throw new Error('invalid options')
  if (approved === null) {
    const filter = targetInputs === undefined ? null : new Set(targetInputs)
    const lapse = (edge) => {
      if (filter !== null && !filter.has(edge.id)) return
      if (edge.consumedVersion !== null) edge.lapsed = true
    }
    if (ws.shape === 'alternatives') {
      for (const g of entry.deps) g.inputs.forEach(lapse)
    } else {
      entry.deps.forEach(lapse)
    }
    return
  }
  const byInput = new Map()
  for (const item of approved) byInput.set(item.id, item)
  const apply = (edge) => {
    const rec = byInput.get(edge.id)
    if (rec === undefined) return
    edge.consumedVersion = rec.consumedVersion
    edge.consumedGeneration = rec.consumedGeneration
    edge.lapsed = false
  }
  if (ws.shape === 'alternatives') {
    for (const g of entry.deps) g.inputs.forEach(apply)
  } else {
    entry.deps.forEach(apply)
  }
}

export function declareInPlace(ws, nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) throw new Error('invalid node')
  const rawNodes = readArray(nodes).map(readRawNode)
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

// Replace a live node's dependencies. An empty list is an explicit statement
// that the node is a source. Either way its lineage is known again (EG-14b).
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
  if (ws.edgesByInput !== null) {
    forEachDepsEdge(ws.shape, previous, (e) => unindexEdge(ws.edgesByInput, e))
    forEachDepsEdge(ws.shape, entry.deps, (e) => indexEdge(ws.edgesByInput, e))
  }
  entry.unresolved = false
  // What was observed was the list that has just been replaced.
  if (entry.evidence === 'observed') entry.evidence = null
}

const EVIDENCE_ITEM_KEYS = new Set(['id', 'evidence'])

// `evidence` (EG-14) sets or, with `null`, withdraws what single nodes state.
// When `options.observed` is supplied (replaying a stored ledger event), each
// `'observed'` statement applies only if the node still has the exact version,
// generation and dependency list that were observed when the event was appended;
// otherwise it is dropped so an earlier correction never certifies unseen state.
export function setCoverageInPlace(ws, complete, evidence, options = {}) {
  if (typeof complete !== 'boolean') throw new Error('invalid graph')
  if (evidence !== undefined && !Array.isArray(evidence)) throw new Error('invalid node')
  if (complete) {
    // A complete manifest knows every live node's version.
    for (const entry of ws.entries) {
      if (entry.tombstone === null && entry.version === null) throw new Error('invalid node')
    }
  } else if (ws.complete && options.preserveConfirmedAbsences === true) {
    // When transitioning from a complete manifest to an incomplete one,
    // opt-in `preserveConfirmedAbsences` records `confirmedAbsent` on every
    // tombstone that the complete manifest had already confirmed.
    for (const entry of ws.entries) {
      if (entry.tombstone !== null && entry.tombstone.evidence === null) {
        entry.tombstone.evidence = 'confirmedAbsent'
      }
    }
  }
  ws.complete = complete
  const observedMap = options.observed === undefined ? null : new Map(options.observed.map((o) => [o.id, o]))
  const dropUnrecordedObserved = options.dropUnrecordedObserved === true
  const depKey = ws.shape === 'alternatives' ? 'groups' : 'inputs'
  const recordedObserved = []
  const seen = new Set()
  for (const item of evidence ?? []) {
    if (!isRecord(item)) throw new Error('invalid node')
    for (const key of Object.keys(item)) {
      if (!EVIDENCE_ITEM_KEYS.has(key)) throw new Error('invalid node')
    }
    const { id, evidence: value } = item
    const entry = ws.byId.get(id)
    if (entry === undefined || seen.has(id) || value === undefined) throw new Error('invalid node')
    seen.add(id)
    if (entry.tombstone !== null) {
      entry.tombstone.evidence = value === null ? null : parseEvidence(value, { isTombstone: true })
    } else if (value === 'observed' && (observedMap !== null || dropUnrecordedObserved)) {
      if (dropUnrecordedObserved) {
        entry.evidence = null
      } else {
        const rec = observedMap.get(entry.id)
        const matches =
          rec !== undefined &&
          !entry.unresolved &&
          entry.version === rec.version &&
          entry.generation === rec.generation &&
          canonicalJson(writeDeps(ws, entry.deps)) === canonicalJson(rec[depKey])
        entry.evidence = matches ? 'observed' : null
      }
    } else {
      entry.evidence = value === null ? null : readEvidence(ws, entry, value)
      if (entry.evidence === 'observed') {
        recordedObserved.push({
          id: entry.id,
          version: entry.version,
          generation: entry.generation,
          [depKey]: writeDeps(ws, entry.deps),
        })
      }
    }
  }
  return recordedObserved
}

// EG-08. Apply confirmed deletions to a snapshot. Each deleted node becomes a
// tombstone in place (declaration order is preserved). Its own dependencies stop
// being live edges and are recorded on it (EG-14b). Consumers keep their declared edges, so analysis of the result
// still reports every former consumer through `deletedInputEdges`.
export function applyDeletion(graph, changes) {
  const ws = readSnapshot(graph, changes, 'invalid change')
  // Read each change once: the kind that is checked here is the kind that is applied.
  const deletions = readArray(changes).map((c) => {
    if (!isRecord(c)) throw new Error('invalid change')
    const { scope, id, kind, from, to, tombstoneAt, evidence } = c
    if (kind !== 'delete') throw new Error('invalid change')
    return { scope, id, kind, from, to, tombstoneAt, evidence }
  })
  applyChangesInPlace(ws, deletions)
  return writeSnapshot(ws)
}

// EG-09. Apply any mix of changes and return the next snapshot. An update moves
// the version and leaves consumer edges alone, so they become stale. A deletion
// becomes a tombstone that records the node's dependencies. A restoration or
// reappearance raises the generation. A restoration of the deleted version puts
// the recorded dependencies back; every other return has unresolved lineage.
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

const REWIRE_KEYS = new Set(['id', 'inputs', 'groups'])

// EG-14b. State what a live node depends on, replacing what it declared before.
// This is the only way to resolve an unresolved lineage: name the dependencies,
// or pass an empty list to say that the node is a source.
export function rewireInputs(graph, request) {
  if (!isRecord(request)) throw new Error('invalid options')
  for (const key of Object.keys(request)) {
    if (!REWIRE_KEYS.has(key)) throw new Error('invalid options')
  }
  const { id, inputs: rawInputs, groups: rawGroups } = request
  const inputs = readArray(rawInputs)
  const groups = readArray(rawGroups)
  const ws = readSnapshot(graph, [], 'invalid options', { defaultShape: shapeOfRaw({ inputs, groups }) })
  rewireInPlace(ws, id, inputs, groups)
  return writeSnapshot(ws)
}

const MIGRATION_OPTION_KEYS = new Set(['deleted', 'sentinelVersions', 'unresolvedRestorations'])

// EG-08. Upgrade a pre-tombstone snapshot. `deleted` names nodes the caller
// confirms were removed: a node still present is replaced in place, a node that
// was omitted but is still referenced is appended. `sentinelVersions` lists fake
// version labels (for example '__DELETED__') that earlier callers stored on a
// deleted node. References that remain unresolved are returned, never guessed.
// EG-14b: `unresolvedRestorations: true` marks every returned node that declares
// no dependencies as `lineage: 'unresolved'`. 0.2 dropped the dependencies of a
// deleted node, so in a snapshot that 0.2 wrote such a node only looks like a source.
export function migrateToTombstoneSnapshot(graph, options = {}) {
  const ws = readSnapshot(graph, [], 'invalid options')
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!MIGRATION_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }
  const { deleted: rawDeleted, sentinelVersions: rawSentinels, unresolvedRestorations } = options
  if (unresolvedRestorations !== undefined && typeof unresolvedRestorations !== 'boolean') {
    throw new Error('invalid options')
  }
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
      // The edges here belong to whatever the caller stored under the fake
      // version or left behind. Nobody recorded them as the deleted version's.
      former: null,
      evidence: null,
    }
    entry.evidence = null
    entry.version = null
    entry.restoration = null
    entry.unresolved = false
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
        former: null,
        evidence: null,
      },
      version: null,
      generation: 0,
      restoration: null,
      unresolved: false,
      evidence: null,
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

  if (unresolvedRestorations === true) markReturnedWithoutDeps(ws)

  const unresolvedReferences = []
  for (const entry of ws.entries) {
    for (const inputId of inputIdsOf(ws, entry)) {
      if (!ws.byId.has(inputId)) unresolvedReferences.push({ from: inputId, to: entry.id })
    }
  }

  return { graph: writeSnapshot(ws), tombstones: created, unresolvedReferences }
}
