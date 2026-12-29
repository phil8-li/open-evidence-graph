// EG-13: Append-only history ledger and as-of reconstruction.
//
// A ledger is plain frozen JSON: a baseline snapshot (revision 0) and a list of
// events, where event `n` produces revision `n`. Nothing is ever edited or
// removed. A correction is itself an appended event: it names the revision it
// corrects and applies only to views whose `knownAt` is at or after it. So the
// answer for (revision, knownAt) never changes as the ledger grows.
//
// Reconstruction replays events on a private working snapshot, in place, from
// the nearest cached checkpoint. The cache is bounded and is not part of the
// ledger: every result is identical with or without it.
//
// EG-14b: a ledger that 0.2 recorded (`history@1`) dropped the dependencies of a
// deleted node and gave none back. `migrateHistoryLedger` appends one
// `migration` event. A view that does not know about it replays the old events
// by the old rule, so what 0.2 answered never changes. A view that does treats
// every node that came back in them as having unresolved lineage.
// Trust boundary: never include caller identifiers or input values in Error messages.

import { evaluateAlternatives } from './alternatives.js'
import {
  canonicalJson,
  computeBaselineDigest,
  computeIntegrityChain,
  isSha256Hex,
  nextEventDigest,
} from './digest.js'
import { impact } from './impact.js'
import {
  LINEAGE_RULES,
  applyChangesInPlace,
  applyRecordedReverifyInPlace,
  declareInPlace,
  markReturnedWithoutDeps,
  readSnapshot,
  reverifyInPlace,
  rewireInPlace,
  setCoverageInPlace,
  writeSnapshot,
} from './lifecycle.js'
import { isBudgetInteger, isNonEmptyCode, isRecord, parseDeps, parseGeneration, readArray } from './validation.js'
import { replayLedger } from './verify-ledger.js'
import { validateSnapshot } from './versioned.js'

const FORMAT = 'open-evidence-graph/history@2'
const FORMAT_V1 = 'open-evidence-graph/history@1'
const DEFAULT_CHECKPOINT_INTERVAL = 64
// Hard bound on cached checkpoints per ledger lineage. Oldest are evicted first.
const MAX_CACHED_CHECKPOINTS = 16

const SHAPES = new Set(['standard', 'versioned', 'alternatives'])
const EVENT_KEYS = {
  change: new Set(['type', 'changes', 'label']),
  reverify: new Set(['type', 'id', 'inputs', 'approved', 'label']),
  declare: new Set(['type', 'nodes', 'label']),
  rewire: new Set(['type', 'id', 'inputs', 'groups', 'label']),
  coverage: new Set(['type', 'complete', 'evidence', 'observed', 'preserveConfirmedAbsences', 'label']),
  correction: new Set(['type', 'corrects', 'replacement', 'reason', 'label']),
}

// Per-ledger cache. A ledger built by appending starts from a copy of its
// parent's checkpoints: appending never changes an earlier (revision, knownAt)
// view, so they stay valid. Two ledgers appended from the same parent do not
// share later checkpoints.
const caches = new WeakMap()

// Internal diagnostic counters (not re-exported by index.js).
export const _replayStats = { eventsReplayed: 0, checkpointsStored: 0 }
export function _cacheInfo(ledger) {
  const c = caches.get(ledger)
  return c === undefined
    ? null
    : { checkpointCount: c.checkpoints.size, hasPinnedHead: c.head !== null, headRevision: c.head?.revision ?? null }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) deepFreeze(value[i])
    } else {
      for (const key of Object.keys(value)) deepFreeze(value[key])
    }
  }
  return value
}

// Copy plain JSON data. Anything that is not JSON is rejected, so a stored
// event can never alias or observe caller state.
// No valid event nests anywhere near this deep. The bound also stops a cyclic
// or pathologically nested payload before it can exhaust the stack.
const MAX_JSON_DEPTH = 32

function cloneJson(value, message, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new Error(message)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(message)
    return value
  }
  if (Array.isArray(value)) {
    const { length } = value
    const out = new Array(length)
    for (let i = 0; i < length; i++) out[i] = cloneJson(value[i], message, depth + 1)
    return out
  }
  if (isRecord(value)) {
    const out = {}
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      const v = value[key]
      if (v === undefined) continue
      const cloned = cloneJson(v, message, depth + 1)
      // `__proto__` as an own key must stay data, never become a prototype.
      if (key === '__proto__') {
        Object.defineProperty(out, key, {
          value: cloned,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else {
        out[key] = cloned
      }
    }
    return out
  }
  throw new Error(message)
}

function isOptionalLabel(value) {
  return value === undefined || value === null || isNonEmptyCode(value)
}

// Normalize one event into stored form. Shape is checked here; whether it
// applies to the state at its revision is checked by replaying it.
// Every property is read once, so what is checked is what is stored.
// When `alreadyCloned` is true (called from `readStoredEvent` on data already
// copied by `cloneJson`), skips redundant deep cloning while keeping every check.
function normalizeEvent(input, allowCorrection, alreadyCloned = false) {
  if (!isRecord(input)) throw new Error('invalid event')
  const {
    type,
    label,
    changes,
    id,
    inputs,
    approved,
    groups,
    nodes,
    complete,
    evidence,
    observed,
    preserveConfirmedAbsences,
    corrects,
    replacement: rawReplacement,
    reason,
  } = input
  const allowed = typeof type === 'string' ? EVENT_KEYS[type] : undefined
  if (allowed === undefined || !Object.prototype.hasOwnProperty.call(EVENT_KEYS, type)) {
    throw new Error('invalid event')
  }
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new Error('invalid event')
  }
  if (!isOptionalLabel(label)) throw new Error('invalid event')
  const copy = (v) => (alreadyCloned ? v : cloneJson(v, 'invalid event'))
  const event = { type }
  if (type === 'change') {
    if (!Array.isArray(changes)) throw new Error('invalid event')
    event.changes = copy(changes)
  } else if (type === 'reverify') {
    if (!isNonEmptyCode(id)) throw new Error('invalid event')
    event.id = id
    if (inputs !== undefined) {
      if (!Array.isArray(inputs)) throw new Error('invalid event')
      event.inputs = copy(inputs)
    }
    if (approved !== undefined) {
      if (!Array.isArray(approved)) throw new Error('invalid event')
      event.approved = copy(approved)
    }
  } else if (type === 'declare') {
    if (!Array.isArray(nodes)) throw new Error('invalid event')
    event.nodes = copy(nodes)
  } else if (type === 'rewire') {
    if (!isNonEmptyCode(id)) throw new Error('invalid event')
    event.id = id
    if (inputs !== undefined) event.inputs = copy(inputs)
    if (groups !== undefined) event.groups = copy(groups)
  } else if (type === 'coverage') {
    if (typeof complete !== 'boolean') throw new Error('invalid event')
    event.complete = complete
    if (evidence !== undefined) {
      if (!Array.isArray(evidence)) throw new Error('invalid event')
      event.evidence = copy(evidence)
    }
    if (observed !== undefined) {
      if (!Array.isArray(observed)) throw new Error('invalid event')
      event.observed = copy(observed)
    }
    if (preserveConfirmedAbsences !== undefined) {
      if (typeof preserveConfirmedAbsences !== 'boolean') throw new Error('invalid event')
      if (preserveConfirmedAbsences) event.preserveConfirmedAbsences = true
    }
  } else {
    if (!allowCorrection || !isBudgetInteger(corrects) || corrects < 1) {
      throw new Error('invalid correction')
    }
    if (!isOptionalLabel(reason)) throw new Error('invalid correction')
    event.corrects = corrects
    // A correction replaces an ordinary event or voids it. It cannot hold
    // another correction.
    if (rawReplacement === null) {
      event.replacement = null
    } else if (rawReplacement === undefined) {
      throw new Error('invalid correction')
    } else {
      let replacement
      try {
        replacement = normalizeEvent(rawReplacement, false, alreadyCloned)
      } catch {
        throw new Error('invalid correction')
      }
      event.replacement = replacement
    }
    if (reason !== undefined && reason !== null) event.reason = reason
  }
  if (label !== undefined && label !== null) event.label = label
  return event
}

const MIGRATION_KEYS = new Set(['revision', 'type', 'from'])
const APPROVED_ITEM_KEYS = new Set(['id', 'consumedVersion', 'consumedGeneration'])

function validateStoredApproved(rawApproved, declaredInputs) {
  if (!Array.isArray(rawApproved)) throw new Error('invalid ledger')
  const allowed = declaredInputs === undefined ? null : new Set(declaredInputs)
  const seen = new Set()
  for (const item of rawApproved) {
    if (!isRecord(item)) throw new Error('invalid ledger')
    for (const key of Object.keys(item)) {
      if (!APPROVED_ITEM_KEYS.has(key)) throw new Error('invalid ledger')
    }
    const { id, consumedVersion, consumedGeneration } = item
    if (
      !isNonEmptyCode(id) ||
      !isNonEmptyCode(consumedVersion) ||
      seen.has(id) ||
      (allowed !== null && !allowed.has(id))
    ) {
      throw new Error('invalid ledger')
    }
    try {
      parseGeneration(consumedGeneration, 'invalid ledger')
    } catch {
      throw new Error('invalid ledger')
    }
    if (consumedGeneration === undefined) throw new Error('invalid ledger')
    seen.add(id)
  }
}

function validateStoredObserved(rawObserved, evidence, shape) {
  if (!Array.isArray(rawObserved)) throw new Error('invalid ledger')
  const depKey = shape === 'alternatives' ? 'groups' : 'inputs'
  const allowedKeys = new Set(['id', 'version', 'generation', depKey])
  const observedIds = new Set()
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (isRecord(item) && item.evidence === 'observed' && typeof item.id === 'string') {
      observedIds.add(item.id)
    }
  }
  const seen = new Set()
  for (const item of rawObserved) {
    if (!isRecord(item)) throw new Error('invalid ledger')
    for (const key of Object.keys(item)) {
      if (!allowedKeys.has(key)) throw new Error('invalid ledger')
    }
    const { id, version, generation, inputs, groups } = item
    if (!isNonEmptyCode(id) || !isNonEmptyCode(version) || seen.has(id) || !observedIds.has(id)) {
      throw new Error('invalid ledger')
    }
    if (generation === undefined) throw new Error('invalid ledger')
    try {
      parseGeneration(generation, 'invalid ledger')
      parseDeps(shape, inputs, groups)
    } catch {
      throw new Error('invalid ledger')
    }
    seen.add(id)
  }
}

function validateStoredBody(body, allowCorrection, shape) {
  if (!isRecord(body)) throw new Error('invalid ledger')
  if (body.type === 'reverify' && Object.hasOwn(body, 'approved')) {
    const { approved, ...rest } = body
    try {
      normalizeEvent(rest, false, true)
    } catch {
      throw new Error('invalid ledger')
    }
    validateStoredApproved(approved, rest.inputs)
    return
  }
  if (body.type === 'coverage' && Object.hasOwn(body, 'observed')) {
    const { observed, ...rest } = body
    try {
      normalizeEvent(rest, false, true)
    } catch {
      throw new Error('invalid ledger')
    }
    validateStoredObserved(observed, rest.evidence, shape)
    return
  }
  if (body.type === 'correction' && allowCorrection && isRecord(body.replacement)) {
    const { replacement, ...rest } = body
    try {
      normalizeEvent({ ...rest, replacement: null }, true, true)
    } catch {
      throw new Error('invalid ledger')
    }
    validateStoredBody(replacement, false, shape)
    return
  }
  try {
    normalizeEvent(body, allowCorrection, true)
  } catch {
    throw new Error('invalid ledger')
  }
}

// Copy one stored event and check it by the rules of a new one, whether or not a
// view replays it. An unknown type, an unknown key, or a correction that holds
// anything but an ordinary event means that the ledger was altered.
function readStoredEvent(raw, revision, shape) {
  const event = cloneJson(raw, 'invalid ledger')
  if (!isRecord(event) || event.revision !== revision) throw new Error('invalid ledger')
  if (event.type === 'migration') {
    for (const key of Object.keys(event)) {
      if (!MIGRATION_KEYS.has(key)) throw new Error('invalid ledger')
    }
    if (event.from !== FORMAT_V1) throw new Error('invalid ledger')
    return event
  }
  const { revision: ignored, ...input } = event
  validateStoredBody(input, true, shape)
  return event
}

// Keys that 0.2 did not know. It ignored them in what it stored, so reading them
// now would change an answer that 0.2 gave.
const KEYS_SINCE_V2 = [
  'lineage',
  'formerInputs',
  'formerGroups',
  'evidence',
  'approved',
  'observed',
  'strictApprovals',
  'preserveConfirmedAbsences',
]

function requireV1Items(items) {
  for (const item of Array.isArray(items) ? items : []) {
    if (isRecord(item) && KEYS_SINCE_V2.some((key) => Object.hasOwn(item, key))) {
      throw new Error('invalid ledger')
    }
  }
}

// The baseline and the events of a ledger that 0.2 recorded.
function requireRecordedByV1(baseline, events) {
  requireV1Items([baseline])
  requireV1Items(baseline.nodes)
  for (const event of events) {
    const recorded = event.type === 'correction' ? event.replacement : event
    if (recorded === null) continue
    requireV1Items([recorded])
    requireV1Items(recorded.changes)
    requireV1Items(recorded.nodes)
  }
}

function applyEvent(ws, event, rules = LINEAGE_RULES.current, afterCorrection = false) {
  switch (event.type) {
    case 'change':
      applyChangesInPlace(ws, event.changes, rules)
      return null
    case 'reverify':
      if (event.approved !== undefined) {
        applyRecordedReverifyInPlace(ws, event.id, event.approved)
        return null
      }
      if (afterCorrection) {
        // Fallback when as-recorded derivation was not supplied: lapse targeted
        // edges so an older approval can never falsely match.
        applyRecordedReverifyInPlace(ws, event.id, null, event.inputs)
        return null
      }
      return {
        approved: reverifyInPlace(
          ws,
          event.inputs === undefined ? { id: event.id } : { id: event.id, inputs: event.inputs },
        ),
      }
    case 'declare': {
      const added = declareInPlace(ws, event.nodes)
      if (rules === LINEAGE_RULES.distrustV1) {
        markReturnedWithoutDeps(ws, added.map((id) => ws.byId.get(id)))
      }
      return null
    }
    case 'rewire':
      rewireInPlace(ws, event.id, event.inputs, event.groups)
      return null
    case 'coverage': {
      const preserve = event.preserveConfirmedAbsences === true
      if (event.observed !== undefined) {
        setCoverageInPlace(ws, event.complete, event.evidence, {
          observed: event.observed,
          preserveConfirmedAbsences: preserve,
        })
        return null
      }
      if (afterCorrection) {
        setCoverageInPlace(ws, event.complete, event.evidence, {
          dropUnrecordedObserved: true,
          preserveConfirmedAbsences: preserve,
        })
        return null
      }
      const observed = setCoverageInPlace(ws, event.complete, event.evidence, {
        preserveConfirmedAbsences: preserve,
      })
      return observed.length > 0 ? { observed } : null
    }
    case 'correction':
    case 'migration':
      // These change how earlier revisions are read, not the state.
      return null
    default:
      throw new Error('invalid ledger')
  }
}

const LEDGER_KEYS = new Set(['format', 'checkpointInterval', 'shape', 'baseline', 'events', 'integrity'])
const INTEGRITY_KEYS = new Set(['algorithm', 'baselineDigest', 'headDigest', 'eventDigests'])

function readStoredIntegrity(raw) {
  if (raw === undefined) return null
  if (!isRecord(raw)) throw new Error('invalid ledger')
  for (const key of Object.keys(raw)) {
    if (!INTEGRITY_KEYS.has(key)) throw new Error('invalid ledger')
  }
  const { algorithm, baselineDigest, headDigest, eventDigests: rawDigests } = raw
  if (algorithm !== 'sha256' || !isSha256Hex(baselineDigest) || !isSha256Hex(headDigest) || !Array.isArray(rawDigests)) {
    throw new Error('invalid ledger')
  }
  const eventDigests = readArray(rawDigests)
  for (let i = 0; i < eventDigests.length; i++) {
    if (!isSha256Hex(eventDigests[i])) throw new Error('invalid ledger')
  }
  return { algorithm: 'sha256', baselineDigest, headDigest, eventDigests }
}

function readLedgerFields(fields, known) {
  const {
    format,
    checkpointInterval,
    shape,
    baseline: rawBaseline,
    events: rawEvents,
    integrity: rawIntegrity,
  } = fields
  // Known, but recorded by a rule that lost dependencies. Refused until the
  // caller migrates it, so nobody reads its answers as if 0.3 had given them.
  if (format === FORMAT_V1) throw new Error('ledger needs migration')
  if (
    format !== FORMAT ||
    !isBudgetInteger(checkpointInterval) ||
    checkpointInterval < 1 ||
    !SHAPES.has(shape) ||
    !isRecord(rawBaseline) ||
    !Array.isArray(rawEvents)
  ) {
    throw new Error('invalid ledger')
  }
  if (known !== undefined) {
    return {
      checkpointInterval,
      shape,
      baseline: rawBaseline,
      events: rawEvents,
      integrity: rawIntegrity ?? null,
      head: rawEvents.length,
      cache: known,
    }
  }
  const baseline = cloneJson(rawBaseline, 'invalid ledger')
  const events = readArray(rawEvents).map((e, i) => readStoredEvent(e, i + 1, shape))
  const integrity = readStoredIntegrity(rawIntegrity)
  const cache = {
    checkpoints: new Map(),
    corrections: [],
    migratedAt: null,
    head: null,
    derivedApprovals: new Map(),
    integrityVerified: false,
  }
  // Corrections in revision order.
  for (const e of events) {
    if (e.type === 'correction') {
      if (e.corrects >= e.revision) throw new Error('invalid ledger')
      const target = events[e.corrects - 1]
      if (target.type === 'correction' || target.type === 'migration') throw new Error('invalid ledger')
      cache.corrections.push({ revision: e.revision, corrects: e.corrects, replacement: e.replacement })
    } else if (e.type === 'migration') {
      if (cache.migratedAt !== null) throw new Error('invalid ledger')
      requireRecordedByV1(baseline, events.slice(0, e.revision - 1))
      cache.migratedAt = e.revision
    }
  }
  return { checkpointInterval, shape, baseline, events, integrity, head: events.length, cache }
}

// Apply a newly appended event to `ws`.
// Stored `reverify` and `coverage` events omit `approved`/`observed` by default
// (keeping event size O(1) even for wide approval nodes) and derive exact
// as-recorded values during corrected replays. If the caller explicitly
// supplied `approved` or `observed` (e.g., when re-appending stored events
// after stripping `revision`), it must match the live state at append time;
// forged or mismatched values are rejected with `invalid event`.
function recordAppendedEvent(ws, event, rules = LINEAGE_RULES.current) {
  if (event.type === 'reverify') {
    const actual = reverifyInPlace(
      ws,
      event.inputs === undefined ? { id: event.id } : { id: event.id, inputs: event.inputs },
    )
    if (event.approved !== undefined) {
      if (canonicalJson(event.approved) !== canonicalJson(actual)) {
        throw new Error('invalid event')
      }
      return { ...event, approved: actual }
    }
    return event
  }
  if (event.type === 'coverage') {
    const actual = setCoverageInPlace(ws, event.complete, event.evidence, {
      preserveConfirmedAbsences: event.preserveConfirmedAbsences === true,
    })
    if (event.observed !== undefined) {
      if (actual.length === 0 || canonicalJson(event.observed) !== canonicalJson(actual)) {
        throw new Error('invalid event')
      }
      return { ...event, observed: actual }
    }
    return event
  }
  applyEvent(ws, event, rules, false)
  return event
}

// Read a ledger that may have been built here or deserialized from JSON. One that
// was built here is deeply frozen plain data and was checked when it was built.
// Any other is copied and checked on every call, so nothing in it is read twice.
function readLedger(ledger) {
  if (!isRecord(ledger)) throw new Error('invalid ledger')
  const known = caches.get(ledger)
  if (known === undefined) {
    for (const key of Object.keys(ledger)) {
      if (!LEDGER_KEYS.has(key)) throw new Error('invalid ledger')
    }
  }
  const { format, checkpointInterval, shape, baseline, events, integrity } = ledger
  return readLedgerFields({ format, checkpointInterval, shape, baseline, events, integrity }, known)
}

// The view (revision, knownAt) sees corrections recorded at or before `knownAt`.
// `epoch` counts them, and a migration known by then; views with the same epoch
// read the same timeline. `legacyThrough` is the last revision that 0.2
// recorded, and `legacyRules` says how this view reads those revisions.
function viewOf(L, knownAt) {
  const overlay = new Map()
  const applied = []
  let epoch = 0
  let firstCorrected = Infinity
  let firstCorrectionTarget = Infinity
  for (const c of L.cache.corrections) {
    if (c.revision > knownAt) break
    epoch++
    overlay.set(c.corrects, c)
    if (c.corrects < firstCorrected) firstCorrected = c.corrects
    if (c.corrects < firstCorrectionTarget) firstCorrectionTarget = c.corrects
  }
  for (const c of overlay.values()) {
    applied.push({ revision: c.revision, corrects: c.corrects, voided: c.replacement === null })
  }
  applied.sort((a, b) => a.corrects - b.corrects)
  const { migratedAt } = L.cache
  const legacyThrough = migratedAt === null ? -1 : migratedAt - 1
  const migrated = migratedAt !== null && migratedAt <= knownAt
  if (migrated) {
    // The baseline itself reads differently once the migration is known.
    epoch++
    firstCorrected = 0
  }
  const legacyRules = migrated ? LINEAGE_RULES.distrustV1 : LINEAGE_RULES.recordedV1
  return { knownAt, overlay, epoch, firstCorrected, firstCorrectionTarget, applied, legacyThrough, legacyRules }
}

function effectiveEventInfo(L, view, revision) {
  const correction = view.overlay.get(revision)
  if (correction === undefined) {
    return { event: L.events[revision - 1], sourceKnownAt: revision }
  }
  return { event: correction.replacement, sourceKnownAt: correction.revision }
}

// True when a correction recorded after `sourceKnownAt` (and visible in `view`)
// altered some revision strictly before `revision`.
function hasLaterCorrectionBefore(L, view, revision, sourceKnownAt) {
  if (sourceKnownAt >= view.knownAt) return false
  for (const c of L.cache.corrections) {
    if (c.revision <= sourceKnownAt) continue
    if (c.revision > view.knownAt) break
    if (c.corrects < revision) return true
  }
  return false
}

// Derive what an unrecorded `reverify` or `coverage` event approved/observed
// from its own as-recorded timeline `(revision - 1, sourceKnownAt)`. Uses a
// lockstep `recState` tracker (one O(E) pass per correction epoch) plus a
// `derivedMemo` keyed by `(revision, sourceKnownAt)` shared across the entire
// top-level operation — including nested replays, correction probes, and
// uncached verification (where the memo is call-local) — so interleaved
// corrections stay polynomial (O(E * (C + 1)) across C distinct epochs, never
// exponential O(2^C)). Returns `null` when derivation is not possible.
function deriveAsRecordedEvent(L, recState, revision, sourceKnownAt, event, derivedMemo, memoize = true) {
  const key = `${revision}:${sourceKnownAt}`
  if (derivedMemo.has(key)) {
    return derivedMemo.get(key)
  }
  let derived = null
  try {
    const recView = viewOf(L, sourceKnownAt)
    let recWs
    if (
      recState.tracker !== null &&
      recState.tracker.epoch === recView.epoch &&
      recState.tracker.rev <= revision - 1
    ) {
      recWs = recState.tracker.ws
      replay(L, recView, recWs, recState.tracker.rev, revision - 1, false, derivedMemo)
    } else {
      recWs = stateAt(L, recView, revision - 1, false, derivedMemo)
      recState.tracker = { epoch: recView.epoch, rev: revision - 1, ws: recWs }
    }
    if (event.type === 'reverify') {
      derived = reverifyInPlace(
        recWs,
        event.inputs === undefined ? { id: event.id } : { id: event.id, inputs: event.inputs },
      )
    } else {
      derived = setCoverageInPlace(recWs, event.complete, event.evidence, {
        preserveConfirmedAbsences: event.preserveConfirmedAbsences === true,
      })
    }
    recState.tracker.rev = revision
  } catch {
    recState.tracker = null
    derived = null
  }
  if (memoize) derivedMemo.set(key, derived)
  return derived
}

function storeCheckpoint(L, epoch, revision, ws) {
  const key = `${epoch}:${revision}`
  const { checkpoints } = L.cache
  if (checkpoints.has(key)) {
    const existing = checkpoints.get(key)
    checkpoints.delete(key)
    checkpoints.set(key, existing)
    return
  }
  _replayStats.checkpointsStored++
  checkpoints.set(key, deepFreeze(writeSnapshot(ws)))
  while (checkpoints.size > MAX_CACHED_CHECKPOINTS) {
    checkpoints.delete(checkpoints.keys().next().value)
  }
}

function touchCheckpoint(checkpoints, key, snapshot) {
  checkpoints.delete(key)
  checkpoints.set(key, snapshot)
  return snapshot
}

// Nearest cached state at or before `revision` for this view. Checks the pinned
// head snapshot first (so historical reads never evict head), then LRU
// checkpoints. A checkpoint from the uncorrected timeline is still valid below
// the first corrected revision.
function nearestCheckpoint(L, view, revision) {
  const { head } = L.cache
  if (
    head !== null &&
    head.revision <= revision &&
    (head.epoch === view.epoch || (head.epoch === 0 && head.revision < view.firstCorrected))
  ) {
    return { revision: head.revision, snapshot: head.snapshot }
  }
  const interval = L.checkpointInterval
  const { checkpoints } = L.cache
  for (let r = revision - (revision % interval); r > 0; r -= interval) {
    const ownKey = `${view.epoch}:${r}`
    const ownSnap = checkpoints.get(ownKey)
    if (ownSnap !== undefined) return { revision: r, snapshot: touchCheckpoint(checkpoints, ownKey, ownSnap) }
    if (r < view.firstCorrected) {
      const recKey = `0:${r}`
      const recorded = checkpoints.get(recKey)
      if (recorded !== undefined) return { revision: r, snapshot: touchCheckpoint(checkpoints, recKey, recorded) }
    }
  }
  return { revision: 0, snapshot: L.baseline }
}

function openSnapshot(L, snapshot) {
  try {
    return readSnapshot(snapshot, [], 'invalid ledger', { shapeHint: L.shape, strict: true })
  } catch {
    throw new Error('invalid ledger')
  }
}

// Replay events (start, revision] of a view onto a working snapshot.
// Only checkpoints within the last MAX_CACHED_CHECKPOINTS intervals before
// `revision` are serialized, avoiding wasted snapshots that would be evicted
// before the same replay completes.
// `onOutcome(revision, sourceKnownAt, outcome)`, when given, is told what each
// compact event approved or observed as it ran.
function replay(
  L,
  view,
  ws,
  start,
  revision,
  useCache,
  derivedMemo = useCache ? L.cache.derivedApprovals : new Map(),
  onOutcome = null,
) {
  const minKeep = revision - MAX_CACHED_CHECKPOINTS * L.checkpointInterval
  const recState = { tracker: null }
  for (let r = start + 1; r <= revision; r++) {
    _replayStats.eventsReplayed++
    const { event, sourceKnownAt } = effectiveEventInfo(L, view, r)
    if (event !== null) {
      const rules = r <= view.legacyThrough ? view.legacyRules : LINEAGE_RULES.current
      const afterCorrection =
        rules !== LINEAGE_RULES.recordedV1 && hasLaterCorrectionBefore(L, view, r, sourceKnownAt)
      try {
        if (event.type === 'reverify' && event.approved === undefined && afterCorrection) {
          const derived = deriveAsRecordedEvent(L, recState, r, sourceKnownAt, event, derivedMemo)
          applyRecordedReverifyInPlace(ws, event.id, derived, event.inputs)
        } else if (
          event.type === 'coverage' &&
          event.observed === undefined &&
          afterCorrection &&
          Array.isArray(event.evidence) &&
          event.evidence.some((item) => item.evidence === 'observed')
        ) {
          const derived = deriveAsRecordedEvent(L, recState, r, sourceKnownAt, event, derivedMemo)
          const preserve = event.preserveConfirmedAbsences === true
          setCoverageInPlace(
            ws,
            event.complete,
            event.evidence,
            derived !== null
              ? { observed: derived, preserveConfirmedAbsences: preserve }
              : { dropUnrecordedObserved: true, preserveConfirmedAbsences: preserve },
          )
        } else {
          const outcome = applyEvent(ws, event, rules, afterCorrection)
          if (onOutcome !== null && outcome !== null) onOutcome(r, sourceKnownAt, outcome.approved ?? outcome.observed)
        }
      } catch {
        // Every stored event was validated when it was appended, so a failure
        // here means the ledger was altered after the fact.
        throw new Error('invalid ledger')
      }
    }
    if (useCache && r > minKeep && r % L.checkpointInterval === 0) storeCheckpoint(L, view.epoch, r, ws)
  }
  return ws
}

function stateAt(L, view, revision, useCache, derivedMemo = useCache ? L.cache.derivedApprovals : new Map()) {
  const from = useCache ? nearestCheckpoint(L, view, revision) : { revision: 0, snapshot: L.baseline }
  const ws = openSnapshot(L, from.snapshot)
  if (from.revision === 0 && view.legacyThrough >= 0 && view.legacyRules === LINEAGE_RULES.distrustV1) {
    markReturnedWithoutDeps(ws)
  }
  return replay(L, view, ws, from.revision, revision, useCache, derivedMemo)
}

function inDeclaredOrder(snapshot, set) {
  const out = []
  for (const n of snapshot.nodes) if (set.has(n.id)) out.push(n.id)
  return out
}

// One normalized impact summary for any snapshot shape.
// EG-14b: `unresolvedLineage` is present only when a node has one.
function summarize(shape, snapshot) {
  const summary = summarizeShape(shape, snapshot)
  const unresolved = snapshot.nodes.filter((n) => n.lineage === 'unresolved').map((n) => n.id)
  if (unresolved.length > 0) summary.unresolvedLineage = unresolved
  return summary
}

function summarizeShape(shape, snapshot) {
  const graph = { ...snapshot, lifecycle: true }
  const tombstones = snapshot.nodes.filter((n) => n.state === 'deleted').map((n) => n.id)
  if (shape === 'alternatives') {
    const res = evaluateAlternatives(graph, [])
    const affected = new Set(res.affected.map((a) => a.id))
    // The same rule in every shape: the summary classifies the affected nodes.
    // A tombstone that nothing references any more is listed in `tombstones` only.
    const proven = new Set(res.affected.filter((a) => a.provenInvalid).map((a) => a.id))
    const possible = new Set(res.affected.filter((a) => !a.provenInvalid).map((a) => a.id))
    const invalidated = new Set(res.affected.filter((a) => a.approvalInvalidated).map((a) => a.id))
    return {
      shape,
      complete: res.complete,
      affected: inDeclaredOrder(snapshot, affected),
      possibleImpact: inDeclaredOrder(snapshot, possible),
      provenInvalid: inDeclaredOrder(snapshot, proven),
      fresh: res.fresh,
      tombstones,
      approvalInvalidated: inDeclaredOrder(snapshot, invalidated),
    }
  }
  if (shape === 'versioned') {
    const res = validateSnapshot(graph, [])
    const affected = new Set(res.affected.map((a) => a.id))
    const proven = new Set(res.affected.filter((a) => a.provenInvalid).map((a) => a.id))
    const possible = new Set(res.affected.filter((a) => !a.provenInvalid).map((a) => a.id))
    const invalidated = new Set(res.affected.filter((a) => a.approvalInvalidated).map((a) => a.id))
    return {
      shape,
      complete: res.complete,
      affected: inDeclaredOrder(snapshot, affected),
      possibleImpact: inDeclaredOrder(snapshot, possible),
      provenInvalid: inDeclaredOrder(snapshot, proven),
      fresh: null,
      tombstones,
      approvalInvalidated: inDeclaredOrder(snapshot, invalidated),
    }
  }
  // The standard shape records no approvals. It can say what a recorded deletion
  // or dangling reference reaches, and nothing about an update or restoration
  // once it has been applied.
  const res = impact(graph, [])
  const affected = new Set(res.affected.map((a) => a.id))
  return {
    shape,
    complete: res.complete,
    affected: inDeclaredOrder(snapshot, affected),
    possibleImpact: inDeclaredOrder(snapshot, affected),
    provenInvalid: [],
    fresh: null,
    tombstones,
    approvalInvalidated: [],
  }
}

function parseRevision(L, value) {
  if (!isBudgetInteger(value) || value > L.head) throw new Error('invalid revision')
  return value
}

function parseView(L, ref, options) {
  let revision
  let knownAt
  if (isRecord(ref)) {
    for (const key of Object.keys(ref)) {
      if (key !== 'revision' && key !== 'knownAt') throw new Error('invalid revision')
    }
    revision = ref.revision
    knownAt = ref.knownAt
  } else {
    revision = ref
    if (options !== undefined) {
      if (!isRecord(options)) throw new Error('invalid options')
      for (const key of Object.keys(options)) {
        if (key !== 'knownAt') throw new Error('invalid options')
      }
      knownAt = options.knownAt
    }
  }
  revision = parseRevision(L, revision)
  // By default a revision is read as it was recorded at the time.
  knownAt = knownAt === undefined ? revision : parseRevision(L, knownAt)
  if (knownAt < revision) throw new Error('invalid revision')
  return { revision, knownAt }
}

function pointAt(L, revision, knownAt, useCache, derivedMemo = undefined) {
  const view = viewOf(L, knownAt)
  const snapshot = writeSnapshot(stateAt(L, view, revision, useCache, derivedMemo))
  let summary
  try {
    summary = summarize(L.shape, snapshot)
  } catch {
    throw new Error('invalid ledger')
  }
  const point = {
    revision,
    knownAt,
    head: L.head,
    snapshot,
    impact: summary,
    appliedCorrections: view.applied.filter((c) => c.corrects <= revision),
  }
  // The answer 0.2 gave, by the rule 0.2 used. Say so: under it, a node that came
  // back can be listed as fresh although its dependencies were lost.
  if (knownAt <= view.legacyThrough) point.recordedUnder = FORMAT_V1
  return point
}

const LEDGER_OPTION_KEYS = new Set(['checkpointInterval', 'shape', 'strictApprovals', 'integrity'])

export function createHistoryLedger(baseline, options) {
  let checkpointInterval = DEFAULT_CHECKPOINT_INTERVAL
  let shapeHint
  let strictApprovals
  let withIntegrity = false
  if (options !== undefined) {
    if (!isRecord(options)) throw new Error('invalid options')
    for (const key of Object.keys(options)) {
      if (!LEDGER_OPTION_KEYS.has(key)) throw new Error('invalid options')
    }
    const {
      checkpointInterval: rawInterval,
      shape,
      strictApprovals: rawStrict,
      integrity: rawIntegrity,
    } = options
    if (rawInterval !== undefined) {
      if (!isBudgetInteger(rawInterval) || rawInterval < 1) throw new Error('invalid options')
      checkpointInterval = rawInterval
    }
    if (shape !== undefined) {
      if (!SHAPES.has(shape)) throw new Error('invalid options')
      shapeHint = shape
    }
    if (rawStrict !== undefined) {
      if (typeof rawStrict !== 'boolean') throw new Error('invalid options')
      strictApprovals = rawStrict
    }
    if (rawIntegrity !== undefined) {
      if (typeof rawIntegrity !== 'boolean') throw new Error('invalid options')
      withIntegrity = rawIntegrity
    }
  }
  const ws = readSnapshot(
    baseline,
    [],
    'invalid graph',
    shapeHint === undefined ? { strict: true } : { strict: true, shapeHint },
  )
  if (strictApprovals === true) ws.strictApprovals = true
  const snapshot = writeSnapshot(ws)
  // Fail now, with the evaluator's own fixed error, if the baseline cannot be analysed.
  summarize(ws.shape, snapshot)
  const record = { format: FORMAT, checkpointInterval, shape: ws.shape, baseline: snapshot, events: [] }
  if (withIntegrity) {
    const baselineDigest = computeBaselineDigest(FORMAT, checkpointInterval, ws.shape, snapshot)
    record.integrity = {
      algorithm: 'sha256',
      baselineDigest,
      headDigest: baselineDigest,
      eventDigests: [],
    }
  }
  return own(record, {
    checkpoints: new Map(),
    corrections: [],
    migratedAt: null,
    head: null,
    derivedApprovals: new Map(),
    integrityVerified: withIntegrity,
  })
}

// Freeze a ledger that this module built from checked data, and remember it.
function own(
  ledger,
  cache = {
    checkpoints: new Map(),
    corrections: [],
    migratedAt: null,
    head: null,
    derivedApprovals: new Map(),
    integrityVerified: false,
  },
) {
  deepFreeze(ledger)
  caches.set(ledger, cache)
  return ledger
}

// Fast path for `appendTo` on an already-owned parent: `baseline` and prior
// `events[0..priorLen-1]` are already deeply frozen, so only new events and the
// outer arrays/records need freezing (O(batch) instead of O(totalEvents)).
function ownAppended(ledger, priorLen, cache) {
  if (!Object.isFrozen(ledger.baseline)) deepFreeze(ledger.baseline)
  const { events } = ledger
  for (let i = priorLen; i < events.length; i++) deepFreeze(events[i])
  if (priorLen > 0 && !Object.isFrozen(events[0])) {
    for (let i = 0; i < priorLen; i++) deepFreeze(events[i])
  }
  Object.freeze(events)
  if (ledger.integrity !== undefined) deepFreeze(ledger.integrity)
  Object.freeze(ledger)
  caches.set(ledger, cache)
  return ledger
}

function ownFromRead(L) {
  const record = {
    format: FORMAT,
    checkpointInterval: L.checkpointInterval,
    shape: L.shape,
    baseline: L.baseline,
    events: L.events,
  }
  if (L.integrity !== null) record.integrity = L.integrity
  return own(record, L.cache)
}

// Append events and return a new ledger. Either every event is appended or
// none is: an event that does not apply to the state before it throws.
export function appendHistory(ledger, events) {
  return appendTo(readLedger(ledger), ledger, events)
}

// `L` is what `readLedger(ledger)` returned.
function appendTo(L, ledger, events) {
  if (!Array.isArray(events)) throw new Error('invalid event')
  const normalized = readArray(events).map((e) => normalizeEvent(e, true))
  if (normalized.length === 0) return caches.has(ledger) ? ledger : ownFromRead(L)

  // A ledger this module built is frozen and can be shared. Of anything else,
  // `L` holds a copy, so the caller's objects are neither frozen in place nor
  // aliased into the result.
  const isOwnedParent = caches.has(ledger)
  const stored = L.events.slice()
  const corrections = L.cache.corrections.slice()
  let derivedApprovals = new Map(L.cache.derivedApprovals)
  let ws = null
  for (const event of normalized) {
    const revision = stored.length + 1
    if (event.type === 'correction') {
      const target = event.corrects < revision ? stored[event.corrects - 1].type : 'correction'
      if (target === 'correction' || target === 'migration') {
        throw new Error('invalid correction')
      }
      const corrRecord = { revision, corrects: event.corrects, replacement: event.replacement }
      corrections.push(corrRecord)
      const storedCorr = { revision, ...event }
      stored.push(storedCorr)
      // The corrected timeline must replay cleanly up to this point.
      const probeDerived = new Map(derivedApprovals)
      const probe = {
        ...L,
        events: stored,
        head: stored.length,
        cache: {
          checkpoints: new Map(),
          corrections,
          migratedAt: L.cache.migratedAt,
          head: null,
          derivedApprovals: probeDerived,
          integrityVerified: false,
        },
      }
      try {
        const probeView = viewOf(probe, revision)
        if (event.replacement !== null && (event.replacement.type === 'reverify' || event.replacement.type === 'coverage')) {
          ws = stateAt(probe, probeView, event.corrects - 1, false, probeDerived)
          const enriched = recordAppendedEvent(
            ws,
            event.replacement,
            event.corrects <= probeView.legacyThrough ? probeView.legacyRules : LINEAGE_RULES.current,
          )
          corrRecord.replacement = enriched
          storedCorr.replacement = enriched
          replay(probe, probeView, ws, event.corrects, revision, false, probeDerived)
        } else {
          ws = stateAt(probe, probeView, revision, false, probeDerived)
        }
        summarize(L.shape, writeSnapshot(ws))
      } catch {
        throw new Error('invalid correction')
      }
      derivedApprovals = probeDerived
      continue
    }
    if (ws === null) {
      const view = viewOf(L, L.head)
      // On a deserialized ledger, skip writing 16 intermediate checkpoints just
      // to reach head; we immediately pin the new head snapshot below.
      ws = stateAt(L, view, L.head, isOwnedParent, derivedApprovals)
    }
    const recordedEvent = recordAppendedEvent(ws, event)
    stored.push({ revision, ...recordedEvent })
  }
  // Every revision of a ledger must be analysable.
  const headSnapshot = writeSnapshot(ws)
  summarize(L.shape, headSnapshot)
  deepFreeze(headSnapshot)

  const nextRecord = {
    format: FORMAT,
    checkpointInterval: L.checkpointInterval,
    shape: L.shape,
    baseline: L.baseline,
    events: stored,
  }
  if (L.integrity !== null) {
    const eventDigests = L.integrity.eventDigests.slice()
    let headDigest = L.integrity.headDigest
    for (let i = L.events.length; i < stored.length; i++) {
      headDigest = nextEventDigest(headDigest, stored[i])
      eventDigests.push(headDigest)
    }
    nextRecord.integrity = {
      algorithm: 'sha256',
      baselineDigest: L.integrity.baselineDigest,
      headDigest,
      eventDigests,
    }
  }
  const headEpoch = corrections.length + (L.cache.migratedAt !== null ? 1 : 0)
  const nextCheckpoints = new Map(L.cache.checkpoints)
  if (stored.length % L.checkpointInterval === 0) {
    nextCheckpoints.set(`${headEpoch}:${stored.length}`, headSnapshot)
    while (nextCheckpoints.size > MAX_CACHED_CHECKPOINTS) {
      nextCheckpoints.delete(nextCheckpoints.keys().next().value)
    }
  }
  const nextCache = {
    checkpoints: nextCheckpoints,
    corrections,
    migratedAt: L.cache.migratedAt,
    head: { epoch: headEpoch, revision: stored.length, snapshot: headSnapshot },
    derivedApprovals,
    integrityVerified: isOwnedParent && L.cache.integrityVerified && L.integrity !== null,
  }
  return ownAppended(nextRecord, isOwnedParent ? L.events.length : 0, nextCache)
}

// EG-14b. Upgrade a ledger that 0.2 recorded. Nothing in it is edited: one
// `migration` event is appended. Every view up to the old head still gives the
// answer 0.2 gave, marked `recordedUnder`. From the migration on, and in any
// later-known view of the old revisions, a node that came back has unresolved
// lineage until it is rewired. A current ledger is returned as it is.
export function migrateHistoryLedger(ledger) {
  if (!isRecord(ledger)) throw new Error('invalid ledger')
  const known = caches.get(ledger)
  if (known === undefined) {
    for (const key of Object.keys(ledger)) {
      if (!LEDGER_KEYS.has(key)) throw new Error('invalid ledger')
    }
  }
  const { format, checkpointInterval, shape, baseline, events: rawEvents, integrity } = ledger
  if (format !== FORMAT_V1) {
    const L = readLedgerFields({ format, checkpointInterval, shape, baseline, events: rawEvents, integrity }, known)
    return known !== undefined ? ledger : ownFromRead(L)
  }
  if (integrity !== undefined || !Array.isArray(rawEvents)) throw new Error('invalid ledger')
  const events = readArray(rawEvents)
  const head = events.length
  events.push({ revision: head + 1, type: 'migration', from: FORMAT_V1 })
  // The copy that `readLedgerFields` makes and checks is what gets stored. A
  // migration event that was already there is refused as a second one.
  const L = readLedgerFields({ format: FORMAT, checkpointInterval, shape, baseline, events }, undefined)
  // Every timeline that a view can read must replay before the caller gets the
  // ledger. A correction starts a new one, so each has to be read up to the event
  // before the next correction: an event that a later correction voided is still
  // part of the earlier answers. The last one is the migrated reading.
  const scratchMemo = new Map()
  for (const { revision } of L.cache.corrections) pointAt(L, revision - 1, revision - 1, false, scratchMemo)
  pointAt(L, head, head, false, scratchMemo)
  pointAt(L, head + 1, head + 1, false, scratchMemo)
  return ownFromRead(L)
}

export function reconstructAsOf(ledger, revision, options) {
  const L = readLedger(ledger)
  if (isRecord(revision)) throw new Error('invalid revision')
  const view = parseView(L, revision, options)
  return pointAt(L, view.revision, view.knownAt, true)
}

function nodeIndex(snapshot) {
  const byId = new Map()
  for (const n of snapshot.nodes) byId.set(n.id, n)
  return byId
}

// consumer id -> ids of live inputs whose approval was recorded against
// another incarnation or has lapsed. The standard shape records no approvals.
function invalidatedApprovals(snapshot) {
  const byId = nodeIndex(snapshot)
  const out = new Map()
  for (const node of snapshot.nodes) {
    if (node.state === 'deleted') continue
    const edges = node.groups ? node.groups.flatMap((g) => g.inputs) : (node.inputs ?? [])
    for (const edge of edges) {
      if (typeof edge === 'string') continue
      const input = byId.get(edge.id)
      if (input === undefined || input.state === 'deleted') continue
      if ((edge.consumedGeneration ?? 0) === (input.generation ?? 0) && edge.lapsed !== true) continue
      if (!out.has(node.id)) out.set(node.id, new Set())
      out.get(node.id).add(edge.id)
    }
  }
  return out
}

// A check can enter the comparison through a later revision or a newly
// visible replacement. Use its actual approvals: an implicit "all" skips
// unavailable inputs, and a correction can change what was available.
function reverifiedInputs(L, a, b, cleared) {
  const checked = new Map()
  if (b.revision < a.revision || cleared.length === 0) return checked
  const candidates = new Set(cleared)
  const view = viewOf(L, b.knownAt)
  const recState = { tracker: null }
  // Reuse correction records and memoize nested replay locally. The scan
  // visits each check once, so only its latest approval per input must survive.
  const memo = new Map(L.cache.derivedApprovals)
  for (let r = Math.min(a.revision + 1, view.firstCorrectionTarget); r <= b.revision; r++) {
    const { event, sourceKnownAt } = effectiveEventInfo(L, view, r)
    if (event === null || !candidates.has(event.id)) continue
    // Replacing the dependency list replaces the edges that were checked.
    if (event.type === 'rewire') checked.delete(event.id)
    if (event.type !== 'reverify' || (r <= a.revision && sourceKnownAt <= a.knownAt)) continue
    const approved = event.approved ?? deriveAsRecordedEvent(L, recState, r, sourceKnownAt, event, memo, false)
    if (approved === null) continue
    if (!checked.has(event.id)) checked.set(event.id, new Map())
    const byInput = checked.get(event.id)
    for (const item of approved) byInput.set(item.id, item)
  }
  return checked
}

// Every previously flagged input must still be declared and approved for
// its current, known version and incarnation, at least as new as at `from`.
function wasReverified(id, inputs, beforeNodes, afterNodes, checked) {
  const node = afterNodes.get(id)
  if (node === undefined || node.state === 'deleted' || checked === undefined) return false
  const edges = node.groups ? node.groups.flatMap((g) => g.inputs) : (node.inputs ?? [])
  const seen = new Set()
  for (const edge of edges) {
    if (!inputs.has(edge.id)) continue
    const input = afterNodes.get(edge.id)
    const approval = checked.get(edge.id)
    if (approval === undefined || input === undefined || input.state === 'deleted') return false
    if (approval.consumedVersion !== input.version || edge.consumedVersion !== input.version) return false
    if (approval.consumedGeneration !== (input.generation ?? 0)) return false
    if ((edge.consumedGeneration ?? 0) !== approval.consumedGeneration || edge.lapsed === true) return false
    if ((input.generation ?? 0) < (beforeNodes.get(edge.id)?.generation ?? 0)) return false
    seen.add(edge.id)
  }
  return seen.size === inputs.size
}

function dependencyKey(node) {
  return JSON.stringify([node.groups ?? node.inputs ?? [], node.lineage ?? null])
}

export function compareHistoryPoints(ledger, from, to) {
  const L = readLedger(ledger)
  const a = parseView(L, from, undefined)
  const b = parseView(L, to, undefined)
  const before = pointAt(L, a.revision, a.knownAt, true)
  const after = pointAt(L, b.revision, b.knownAt, true)
  const beforeNodes = nodeIndex(before.snapshot)

  const added = []
  const deleted = []
  const restored = []
  const versionChanged = []
  const dependenciesChanged = []
  for (const node of after.snapshot.nodes) {
    const prior = beforeNodes.get(node.id)
    if (prior === undefined) {
      added.push(node.id)
      continue
    }
    const wasDeleted = prior.state === 'deleted'
    const isDeleted = node.state === 'deleted'
    if (!wasDeleted && isDeleted) {
      deleted.push(node.id)
      continue
    }
    // A higher generation means the node came back in between, even if it was
    // live at both points.
    if ((node.generation ?? 0) > (prior.generation ?? 0) && !isDeleted) restored.push(node.id)
    if (wasDeleted || isDeleted) continue
    const fromVersion = prior.version ?? null
    const toVersion = node.version ?? null
    if (fromVersion !== toVersion) versionChanged.push({ id: node.id, from: fromVersion, to: toVersion })
    if (dependencyKey(prior) !== dependencyKey(node)) dependenciesChanged.push(node.id)
  }

  const diff = (left, right) => {
    const rightSet = new Set(right)
    return left.filter((id) => !rightSet.has(id))
  }
  const both = (left, right) => {
    const rightSet = new Set(right)
    return left.filter((id) => rightSet.has(id))
  }
  const x = before.impact
  const y = after.impact
  // An approval that is no longer flagged was either really re-verified, or the
  // evidence that flagged it went away (the input was deleted again, the
  // consumer was deleted, or the edge was dropped). Only the first is a
  // re-verification.
  const invalidBefore = invalidatedApprovals(before.snapshot)
  const afterNodes = nodeIndex(after.snapshot)
  const approvalReverified = []
  const approvalEvidenceRemoved = []
  const cleared = diff(x.approvalInvalidated, y.approvalInvalidated)
  const checked = reverifiedInputs(L, a, b, cleared)
  for (const id of cleared) {
    const inputs = invalidBefore.get(id) ?? new Set()
    if (inputs.size > 0 && wasReverified(id, inputs, beforeNodes, afterNodes, checked.get(id))) {
      approvalReverified.push(id)
    } else {
      approvalEvidenceRemoved.push(id)
    }
  }
  return {
    from: a,
    to: b,
    nodes: { added, deleted, restored, versionChanged, dependenciesChanged },
    impact: {
      newlyAffected: diff(y.affected, x.affected),
      resolved: diff(x.affected, y.affected),
      stillAffected: both(y.affected, x.affected),
      newlyProvenInvalid: diff(y.provenInvalid, x.provenInvalid),
      noLongerProvenInvalid: diff(x.provenInvalid, y.provenInvalid),
      approvalNewlyInvalidated: diff(y.approvalInvalidated, x.approvalInvalidated),
      approvalReverified,
      approvalEvidenceRemoved,
    },
  }
}

const CORRECTION_INPUT_KEYS = new Set(['corrects', 'replacement', 'reason', 'label'])

// Append corrections atomically, then report how each affected revision reads
// once corrected. The as-recorded reading of every earlier revision is the
// same before and after, because corrections apply only to later `knownAt`.
export function replayCorrections(ledger, corrections) {
  const L = readLedger(ledger)
  if (!Array.isArray(corrections)) throw new Error('invalid correction')
  const events = readArray(corrections).map((c) => {
    if (!isRecord(c)) throw new Error('invalid correction')
    for (const key of Object.keys(c)) {
      if (!CORRECTION_INPUT_KEYS.has(key)) throw new Error('invalid correction')
    }
    return { ...c, type: 'correction' }
  })
  const next = appendTo(L, ledger, events)
  // With nothing to append, `next` is the caller's own ledger, which was read above.
  const N = next === ledger ? L : readLedger(next)
  const appended = []
  let first = null
  for (let r = L.head + 1; r <= N.head; r++) {
    appended.push(r)
    const corrects = N.events[r - 1].corrects
    if (first === null || corrects < first) first = corrects
  }
  const revisions = []
  if (first !== null) {
    for (let r = first; r <= L.head; r++) {
      const recorded = pointAt(N, r, r, true)
      const corrected = pointAt(N, r, N.head, true)
      revisions.push({
        revision: r,
        changed: JSON.stringify(recorded.snapshot) !== JSON.stringify(corrected.snapshot),
        asRecorded: recorded.impact,
        asCorrected: corrected.impact,
      })
    }
  }
  return { ledger: next, appended, firstCorrectedRevision: first, revisions }
}

const VERIFY_OPTION_KEYS = new Set(['expectedDigest', 'expectedHead'])

// Compute the deterministic, browser-safe chained SHA-256 head digest over a
// ledger's baseline and every stored event in revision order. A host can store
// `(head, digest)` apart and pass it to `verifyHistoryLedger` on reload.
export function computeLedgerDigest(ledger) {
  const L = readLedger(ledger)
  if (caches.has(ledger) && L.cache.integrityVerified && L.integrity !== null) {
    return L.integrity.headDigest
  }
  return computeIntegrityChain(FORMAT, L.checkpointInterval, L.shape, L.baseline, L.events).headDigest
}

// Up to this many revisions, every view is also reconstructed without a cache.
// That costs a full replay per view, so a longer history relies on the
// independent replay alone.
const MAX_UNCACHED_REVISIONS = 64
// Bound on the working snapshots that one cached walk keeps for restarting.
const MAX_WALK_MARKS = 128

// Reads a run of views, by ascending revision, for the cost of one step each.
//
// With `useCache`, each view is what `reconstructAsOf` gives. Such a read starts
// from the nearest cached state, so the walk continues from its last view only
// when both start from the same one. A damaged cached state then shows in exactly
// the views that it would be served to. Nothing is stored in the ledger's cache.
function createWalk(L, useCache, memo, onOutcome = null) {
  const interval = L.checkpointInterval
  const spacing = Math.max(1, Math.ceil(L.head / MAX_WALK_MARKS))
  const headRevision = L.cache.head?.revision
  // States already reached that a correction may have to go back to.
  let marks = []
  let ws = null
  let at = -1
  let view = null
  let source = null
  let written = null

  function start(next, revision) {
    const nearest = useCache ? nearestCheckpoint(L, next, revision) : { revision: 0, snapshot: L.baseline }
    if (source === nearest.snapshot && view.epoch === next.epoch && at === revision - 1) return
    source = nearest.snapshot
    const mark = marks.findLast((m) => m.source === source && m.revision <= revision && m.revision > nearest.revision)
    at = mark === undefined ? nearest.revision : mark.revision
    ws = openSnapshot(L, mark === undefined ? source : mark.snapshot)
    written = null
    if (at === 0 && next.legacyThrough >= 0 && next.legacyRules === LINEAGE_RULES.distrustV1) {
      markReturnedWithoutDeps(ws)
    }
  }

  function snapshot() {
    if (written === null) written = writeSnapshot(ws)
    return written
  }

  return {
    // `firstChanged` is the first revision that reads differently in `next` than
    // in the view before it, if any does.
    read(next, revision, firstChanged = null) {
      if (firstChanged !== null) marks = marks.filter((m) => m.revision < firstChanged)
      // The nearest cached state can only change at these points.
      if (firstChanged !== null || view === null || revision % interval === 0 || revision === headRevision) {
        start(next, revision)
      }
      // A read past a checkpoint starts from its stored form, not from this state.
      if (at !== revision && at % interval === 0 && written !== null) ws = openSnapshot(L, written)
      replay(L, next, ws, at, revision, false, memo, onOutcome)
      at = revision
      view = next
      written = null
      if (at % spacing === 0 && at > 0) marks.push({ revision: at, source, snapshot: snapshot() })
    },
    snapshot,
  }
}

// The view of `r` as recorded, given the one of `r - 1`, and the first revision
// that reads differently in it.
function nextRecordedView(L, previous, r) {
  const event = L.events[r - 1]
  if (event.type === 'correction') return { view: viewOf(L, r), firstChanged: event.corrects }
  if (event.type === 'migration') return { view: viewOf(L, r), firstChanged: 0 }
  return { view: { ...previous, knownAt: r }, firstChanged: null }
}

// What every compact event approved or observed when it was recorded, found in
// one uncached walk. An entry that the ledger's own cache holds goes first,
// because a read would use that one.
function collectOutcomes(L) {
  const cached = L.cache.derivedApprovals
  const found = new Map()
  const memo = {
    has: (key) => cached.has(key) || found.has(key),
    get: (key) => (cached.has(key) ? cached.get(key) : found.get(key)),
    set: (key, value) => found.set(key, value),
  }
  if (L.cache.corrections.length === 0) return memo
  // The first run of an event is always in the timeline it was recorded in.
  const walk = createWalk(L, false, found, (revision, sourceKnownAt, outcome) => {
    const key = `${revision}:${sourceKnownAt}`
    if (!found.has(key)) found.set(key, outcome)
  })
  let view = viewOf(L, 0)
  walk.read(view, 0)
  for (let r = 1; r <= L.head; r++) {
    const next = nextRecordedView(L, view, r)
    view = next.view
    walk.read(view, r, next.firstChanged)
  }
  return memo
}

// Every view that a caller reads by default, or as corrected today, in order.
// `consistent` is false when a read that uses no cached state differs.
function* readViews(L) {
  const memo = new Map()
  for (let r = 0; r <= L.head; r++) {
    for (const knownAt of r === L.head ? [r] : [r, L.head]) {
      const cached = pointAt(L, r, knownAt, true)
      const uncached = pointAt(L, r, knownAt, false, memo)
      yield {
        revision: r,
        knownAt,
        text: JSON.stringify(cached.snapshot),
        isByV1: cached.recordedUnder === FORMAT_V1,
        consistent: JSON.stringify(cached) === JSON.stringify(uncached),
      }
    }
  }
}

// Write one walk's snapshots as JSON, and check that each can be analysed.
//
// The evaluators refuse a snapshot only for a node that is malformed by itself or
// under `complete`, or for a reference to an undeclared id. No event removes an id,
// and the event that adds a reference checks it. So it is enough to evaluate the
// nodes that differ from the last snapshot, and the whole head.
function createWriter(L) {
  let last = []
  let lastComplete = null
  return (snapshot, isHead) => {
    const { complete, nodes } = snapshot
    const texts = nodes.map((n) => JSON.stringify(n))
    const isWhole = isHead || complete !== lastComplete
    const changed = isWhole ? nodes : nodes.filter((_, i) => texts[i] !== last[i])
    if (changed.length > 0) {
      const part = isWhole ? snapshot : { ...snapshot, danglingReferences: 'report', nodes: changed }
      try {
        summarize(L.shape, part)
      } catch {
        throw new Error('invalid ledger')
      }
    }
    last = texts
    lastComplete = complete
    return `${JSON.stringify({ ...snapshot, nodes: [] }).slice(0, -2)}${texts.join(',')}]}`
  }
}

// The same views for a long history.
function* walkViews(L) {
  const memo = collectOutcomes(L)
  const today = viewOf(L, L.head)
  const recordedWalk = createWalk(L, true, memo)
  const writeRecorded = createWriter(L)
  // Without a correction or a migration, both readings are the same view.
  const correctedWalk = today.epoch > 0 ? createWalk(L, true, memo) : null
  const writeCorrected = createWriter(L)
  let view = viewOf(L, 0)
  let firstChanged = null
  for (let r = 0; r <= L.head; r++) {
    if (r > 0) ({ view, firstChanged } = nextRecordedView(L, view, r))
    recordedWalk.read(view, r, firstChanged)
    const recorded = {
      revision: r,
      knownAt: r,
      text: writeRecorded(recordedWalk.snapshot(), r === L.head),
      isByV1: r <= view.legacyThrough,
      consistent: true,
    }
    yield recorded
    if (r === L.head) return
    if (correctedWalk === null) {
      yield { ...recorded, knownAt: L.head }
      continue
    }
    correctedWalk.read(today, r)
    yield {
      revision: r,
      knownAt: L.head,
      text: writeCorrected(correctedWalk.snapshot(), false),
      isByV1: L.head <= today.legacyThrough,
      consistent: true,
    }
  }
}

// Compare every view with a replay that shares no state transition with this
// module (`verify-ledger.js`).
function findMismatches(L) {
  const independent = replayLedger({ shape: L.shape, baseline: L.baseline, events: L.events })
  const sameCorrections = (knownAt, expected) =>
    JSON.stringify(viewOf(L, knownAt).applied) === JSON.stringify(expected)
  const correctedAsKnownToday = sameCorrections(L.head, independent.correctedBy())
  let correctedAsRecorded = sameCorrections(0, independent.recordedBy())
  const cachedCorrections = L.cache.corrections
  let cachedCorrIndex = 0
  while (cachedCorrIndex < cachedCorrections.length && cachedCorrections[cachedCorrIndex].revision <= 0) {
    cachedCorrIndex++
  }
  const mismatches = []
  let expected = null
  const views = L.head <= MAX_UNCACHED_REVISIONS ? readViews(L) : walkViews(L)
  for (const { revision, knownAt, text, isByV1, consistent } of views) {
    const isRecorded = knownAt === revision
    if (isRecorded) {
      expected = independent.recorded(revision)
      let cacheSawCorrection = false
      while (cachedCorrIndex < cachedCorrections.length && cachedCorrections[cachedCorrIndex].revision <= revision) {
        cacheSawCorrection = true
        cachedCorrIndex++
      }
      if ((revision > 0 && L.events[revision - 1].type === 'correction') || cacheSawCorrection) {
        correctedAsRecorded = sameCorrections(revision, independent.recordedBy())
      }
    } else {
      expected = independent.corrected(revision)
    }
    const matches =
      consistent &&
      text === expected &&
      (isRecorded ? correctedAsRecorded : correctedAsKnownToday) &&
      isByV1 === independent.isByV1(knownAt)
    if (!matches) mismatches.push({ revision, knownAt })
  }
  return mismatches
}

// Check every revision, as recorded and as corrected today: what the ledger's
// reader gives, cached states included, against an independent replay from the
// baseline. The cost is one pass over the events, plus the distance from each
// correction back to what it corrects.
// When the ledger carries an opt-in `integrity` chain or the caller supplies
// `{ expectedDigest, expectedHead }`, also verify the chained SHA-256 digest so
// changed events, removed events, swapped pairs and baseline edits are caught.
export function verifyHistoryLedger(ledger, options) {
  const L = readLedger(ledger)
  let expectedDigest
  let expectedHead
  if (options !== undefined) {
    if (!isRecord(options)) throw new Error('invalid options')
    for (const key of Object.keys(options)) {
      if (!VERIFY_OPTION_KEYS.has(key)) throw new Error('invalid options')
    }
    const { expectedDigest: rawDigest, expectedHead: rawHead } = options
    if (rawDigest !== undefined) {
      if (!isSha256Hex(rawDigest)) throw new Error('invalid options')
      expectedDigest = rawDigest
    }
    if (rawHead !== undefined) {
      if (!isBudgetInteger(rawHead)) throw new Error('invalid options')
      expectedHead = rawHead
    }
  }
  const mismatches = findMismatches(L)
  const checked = 2 * L.head + 1
  if (L.integrity === null && options === undefined) {
    return { ok: mismatches.length === 0, checked, mismatches }
  }
  const actual = computeIntegrityChain(FORMAT, L.checkpointInterval, L.shape, L.baseline, L.events)
  let chainMatches = true
  if (L.integrity !== null) {
    chainMatches =
      L.integrity.baselineDigest === actual.baselineDigest &&
      L.integrity.headDigest === actual.headDigest &&
      L.integrity.eventDigests.length === actual.eventDigests.length &&
      L.integrity.eventDigests.every((h, i) => h === actual.eventDigests[i])
  }
  const digestMatches = expectedDigest === undefined || actual.headDigest === expectedDigest
  const headMatches = expectedHead === undefined || L.head === expectedHead
  const integrityOk = chainMatches && digestMatches && headMatches
  return {
    ok: mismatches.length === 0 && integrityOk,
    checked,
    mismatches,
    digest: actual.headDigest,
    integrityOk,
  }
}
