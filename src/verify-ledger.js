// EG-19: Independent replay of a history ledger, used only by `verifyHistoryLedger`.
//
// This is a second implementation of what a stored ledger means. It shares no
// state transition with `history.js` or `lifecycle.js`, so a defect in the code
// that writes and reads ledgers cannot hide itself from verification. Do not
// import either module here, and do not move a rule from here into them.
//
// It is also built differently. A node is an immutable record: an event replaces
// records and never edits one. Each step of the as-recorded timeline keeps what
// it replaced, so a correction rewinds to the event it corrects and replays only
// from there. One verification therefore costs one pass over the events, plus
// the distance from each correction back to its target.
//
// What a compact `reverify` or `coverage` event approved or observed is noted
// the first time the event runs. That is always in the timeline it was recorded
// in, so every later-known timeline can look it up.
// Trust boundary: never include caller identifiers or input values in Error messages.

import { canonicalJson } from './digest.js'

const MIGRATED_FROM = 'open-evidence-graph/history@1'

// How the events before a migration are read.
const CURRENT = 0
const AS_V1_RECORDED = 1
const AS_V1_DISTRUSTED = 2

const CHANGE_KINDS = new Set(['update', 'delete', 'restore', 'reappear', 'regainVisibility', 'loseVisibility'])
const EVIDENCE_KEYS = new Set(['id', 'evidence'])
const NO_DEPS = Object.freeze([])

function fail() {
  throw new Error('invalid ledger')
}

function need(condition) {
  if (!condition) fail()
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isCode = (v) => typeof v === 'string' && v.trim().length > 0
const isAbsent = (v) => v === undefined || v === null
const isCodeOrAbsent = (v) => isAbsent(v) || isCode(v)
const isUnusedList = (v) => v === undefined || (Array.isArray(v) && v.length === 0)

function readGeneration(value) {
  if (value === undefined) return 0
  need(Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER)
  return value
}

// --- Dependencies -----------------------------------------------------------
//
// Every shape is held as a list of groups of immutable edges, so one walk serves
// all of them. `standard` and `versioned` nodes have a single group with no mode.

function readEdge(raw) {
  need(isObject(raw))
  const { id, consumedVersion, consumedGeneration, lapsed } = raw
  need(isCode(id) && isCodeOrAbsent(consumedVersion))
  need(lapsed === undefined || typeof lapsed === 'boolean')
  return {
    id,
    version: consumedVersion ?? null,
    generation: readGeneration(consumedGeneration),
    lapsed: lapsed === true,
  }
}

const sameApproval = (a, b) =>
  a.version === b.version && a.generation === b.generation && a.lapsed === b.lapsed

function readMembers(raw, readOne) {
  const seen = new Set()
  const edges = []
  for (let i = 0; i < raw.length; i++) {
    const edge = readOne(raw[i])
    need(!seen.has(edge.id))
    seen.add(edge.id)
    edges.push(edge)
  }
  return edges
}

function readBareId(raw) {
  need(isCode(raw))
  return { id: raw, version: null, generation: 0, lapsed: false }
}

function readDeps(shape, inputs, groups) {
  if (shape !== 'alternatives') {
    need(Array.isArray(inputs))
    if (inputs.length === 0) return NO_DEPS
    return [{ mode: null, edges: readMembers(inputs, shape === 'standard' ? readBareId : readEdge) }]
  }
  need(Array.isArray(groups))
  const approvals = new Map()
  const out = []
  for (let i = 0; i < groups.length; i++) {
    const raw = groups[i]
    need(isObject(raw))
    const { mode, inputs: members } = raw
    need((mode === 'all-of' || mode === 'any-of') && Array.isArray(members) && members.length > 0)
    const edges = readMembers(members, readEdge)
    for (const edge of edges) {
      // One node cannot have approved the same input in two ways.
      const other = approvals.get(edge.id)
      if (other === undefined) approvals.set(edge.id, edge)
      else need(sameApproval(other, edge))
    }
    out.push({ mode, edges })
  }
  return out
}

function readFormerDeps(shape, formerInputs, formerGroups) {
  if (formerInputs === undefined && formerGroups === undefined) return null
  // The record has to be under the key that the snapshot's shape uses.
  need((shape === 'alternatives' ? formerInputs : formerGroups) === undefined)
  return readDeps(shape, formerInputs, formerGroups)
}

function edgeToPlain(edge) {
  const out = { id: edge.id, consumedVersion: edge.version }
  if (edge.generation > 0) out.consumedGeneration = edge.generation
  if (edge.lapsed) out.lapsed = true
  return out
}

function depsToPlain(shape, deps) {
  if (shape === 'alternatives') {
    return deps.map((g) => ({ mode: g.mode, inputs: g.edges.map(edgeToPlain) }))
  }
  const edges = deps.length === 0 ? NO_DEPS : deps[0].edges
  return shape === 'standard' ? edges.map((e) => e.id) : edges.map(edgeToPlain)
}

// Same groups with every edge passed through `fn`, or `deps` itself when `fn`
// changed none.
function mapEdges(deps, fn) {
  let changed = false
  const out = deps.map((g) => {
    const edges = g.edges.map((e) => {
      const next = fn(e)
      if (next !== e) changed = true
      return next
    })
    return { mode: g.mode, edges }
  })
  return changed ? out : deps
}

// --- Nodes ------------------------------------------------------------------

// `value` is what the node states about itself. It must not contradict it.
function readEvidence(value, node, complete) {
  if (value === undefined) return null
  if (!node.live) need(value === 'confirmedAbsent')
  else if (value === 'observed') need(node.version !== null && !node.unresolved)
  else need(value === 'unobserved' && node.version === null && !complete)
  return value
}

function shapeStatedBy(inputs, groups) {
  if (Array.isArray(groups)) return 'alternatives'
  if (!Array.isArray(inputs) || inputs.length === 0) return null
  return typeof inputs[0] === 'string' ? 'standard' : 'versioned'
}

function isDeletedRecord(raw) {
  need(isObject(raw))
  const { state } = raw
  need(state === undefined || state === 'live' || state === 'deleted')
  return state === 'deleted'
}

function readNode(raw, scope, shape, complete) {
  const deleted = isDeletedRecord(raw)
  const { id, version, inputs, groups, restoration, lineage, formerInputs, formerGroups, evidence } = raw
  need(raw.scope === scope && isCode(id))
  const generation = readGeneration(raw.generation)
  if (deleted) {
    const { deletedFromVersion, tombstoneAt } = raw
    need(isAbsent(version) && isCodeOrAbsent(deletedFromVersion) && isCodeOrAbsent(tombstoneAt))
    need(isUnusedList(inputs) && isUnusedList(groups) && lineage === undefined && restoration === undefined)
    const node = {
      id,
      live: false,
      generation,
      deletedFrom: deletedFromVersion ?? null,
      deletedAt: tombstoneAt ?? null,
      former: readFormerDeps(shape, formerInputs, formerGroups),
      depsKey: Array.isArray(groups) ? 'groups' : Array.isArray(inputs) ? 'inputs' : null,
      evidence: null,
    }
    node.evidence = readEvidence(evidence, node, complete)
    return node
  }
  need(shape === 'standard' ? isCode(version) : isCodeOrAbsent(version))
  need(restoration === undefined || ((restoration === 'restore' || restoration === 'reappear') && generation > 0))
  need(formerInputs === undefined && formerGroups === undefined)
  need(lineage === undefined || (lineage === 'unresolved' && isUnusedList(inputs) && isUnusedList(groups)))
  const node = {
    id,
    live: true,
    generation,
    version: version ?? null,
    restoration: restoration ?? null,
    unresolved: lineage === 'unresolved',
    deps: readDeps(shape, inputs, groups),
    evidence: null,
  }
  node.evidence = readEvidence(evidence, node, complete)
  return node
}

// Written forms never change, because records never do.
const written = new WeakMap()

function nodeJson(node, scope, shape) {
  const known = written.get(node)
  if (known !== undefined) return known
  const isAlternatives = shape === 'alternatives'
  const out = { scope, id: node.id }
  if (node.live) {
    out.version = node.version
    if (node.generation > 0) out.generation = node.generation
    if (node.restoration !== null) out.restoration = node.restoration
    if (node.unresolved) out.lineage = 'unresolved'
    if (node.evidence !== null) out.evidence = node.evidence
    out[isAlternatives ? 'groups' : 'inputs'] = depsToPlain(shape, node.deps)
  } else {
    out.state = 'deleted'
    out.deletedFromVersion = node.deletedFrom
    if (node.deletedAt !== null) out.tombstoneAt = node.deletedAt
    if (node.generation > 0) out.generation = node.generation
    if (node.evidence !== null) out.evidence = node.evidence
    out[node.depsKey ?? (isAlternatives ? 'groups' : 'inputs')] = []
    if (node.former !== null) {
      out[isAlternatives ? 'formerGroups' : 'formerInputs'] = depsToPlain(shape, node.former)
    }
  }
  const text = JSON.stringify(out)
  written.set(node, text)
  return text
}

// --- State ------------------------------------------------------------------

// Before 0.3 a node came back without its dependencies and without a word about it.
function distrustReturned(node) {
  if (!node.live || node.restoration === null || node.deps.length > 0) return node
  return { ...node, unresolved: true, evidence: node.evidence === 'observed' ? null : node.evidence }
}

class State {
  constructor(shape, baseline) {
    need(isObject(baseline))
    const { scope, nodes, complete, danglingReferences, lifecycle, strictApprovals } = baseline
    need(isCode(scope) && typeof complete === 'boolean' && Array.isArray(nodes))
    need(danglingReferences === undefined || danglingReferences === 'reject' || danglingReferences === 'report')
    need(lifecycle === undefined || typeof lifecycle === 'boolean')
    need(strictApprovals === undefined || typeof strictApprovals === 'boolean')
    this.scope = scope
    this.shape = shape
    this.complete = complete
    this.allowsDangling = danglingReferences === 'report'
    this.strict = strictApprovals === true && shape !== 'standard'
    this.flags =
      (this.allowsDangling ? ',"danglingReferences":"report"' : '') +
      (lifecycle === true ? ',"lifecycle":true' : '') +
      (strictApprovals === true ? ',"strictApprovals":true' : '')
    this.nodes = []
    this.position = new Map()
    // input id -> positions of nodes that ever named it. Only ever grows, so it
    // needs no undo; whoever uses it looks at the node's current edges.
    this.mentions = new Map()
    this.undo = null
    this.checkStatedShape(nodes)
    this.add(nodes)
  }

  checkStatedShape(raws) {
    let stated = null
    for (const raw of raws) {
      if (isDeletedRecord(raw)) continue
      const s = shapeStatedBy(raw.inputs, raw.groups)
      need(s === null || s === this.shape)
      stated ??= s
    }
    if (stated !== null) return
    // With no live dependency, what the tombstones carry says it.
    for (const raw of raws) {
      if (!isDeletedRecord(raw)) continue
      if (Array.isArray(raw.groups) || Array.isArray(raw.formerGroups)) stated = 'alternatives'
      else stated ??= shapeStatedBy(raw.formerInputs, undefined)
    }
    need(stated === null || stated === this.shape)
  }

  find(id) {
    const at = this.position.get(id)
    return at === undefined ? undefined : this.nodes[at]
  }

  findLive(id) {
    const node = this.find(id)
    need(node !== undefined && node.live)
    return node
  }

  put(node) {
    const at = this.position.get(node.id)
    const before = this.nodes[at]
    if (before === node) return
    if (this.undo !== null) this.undo.push(at, before)
    this.nodes[at] = node
    this.note(at, node)
  }

  note(at, node) {
    const deps = node.live ? node.deps : node.former
    if (deps === null) return
    for (const g of deps) {
      for (const edge of g.edges) {
        const known = this.mentions.get(edge.id)
        if (known === undefined) this.mentions.set(edge.id, new Set([at]))
        else known.add(at)
      }
    }
  }

  // Declare nodes. All of them exist before any reference is checked.
  add(raws, distrust = false) {
    const first = this.nodes.length
    for (let i = 0; i < raws.length; i++) {
      const node = readNode(raws[i], this.scope, this.shape, this.complete)
      need(!this.position.has(node.id))
      this.position.set(node.id, this.nodes.length)
      this.note(this.nodes.length, node)
      this.nodes.push(node)
    }
    for (let at = first; at < this.nodes.length; at++) {
      const node = this.nodes[at]
      if (!node.live) continue
      need(!this.complete || node.version !== null)
      this.checkReferences(node.deps)
      if (distrust) this.nodes[at] = distrustReturned(node)
    }
  }

  checkReferences(deps) {
    if (this.allowsDangling) return
    for (const g of deps) for (const edge of g.edges) need(this.position.has(edge.id))
  }

  setComplete(complete) {
    if (this.undo !== null) this.undo.push(-1, this.complete)
    this.complete = complete
  }

  // Run `step` and return what is needed to take it back.
  record(step) {
    const size = this.nodes.length
    const undo = []
    this.undo = undo
    try {
      step()
    } finally {
      this.undo = null
    }
    return { size, undo }
  }

  takeBack({ size, undo }) {
    for (let i = undo.length - 2; i >= 0; i -= 2) {
      if (undo[i] === -1) this.complete = undo[i + 1]
      else this.nodes[undo[i]] = undo[i + 1]
    }
    while (this.nodes.length > size) this.position.delete(this.nodes.pop().id)
  }

  json() {
    const { nodes, scope, shape } = this
    const parts = new Array(nodes.length)
    for (let i = 0; i < nodes.length; i++) parts[i] = nodeJson(nodes[i], scope, shape)
    return `{"scope":${JSON.stringify(scope)},"complete":${this.complete}${this.flags},"nodes":[${parts.join(',')}]}`
  }

  // --- Events -------------------------------------------------------------

  // Every change is checked against the state before the event.
  checkChange(raw, seen) {
    need(isObject(raw))
    const { scope, id, kind, from, to, tombstoneAt, evidence } = raw
    need(kind === undefined || CHANGE_KINDS.has(kind))
    need(evidence === undefined || (kind === 'delete' && evidence === 'confirmedAbsent'))
    const node = this.find(id)
    need(scope === this.scope && node !== undefined && !seen.has(id))
    seen.add(id)
    if (kind === 'restore' || kind === 'reappear') {
      need(!node.live && from === undefined && isCode(to))
      return { kind, id, to, node }
    }
    need(node.live)
    const seesVersions = this.shape !== 'standard'
    if (kind === 'regainVisibility') {
      need(seesVersions && node.version === null && from === undefined && isCode(to))
      return { kind, id, to, node }
    }
    if (kind === 'delete') {
      need(to === undefined && isCodeOrAbsent(tombstoneAt))
      need(this.complete || evidence !== undefined)
      // Only a removal with its own evidence may name a version nobody knew.
      need(node.version === null ? from === null && evidence !== undefined : from === node.version)
      return { kind, id, from, deletedAt: tombstoneAt ?? null, evidence: evidence ?? null, node }
    }
    need(node.version !== null && from === node.version)
    if (kind === 'loseVisibility') {
      need(to === undefined && seesVersions && !this.complete)
      return { kind, id, from, node }
    }
    need(isCode(to))
    return to === from ? null : { kind: 'update', id, to, node }
  }

  // The highest incarnation of `id` that any live or remembered approval names.
  highestApproval(id) {
    let highest = 0
    for (const at of this.mentions.get(id) ?? NO_DEPS) {
      const node = this.nodes[at]
      if (node === undefined) continue
      for (const g of (node.live ? node.deps : node.former) ?? NO_DEPS) {
        for (const e of g.edges) if (e.id === id && e.generation > highest) highest = e.generation
      }
    }
    return highest
  }

  change(raws, rules) {
    need(Array.isArray(raws))
    const seen = new Set()
    const changes = []
    for (let i = 0; i < raws.length; i++) {
      const c = this.checkChange(raws[i], seen)
      if (c !== null) changes.push(c)
    }
    for (const c of changes) {
      if (c.kind !== 'restore' && c.kind !== 'reappear') continue
      const { node } = c
      c.generation = Math.max(node.generation, this.highestApproval(c.id)) + 1
      need(c.generation < Number.MAX_SAFE_INTEGER)
      // Only the version that was deleted has known dependencies.
      const known = c.kind === 'restore' && node.former !== null && c.to === node.deletedFrom
      if (known) this.checkReferences(node.former)
      c.deps = known && rules === CURRENT ? node.former : null
    }
    for (const c of changes) this.put(this.afterChange(c, rules))
    if (!this.strict) return
    for (const c of changes) {
      if (c.kind === 'update') this.lapse(c.id, null)
      else if (c.kind === 'regainVisibility') this.lapse(c.id, c.to)
      else if (c.kind === 'loseVisibility') this.lapse(c.id, c.from)
    }
  }

  afterChange(c, rules) {
    const { node } = c
    switch (c.kind) {
      case 'delete':
        return {
          id: c.id,
          live: false,
          generation: node.generation,
          deletedFrom: c.from,
          deletedAt: c.deletedAt,
          // Nothing is remembered of dependencies that nobody knew.
          former: rules !== CURRENT || node.unresolved || c.from === null ? null : node.deps,
          depsKey: this.shape === 'alternatives' ? 'groups' : 'inputs',
          evidence: c.evidence,
        }
      case 'restore':
      case 'reappear':
        return {
          id: c.id,
          live: true,
          generation: c.generation,
          version: c.to,
          restoration: c.kind,
          unresolved: c.deps === null && rules !== AS_V1_RECORDED,
          deps: c.deps ?? NO_DEPS,
          evidence: null,
        }
      case 'loseVisibility':
        return { ...node, version: null, evidence: node.evidence === null ? null : 'unobserved' }
      default:
        return { ...node, version: c.to, evidence: null }
    }
  }

  // Strict approvals: end every approval of `id`, except one of version `kept`.
  lapse(id, kept) {
    for (const at of this.mentions.get(id) ?? NO_DEPS) {
      const node = this.nodes[at]
      if (node === undefined) continue
      const deps = node.live ? node.deps : node.former
      if (deps === null) continue
      const next = mapEdges(deps, (e) =>
        e.id !== id || e.lapsed || e.version === null || e.version === kept ? e : { ...e, lapsed: true },
      )
      if (next !== deps) this.put(node.live ? { ...node, deps: next } : { ...node, former: next })
    }
  }

  // What re-verifying `id` against the current state approves.
  approvalsNow(id, wanted) {
    need(this.shape !== 'standard')
    const node = this.findLive(id)
    need(wanted === undefined || Array.isArray(wanted))
    const names = wanted === undefined ? null : new Set(wanted)
    need(names === null || names.size === wanted.length)
    const approvals = new Map()
    for (const g of node.deps) {
      for (const e of g.edges) {
        if (approvals.has(e.id) || (names !== null && !names.has(e.id))) continue
        const input = this.find(e.id)
        if (input === undefined || !input.live || input.version === null) {
          // An input that is not there now can be skipped, but not asked for.
          need(names === null)
          continue
        }
        approvals.set(e.id, { version: input.version, generation: input.generation })
      }
    }
    need(names === null || approvals.size === names.size)
    return approvals
  }

  approve(id, approvals) {
    need(this.shape !== 'standard')
    const node = this.findLive(id)
    const deps = mapEdges(node.deps, (e) => {
      const a = approvals.get(e.id)
      return a === undefined ? e : { id: e.id, version: a.version, generation: a.generation, lapsed: false }
    })
    this.put({ ...node, deps })
  }

  rewire(id, inputs, groups) {
    const node = this.findLive(id)
    need((this.shape === 'alternatives' ? inputs : groups) === undefined)
    const deps = readDeps(this.shape, inputs, groups)
    this.checkReferences(deps)
    this.put({ ...node, deps, unresolved: false, evidence: node.evidence === 'observed' ? null : node.evidence })
  }

  // `seenAs` maps a node id to the text of what was observed when the event was
  // recorded. Without it the event is running for the first time, and the result
  // is that map.
  coverage(event, seenAs) {
    const { complete, evidence, preserveConfirmedAbsences } = event
    need(typeof complete === 'boolean' && (evidence === undefined || Array.isArray(evidence)))
    if (complete) {
      for (const node of this.nodes) need(!node.live || node.version !== null)
    } else if (this.complete && preserveConfirmedAbsences === true) {
      for (const node of this.nodes) {
        if (!node.live && node.evidence === null) this.put({ ...node, evidence: 'confirmedAbsent' })
      }
    }
    this.setComplete(complete)
    const observed = new Map()
    const seen = new Set()
    for (const item of evidence ?? NO_DEPS) {
      need(isObject(item) && Object.keys(item).every((key) => EVIDENCE_KEYS.has(key)))
      const { id, evidence: value } = item
      const node = this.find(id)
      need(node !== undefined && !seen.has(id) && value !== undefined)
      seen.add(id)
      let next = value === null ? null : value
      if (next === 'observed' && node.live) {
        const now = this.observationOf(node)
        if (seenAs !== null) next = now !== null && seenAs.get(id) === now ? 'observed' : null
        else observed.set(id, now)
      }
      if (next !== null) readEvidence(next, node, complete)
      this.put({ ...node, evidence: next })
    }
    return observed
  }

  observationOf(node) {
    if (node.unresolved || node.version === null) return null
    return observationText(node.version, node.generation, depsToPlain(this.shape, node.deps))
  }
}

const observationText = (version, generation, deps) => canonicalJson([version, generation, deps])

function storedApprovals(items) {
  need(Array.isArray(items))
  const out = new Map()
  for (const item of items) {
    need(isObject(item))
    out.set(item.id, { version: item.consumedVersion, generation: item.consumedGeneration })
  }
  return out
}

function storedObservations(items, shape) {
  need(Array.isArray(items))
  const key = shape === 'alternatives' ? 'groups' : 'inputs'
  const out = new Map()
  for (const item of items) {
    need(isObject(item))
    out.set(item.id, observationText(item.version, item.generation, item[key]))
  }
  return out
}

// --- Timelines ----------------------------------------------------------------

// Who knew what, and when. Fixed for one ledger.
class Knowledge {
  constructor(shape, events) {
    this.shape = shape
    this.events = events
    this.corrections = []
    this.migratedAt = Infinity
    // How many corrections were known at each revision.
    this.countAt = new Array(events.length + 1).fill(0)
    for (let i = 0; i < events.length; i++) {
      const event = events[i]
      const revision = i + 1
      need(isObject(event) && event.revision === revision)
      if (event.type === 'correction') {
        const { corrects, replacement } = event
        need(Number.isSafeInteger(corrects) && corrects >= 1 && corrects < revision)
        const target = events[corrects - 1].type
        need(target !== 'correction' && target !== 'migration')
        need(replacement === null || isObject(replacement))
        this.corrections.push({ revision, corrects, replacement })
      } else if (event.type === 'migration') {
        need(this.migratedAt === Infinity && event.from === MIGRATED_FROM)
        this.migratedAt = revision
      }
      this.countAt[revision] = this.corrections.length
    }
    // Recorded revision of a compact event -> what it approved or observed.
    this.outcomes = new Map()
  }
}

// One reading of the ledger: every correction (and the migration) known at `knownAt`.
class Timeline {
  constructor(knowledge, baseline) {
    this.knowledge = knowledge
    this.state = new State(knowledge.shape, baseline)
    this.knownAt = 0
    this.replaced = new Map()
    // `earliest[i]` is the earliest event corrected by any known correction from
    // the `i`-th on. It says whether something before an event was corrected
    // after that event was recorded.
    this.earliest = []
    this.steps = []
    this.rules = knowledge.migratedAt === Infinity ? CURRENT : AS_V1_RECORDED
  }

  get revision() {
    return this.steps.length
  }

  rewind(revision) {
    while (this.steps.length > revision) this.state.takeBack(this.steps.pop())
  }

  // Learn what was recorded up to `knownAt`. Rewinds to the last revision whose
  // reading does not change.
  learn(knownAt) {
    const { corrections, countAt, migratedAt } = this.knowledge
    for (let i = this.earliest.length; i < countAt[knownAt]; i++) {
      const c = corrections[i]
      this.replaced.set(c.corrects, c)
      this.earliest.push(c.corrects)
      for (let j = i - 1; j >= 0 && this.earliest[j] > c.corrects; j--) this.earliest[j] = c.corrects
      this.rewind(c.corrects - 1)
    }
    if (migratedAt <= knownAt && this.rules === AS_V1_RECORDED) {
      this.rules = AS_V1_DISTRUSTED
      this.rewind(0)
      const { state } = this
      for (const node of state.nodes.slice()) state.put(distrustReturned(node))
    }
    this.knownAt = knownAt
  }

  advance(revision) {
    while (this.steps.length < revision) {
      const r = this.steps.length + 1
      this.steps.push(this.state.record(() => this.run(r)))
    }
  }

  run(revision) {
    const { events, migratedAt, countAt } = this.knowledge
    const correction = this.replaced.get(revision)
    const event = correction === undefined ? events[revision - 1] : correction.replacement
    if (event === null) return
    const recordedAt = correction === undefined ? revision : correction.revision
    const rules = revision < migratedAt ? this.rules : CURRENT
    // 0.2 read a compact event again in every corrected timeline.
    const outdated = rules !== AS_V1_RECORDED && this.earliest[countAt[recordedAt]] < revision
    this.apply(event, rules, recordedAt, outdated)
  }

  apply(event, rules, recordedAt, outdated) {
    const { state } = this
    const { outcomes, shape } = this.knowledge
    // First time: note it. Outdated: something before it changed since, so it
    // still says only what it said when it was recorded.
    const outcome = (now) => {
      if (outdated) {
        need(outcomes.has(recordedAt))
        return outcomes.get(recordedAt)
      }
      const value = now()
      if (!outcomes.has(recordedAt)) outcomes.set(recordedAt, value)
      return value
    }
    switch (event.type) {
      case 'change':
        state.change(event.changes, rules)
        return
      case 'reverify':
        state.approve(
          event.id,
          event.approved !== undefined
            ? storedApprovals(event.approved)
            : outcome(() => state.approvalsNow(event.id, event.inputs)),
        )
        return
      case 'declare':
        need(Array.isArray(event.nodes) && event.nodes.length > 0)
        for (const raw of event.nodes) {
          if (isDeletedRecord(raw)) continue
          const stated = shapeStatedBy(raw.inputs, raw.groups)
          need(stated === null || stated === shape)
        }
        state.add(event.nodes, rules === AS_V1_DISTRUSTED)
        return
      case 'rewire':
        state.rewire(event.id, event.inputs, event.groups)
        return
      case 'coverage':
        if (event.observed !== undefined) state.coverage(event, storedObservations(event.observed, shape))
        else if (outdated) state.coverage(event, outcome(null))
        else outcome(() => state.coverage(event, null))
        return
      case 'correction':
      case 'migration':
        return
      default:
        fail()
    }
  }

  // Corrections in force, by the revision they correct.
  corrections() {
    return [...this.replaced.values()]
      .sort((a, b) => a.corrects - b.corrects)
      .map((c) => ({ revision: c.revision, corrects: c.corrects, voided: c.replacement === null }))
  }
}

// Replay `{ shape, baseline, events }` from nothing but its own data.
//
// `recorded(r)` and `corrected(r)` give the state of revision `r` as recorded at
// the time and as corrected at the head, as the JSON text of a written snapshot.
// Both must be called for each revision in ascending order. An event that does not
// apply in a timeline some view reads throws `invalid ledger`.
export function replayLedger({ shape, baseline, events }) {
  const knowledge = new Knowledge(shape, events)
  const head = events.length
  const recorded = new Timeline(knowledge, baseline)
  let corrected = null
  if (knowledge.corrections.length > 0 || knowledge.migratedAt !== Infinity) {
    // The corrected reading of an early revision can need the outcome of an event
    // that a late correction put there, so all outcomes are collected first.
    const scout = new Timeline(knowledge, baseline)
    for (let r = 1; r <= head; r++) {
      scout.learn(r)
      scout.advance(r)
    }
    corrected = new Timeline(knowledge, baseline)
    corrected.learn(head)
  }
  return {
    recorded(revision) {
      recorded.learn(revision)
      recorded.advance(revision)
      return recorded.state.json()
    },
    corrected(revision) {
      if (corrected === null) return recorded.state.json()
      corrected.advance(revision)
      return corrected.state.json()
    },
    // The corrections in force in the last recorded view, and in the corrected one.
    recordedBy: () => recorded.corrections(),
    correctedBy: () => (corrected ?? recorded).corrections(),
    // Whether an answer known at `knownAt` is one that 0.2 gave.
    isByV1: (knownAt) => knowledge.migratedAt !== Infinity && knownAt < knowledge.migratedAt,
  }
}
