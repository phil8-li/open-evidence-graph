// Pure, DOM-free view-model for the explorer demo. Importable in Node.
//
// Everything the page shows is computed here from public library calls:
// scenarios, the history ledger, node statuses, the bounded graph layout, the
// paged list and the "Why affected?" explanation. Nothing in this file touches
// the DOM, the clock or a random source, so a view is a deterministic function
// of (scenario, state).

import * as lib from '../index.js'

export { ALLOWED_EXTENSIONS, resolveAllowedPath } from './allowlist.js'

const SCOPE = 'demo'

// ── Limits ───────────────────────────────────────────────────────────────────
// Every enumeration is bounded. A user may raise a limit up to `hard`, never
// beyond it.

const libraryLimits = lib.DEFAULT_EXPLAIN_LIMITS ?? {}
const within = (value, min, max, fallback) =>
  Number.isInteger(value) && value >= min && value <= max ? value : fallback

export const LIMITS = Object.freeze({
  drawNodes: Object.freeze({ label: 'Graph nodes drawn', min: 10, default: 120, hard: 400 }),
  fanout: Object.freeze({ label: 'Neighbours followed per node', min: 2, default: 8, hard: 24 }),
  pageSize: Object.freeze({ label: 'List rows per page', min: 5, default: 25, hard: 100 }),
  maxPaths: Object.freeze({ label: 'Witness paths (maxPaths)', min: 1, default: 5, hard: 50 }),
  maxDepth: Object.freeze({
    label: 'Path depth (maxDepth)',
    min: 1,
    default: within(libraryLimits.maxDepth, 1, 25_000, 64),
    hard: 25_000,
  }),
  maxSteps: Object.freeze({
    label: 'Search steps (maxSteps)',
    min: 100,
    default: within(libraryLimits.maxSteps, 100, 250_000, 10_000),
    hard: 250_000,
  }),
})

export const HARD_CAPS = Object.freeze({
  pasteBytes: 2_000_000,
  nodes: 50_000,
  revisions: 1_000,
  proposedChanges: 8,
  groupInputs: 24,
  listedIds: 6,
  queryLength: 64,
  columns: 12,
  eagerCompareNodes: 2_000,
})

const LIMIT_KEYS = Object.freeze(Object.keys(LIMITS))

export function clampLimits(raw) {
  const out = {}
  for (const key of LIMIT_KEYS) {
    const spec = LIMITS[key]
    const value = raw === null || typeof raw !== 'object' ? undefined : raw[key]
    const number = typeof value === 'string' && /^\d{1,7}$/.test(value) ? Number(value) : value
    out[key] = Number.isInteger(number) ? Math.min(spec.hard, Math.max(spec.min, number)) : spec.default
  }
  return out
}

// ── Statuses ─────────────────────────────────────────────────────────────────
// Every status has an icon and a text label. Colour is never the only signal.

export const STATUSES = Object.freeze([
  Object.freeze({ key: 'fresh', label: 'Fresh', short: 'fresh', chip: 'Fresh', icon: 'circle-check' }),
  Object.freeze({ key: 'preserved', label: 'Preserved by alternative', short: 'preserved', chip: 'Preserved', icon: 'git-fork' }),
  Object.freeze({ key: 'possible', label: 'Possible impact', short: 'possible impact', chip: 'Possible impact', icon: 'triangle-alert' }),
  Object.freeze({ key: 'reverify', label: 'Restored · needs re-verification', short: 're-verify', chip: 'Re-verify', icon: 'rotate-ccw' }),
  Object.freeze({ key: 'unknown', label: 'Unknown', short: 'unknown', chip: 'Unknown', icon: 'status-unknown' }),
  Object.freeze({ key: 'invalid', label: 'Proven invalid', short: 'proven invalid', chip: 'Proven invalid', icon: 'circle-x' }),
  Object.freeze({ key: 'deleted', label: 'Deleted', short: 'deleted', chip: 'Deleted', icon: 'trash-2' }),
])

const STATUS_BY_KEY = new Map(STATUSES.map((status) => [status.key, status]))
// Higher means "look at this first" when a neighbourhood has to be cut.
const STATUS_RANK = Object.freeze({ fresh: 0, preserved: 1, unknown: 2, possible: 3, reverify: 4, invalid: 5, deleted: 6 })

export const APP_STATES = Object.freeze({
  empty: Object.freeze({ label: 'Empty', icon: 'folder-open', text: 'No snapshot is loaded.' }),
  loading: Object.freeze({ label: 'Loading', icon: 'loader-circle', text: 'Building the snapshot and its history.' }),
  failure: Object.freeze({ label: 'Failed', icon: 'file-x-2', text: 'The input could not be loaded.' }),
  partial: Object.freeze({ label: 'Partial', icon: 'circle-alert', text: 'Loaded, but the result is incomplete or truncated.' }),
  success: Object.freeze({ label: 'Ready', icon: 'circle-check', text: 'Loaded completely within the current limits.' }),
  recovered: Object.freeze({ label: 'Recovered', icon: 'refresh-cw', text: 'Loaded after an earlier failure.' }),
})

const REASON_TEXT = Object.freeze({
  proposedChange: 'A proposed change targets this node directly.',
  staleEdge: 'A direct input now has a different version from the one this node approved.',
  unknownVersionEdge: 'The approved or current version of a direct input is unknown.',
  unsatisfiedGroup: 'At least one of its dependency groups is no longer satisfied.',
  unresolvedCycle:
    'Its remaining support runs through a cycle. A cycle cannot justify itself, so it does not count as grounded.',
  incompleteCoverage:
    'The manifest is incomplete, and this node or one that it needs was not observed, so freshness cannot be certified.',
  deletedNode: 'This node itself was deleted.',
  deletedInput: 'A direct input was deleted.',
  deletedUpstream: 'A node further upstream was deleted.',
  danglingReference: 'A direct input is not declared in the manifest.',
  restoredNode: 'This node came back as a new incarnation.',
  restoredInput:
    'A direct input came back as a new incarnation. The earlier approval was given against the previous one.',
  restoredUpstream: 'A node further upstream came back as a new incarnation.',
  unresolvedLineage:
    'The dependencies of this node are not known, so it does not count as a source. Declare its dependencies, or declare that it has none.',
  regainedVisibility: 'A node whose version was unknown is observed again. That is not a new incarnation.',
  lostVisibility: 'The current version of a node can no longer be observed.',
  transitive: 'It is downstream of a changed node.',
})

const REASON_SHORT = Object.freeze({
  proposedChange: 'proposed change',
  staleEdge: 'stale input',
  unknownVersionEdge: 'unknown input version',
  unsatisfiedGroup: 'upstream needs review',
  unresolvedCycle: 'cycle cannot justify itself',
  incompleteCoverage: 'incomplete manifest',
  deletedNode: 'deleted',
  deletedInput: 'input deleted',
  deletedUpstream: 'upstream deleted',
  danglingReference: 'undeclared input',
  restoredNode: 'came back',
  restoredInput: 'input came back',
  restoredUpstream: 'upstream came back',
  unresolvedLineage: 'dependencies not known',
  regainedVisibility: 'visible again',
  lostVisibility: 'visibility lost',
  transitive: 'downstream of a change',
})

const EVIDENCE_TEXT = Object.freeze({
  observed: 'observed',
  unobserved: 'not observed',
  confirmedAbsent: 'removal confirmed independently',
})

// What a node states about itself (EG-14), in words and with its own icon.
export const EVIDENCE = Object.freeze({
  observed: Object.freeze({
    key: 'observed',
    label: 'Observed',
    icon: 'eye',
    text: 'The version and the full dependency list of this node were seen.',
  }),
  unobserved: Object.freeze({
    key: 'unobserved',
    label: 'Not observed',
    icon: 'eye-off',
    text: 'Nothing about this node was seen, not even whether it still exists. That is not a deletion.',
  }),
  confirmedAbsent: Object.freeze({
    key: 'confirmedAbsent',
    label: 'Removal confirmed',
    icon: 'check',
    text: 'The removal was confirmed by a source other than this manifest.',
  }),
  unstated: Object.freeze({
    key: 'unstated',
    label: 'No evidence stated',
    icon: null,
    text: 'The manifest is incomplete and says nothing about how this node is known.',
  }),
  unconfirmed: Object.freeze({
    key: 'unconfirmed',
    label: 'Removal not confirmed',
    icon: null,
    text: 'The manifest is incomplete, and nothing else confirms this removal.',
  }),
})

/** The evidence record of a node, or `null` when a complete manifest speaks for it. */
function evidenceOf(node, complete) {
  if (node.evidence !== undefined && node.evidence !== null) return EVIDENCE[node.evidence] ?? null
  if (complete) return null
  return node.state === 'deleted' ? EVIDENCE.unconfirmed : EVIDENCE.unstated
}

const TRUNCATION_TEXT = Object.freeze({
  maxRoots: 'more roots than maxRoots',
  maxDepth: 'a path is longer than maxDepth',
  maxPaths: 'maxPaths was reached',
  maxSteps: 'the search budget maxSteps ran out',
  consumerStopped: 'the consumer stopped reading',
})

const TRUNCATION_LIMIT = Object.freeze({ maxDepth: 'maxDepth', maxPaths: 'maxPaths', maxSteps: 'maxSteps' })

const DEFINITE_REASONS = new Set([
  'proposedChange',
  'staleEdge',
  'deletedNode',
  'deletedInput',
  'deletedUpstream',
  'unresolvedCycle',
  'restoredNode',
  'restoredInput',
])
const UNKNOWN_REASONS = new Set([
  'unknownVersionEdge',
  'incompleteCoverage',
  'lostVisibility',
  'danglingReference',
  'unresolvedLineage',
])

// ── Failures ─────────────────────────────────────────────────────────────────

export class DemoFailure extends Error {
  constructor(source, message) {
    super(message)
    this.name = 'DemoFailure'
    /** `library`: fixed text thrown by the library. `json`: not parseable. `demo`: a demo cap. */
    this.source = source
  }
}

/** Run a library call and tag whatever it throws as a library failure. */
function callLibrary(run) {
  try {
    return run()
  } catch (error) {
    if (error instanceof DemoFailure) throw error
    throw new DemoFailure('library', error instanceof Error ? error.message : 'error')
  }
}

export function describeFailure(error) {
  if (error instanceof DemoFailure && error.source === 'library') {
    return {
      source: 'library',
      title: 'The library rejected this input',
      message: error.message,
      detail:
        'This is the fixed error text of open-evidence-graph. It never contains your ids, scopes or version strings.',
    }
  }
  if (error instanceof DemoFailure && error.source === 'json') {
    return {
      source: 'json',
      title: 'This is not valid JSON',
      message: error.message,
      detail: 'The text could not be parsed, so it never reached the library.',
    }
  }
  if (error instanceof DemoFailure) {
    return {
      source: 'demo',
      title: "Outside this demo's limits",
      message: error.message,
      detail: 'The demo refuses inputs it could not render within its fixed caps.',
    }
  }
  return {
    source: 'demo',
    title: 'Unexpected error',
    message: 'unexpected error',
    detail: 'The demo failed in a way it does not recognise.',
  }
}

// ── Scenario builders ────────────────────────────────────────────────────────

const live = (id, version, groups = []) => ({ scope: SCOPE, id, version, groups })
const pin = ([id, consumedVersion]) => ({ id, consumedVersion })
const allOf = (...inputs) => ({ mode: 'all-of', inputs: inputs.map(pin) })
const anyOf = (...inputs) => ({ mode: 'any-of', inputs: inputs.map(pin) })
const update = (id, from, to) => ({ scope: SCOPE, id, from, to })
const remove = (id, from, tombstoneAt) =>
  tombstoneAt === undefined
    ? { scope: SCOPE, id, kind: 'delete', from }
    : { scope: SCOPE, id, kind: 'delete', from, tombstoneAt }
const snapshot = (nodes, extra = {}) => ({ scope: SCOPE, complete: true, lifecycle: true, ...extra, nodes })
const pad = (number, width) => String(number).padStart(width, '0')

function pipelineScenario() {
  return {
    baseline: snapshot([
      live('primary-feed', '1'),
      live('mirror-feed', '1'),
      live('fx-rates', '3'),
      live('legacy-export', '2'),
      live('clean-orders', '1', [anyOf(['primary-feed', '1'], ['mirror-feed', '1'])]),
      live('revenue-model', '1', [allOf(['clean-orders', '1'], ['fx-rates', '3'])]),
      live('audit-extract', '1', [allOf(['legacy-export', '2'])]),
      live('board-report', '1', [allOf(['revenue-model', '1'])]),
      live('compliance-pack', '1', [allOf(['audit-extract', '1'], ['revenue-model', '1'])]),
    ]),
    events: [
      { type: 'change', label: 'Primary feed retired', changes: [remove('primary-feed', '1', '2026-03-02')] },
      { type: 'change', label: 'FX rates refreshed', changes: [update('fx-rates', '3', '4')] },
      { type: 'change', label: 'Legacy export removed', changes: [remove('legacy-export', '2', '2026-03-09')] },
    ],
    defaults: { revision: 3, select: 'compliance-pack' },
  }
}

function restoreScenario() {
  return {
    baseline: snapshot([
      live('source-archive', '7'),
      live('signed-summary', '1', [allOf(['source-archive', '7'])]),
      live('release-notes', '1', [allOf(['signed-summary', '1'])]),
      live('vendor-feed', '2'),
      live('vendor-dashboard', '1', [allOf(['vendor-feed', '2'])]),
      live('changelog', '1'),
    ]),
    events: [
      {
        type: 'change',
        label: 'Retention job deletes the archive and the vendor feed',
        changes: [remove('source-archive', '7', '2026-04-01'), remove('vendor-feed', '2', '2026-04-01')],
      },
      {
        type: 'change',
        label: 'Archive restored from backup at the same version',
        changes: [{ scope: SCOPE, id: 'source-archive', kind: 'restore', to: '7' }],
      },
      {
        type: 'change',
        label: 'Something appears again under the vendor feed id',
        changes: [{ scope: SCOPE, id: 'vendor-feed', kind: 'reappear', to: '2' }],
      },
      { type: 'reverify', label: 'Summary re-verified against the restored archive', id: 'signed-summary' },
    ],
    defaults: { revision: 2, select: 'signed-summary' },
  }
}

function cycleScenario() {
  return {
    baseline: snapshot([
      live('seed-data', '1'),
      live('estimate-a', '1', [anyOf(['seed-data', '1'], ['estimate-b', '1'])]),
      live('estimate-b', '1', [allOf(['estimate-a', '1'])]),
      live('summary', '1', [allOf(['estimate-b', '1'])]),
      live('independent', '1'),
    ]),
    events: [
      { type: 'change', label: 'Seed data deleted', changes: [remove('seed-data', '1')] },
      { type: 'declare', label: 'Backup seed declared', nodes: [live('seed-backup', '1')] },
      {
        type: 'rewire',
        label: 'estimate-a rewired to the backup seed',
        id: 'estimate-a',
        groups: [anyOf(['seed-backup', '1'], ['estimate-b', '1'])],
      },
    ],
    defaults: { revision: 1, select: 'estimate-a' },
  }
}

function incompleteScenario() {
  return {
    baseline: snapshot(
      [
        live('sensor-feed', '5'),
        live('calibration', '2'),
        live('normalised', '1', [allOf(['sensor-feed', '5'], ['calibration', '2'])]),
        live('anomaly-report', '1', [allOf(['normalised', '1'], ['threshold-config', '1'])]),
      ],
      { complete: false, danglingReferences: 'report' },
    ),
    events: [
      {
        type: 'change',
        label: 'Sensor feed can no longer be observed',
        changes: [{ scope: SCOPE, id: 'sensor-feed', kind: 'loseVisibility', from: '5' }],
      },
      {
        type: 'change',
        label: 'Sensor feed observed again at the same version',
        changes: [{ scope: SCOPE, id: 'sensor-feed', kind: 'regainVisibility', to: '5' }],
      },
      { type: 'coverage', label: 'Manifest declared complete', complete: true },
      { type: 'declare', label: 'Threshold config declared', nodes: [live('threshold-config', '1')] },
    ],
    defaults: { revision: 1, select: 'normalised' },
  }
}

function correctionScenario() {
  return {
    baseline: snapshot([
      live('raw-events', '1'),
      live('geo-lookup', '2'),
      live('reference-data', '4'),
      live('dedupe', '1', [allOf(['raw-events', '1'])]),
      live('metrics', '1', [allOf(['dedupe', '1'], ['geo-lookup', '2'])]),
      live('billing', '1', [allOf(['metrics', '1'])]),
      live('invoice-template', '1', [allOf(['reference-data', '4'])]),
    ]),
    events: [
      { type: 'change', label: 'Raw events re-ingested', changes: [update('raw-events', '1', '2')] },
      { type: 'reverify', label: 'Dedupe re-verified', id: 'dedupe' },
      { type: 'change', label: 'Geo lookup reported deleted', changes: [remove('geo-lookup', '2')] },
    ],
    corrections: [
      {
        corrects: 1,
        replacement: {
          type: 'change',
          label: 'Reference data refreshed',
          changes: [update('reference-data', '4', '5')],
        },
        reason: 'The update was logged against the wrong source',
      },
      { corrects: 3, replacement: null, reason: 'False alarm: the lookup was never deleted' },
    ],
    defaults: { revision: 3, select: 'billing' },
  }
}

function evidenceScenario() {
  const seen = (node) => ({ ...node, evidence: 'observed' })
  return {
    baseline: snapshot(
      [
        live('old-ledger', '4'),
        { ...live('partner-feed', null), evidence: 'unobserved' },
        seen(live('mirror-feed', '1')),
        seen(live('tax-report', '1', [allOf(['old-ledger', '4'])])),
        seen(live('daily-dash', '1', [anyOf(['old-ledger', '4'], ['mirror-feed', '1'])])),
        seen(live('partner-view', '1', [allOf(['partner-feed', '1'])])),
        live('draft-note', '1', [allOf(['mirror-feed', '1'])]),
      ],
      { complete: false },
    ),
    events: [
      {
        type: 'change',
        label: 'The owner confirms that the old ledger was removed',
        changes: [{ ...remove('old-ledger', '4', '2026-05-04'), evidence: 'confirmedAbsent' }],
      },
      { type: 'coverage', label: 'The draft note was read in full', complete: false, evidence: [{ id: 'draft-note', evidence: 'observed' }] },
    ],
    defaults: { revision: 1, select: 'partner-view' },
  }
}

function lineageScenario() {
  const change = (label, ...changes) => ({ type: 'change', label, changes })
  return {
    baseline: snapshot([live('data', '1'), live('plot', '1', [allOf(['data', '1'])]), live('report', '1', [allOf(['plot', '1'])])]),
    events: [
      change('Plot deleted', remove('plot', '1')),
      change('Plot restored at the deleted version', { scope: SCOPE, id: 'plot', kind: 'restore', to: '1' }),
      change('Plot deleted again', remove('plot', '1')),
      change('Something appears again under the id of the plot', { scope: SCOPE, id: 'plot', kind: 'reappear', to: '1' }),
      { type: 'rewire', label: 'The dependencies of the plot declared', id: 'plot', groups: [allOf(['data', '1'])] },
    ],
    defaults: { revision: 4, select: 'plot' },
  }
}

const CHAIN_LENGTH = 20_000

function stressChainScenario() {
  const nodes = new Array(CHAIN_LENGTH)
  for (let i = 0; i < CHAIN_LENGTH; i++) {
    nodes[i] = live(`step-${pad(i, 5)}`, '1', i === 0 ? [] : [allOf([`step-${pad(i - 1, 5)}`, '1'])])
  }
  return {
    baseline: snapshot(nodes),
    events: [{ type: 'change', label: 'Head of the chain updated', changes: [update('step-00000', '1', '2')] }],
    defaults: { revision: 1, select: `step-${pad(CHAIN_LENGTH - 1, 5)}` },
  }
}

const FAN_LEAVES = 8_080
const LATTICE_LAYERS = 20
const LATTICE_WIDTH = 10

/** One hub, 8,080 direct consumers, and a 20 x 10 lattice of dense diamonds: 10,000 edges. */
function stressFanoutScenario() {
  const nodes = [live('hub', '1')]
  for (let i = 0; i < FAN_LEAVES; i++) nodes.push(live(`leaf-${pad(i, 4)}`, '1', [allOf(['hub', '1'])]))
  for (let layer = 0; layer < LATTICE_LAYERS; layer++) {
    for (let slot = 0; slot < LATTICE_WIDTH; slot++) {
      const inputs = []
      if (layer === 0) inputs.push(['hub', '1'])
      else for (let k = 0; k < LATTICE_WIDTH; k++) inputs.push([`mesh-${pad(layer - 1, 2)}-${k}`, '1'])
      nodes.push(live(`mesh-${pad(layer, 2)}-${slot}`, '1', [allOf(...inputs)]))
    }
  }
  const last = []
  for (let k = 0; k < LATTICE_WIDTH; k++) last.push([`mesh-${pad(LATTICE_LAYERS - 1, 2)}-${k}`, '1'])
  nodes.push(live('rollup', '1', [allOf(...last)]))
  return {
    baseline: snapshot(nodes),
    events: [{ type: 'change', label: 'Hub updated', changes: [update('hub', '1', '2')] }],
    defaults: { revision: 1, select: 'rollup' },
  }
}

export const SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'pipeline',
    group: 'Scenarios',
    title: 'Pipeline: deletion with a surviving alternative',
    summary:
      'A feed is deleted, but an any-of alternative keeps its consumer valid. A later deletion with no alternative proves two reports invalid.',
    build: pipelineScenario,
  }),
  Object.freeze({
    id: 'restore',
    group: 'Scenarios',
    title: 'Restore at the same version, then re-verify',
    summary:
      'A deleted source comes back with an identical version label. The approval is not reinstated until the consumer is re-verified.',
    build: restoreScenario,
  }),
  Object.freeze({
    id: 'cycle',
    group: 'Scenarios',
    title: 'Cycle that cannot justify itself',
    summary:
      'Two estimates depend on each other. Once the outside seed is deleted, the cycle is all that is left and it does not count as support.',
    build: cycleScenario,
  }),
  Object.freeze({
    id: 'incomplete',
    group: 'Scenarios',
    title: 'Incomplete manifest and lost visibility',
    summary:
      'The manifest is incomplete, a version becomes unobservable and an input is undeclared. Nothing is certified until coverage is complete.',
    build: incompleteScenario,
  }),
  Object.freeze({
    id: 'correction',
    group: 'Scenarios',
    title: 'Correction replay',
    summary:
      'Two recorded events turn out to be wrong. Corrections are appended, and every earlier revision can be read as recorded or as corrected.',
    build: correctionScenario,
  }),
  Object.freeze({
    id: 'stress-chain',
    group: 'Stress',
    title: 'Stress: deep chain (20,000 nodes)',
    summary: 'A single chain of 20,000 nodes. The graph, the list and every path search stay bounded.',
    build: stressChainScenario,
  }),
  Object.freeze({
    id: 'stress-fanout',
    group: 'Stress',
    title: 'Stress: wide fan-out (10,000 edges, dense diamonds)',
    summary:
      'One hub with 8,080 direct consumers and a lattice with far more paths than could ever be listed.',
    build: stressFanoutScenario,
  }),
])

/** Scenarios for evidence about single nodes (EG-14) and unresolved lineage (EG-14b). */
export const EVIDENCE_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'evidence',
    group: 'Evidence and lineage',
    title: 'Partial manifest with evidence per node',
    summary:
      'One part could not be read. A confirmed removal still proves one report invalid, and an observed alternative still certifies another.',
    build: evidenceScenario,
  }),
  Object.freeze({
    id: 'lineage',
    group: 'Evidence and lineage',
    title: 'A derived node that comes back',
    summary:
      'A plot is deleted and restored with its dependencies. When it reappears instead, its dependencies are not known until somebody declares them.',
    build: lineageScenario,
  }),
])

/** Everything the scenario picker and the `scenario` URL parameter accept. */
export const ALL_SCENARIOS = Object.freeze([...SCENARIOS, ...EVIDENCE_SCENARIOS])

export const DEFAULT_SCENARIO = 'pipeline'

export const PASTE_EXAMPLES = Object.freeze({
  valid: Object.freeze({
    label: 'Valid snapshot',
    text: JSON.stringify(
      {
        snapshot: snapshot([
          live('dataset', '2'),
          live('backup-dataset', '1'),
          live('chart', '1', [anyOf(['dataset', '1'], ['backup-dataset', '1'])]),
          live('report', '1', [allOf(['chart', '1'], ['dataset', '1'])]),
        ]),
      },
      null,
      2,
    ),
  }),
  'unresolved-edge': Object.freeze({
    label: 'Snapshot the library rejects',
    text: JSON.stringify(
      { scope: SCOPE, complete: true, nodes: [live('report', '1', [allOf(['missing-dataset', '1'])])] },
      null,
      2,
    ),
  }),
  'not-json': Object.freeze({
    label: 'Text that is not JSON',
    text: '{ "scope": "demo", "complete": true, "nodes": [ ',
  }),
})

// ── Sessions ─────────────────────────────────────────────────────────────────

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const PREVIEW_SUMMARY = 'An edited copy. The recorded history, the ledger and your files are not changed.'
/** Marks an exported copy, so that it never passes for recorded evidence when it is loaded again. */
export const PREVIEW_EXPORT_NOTE = 'Edited preview copy. Not a recorded snapshot.'
const HISTORY_FORMAT = 'open-evidence-graph/history@2'
const HISTORY_FORMAT_V1 = 'open-evidence-graph/history@1'

function sessionFrom(meta, ledger, replay, defaults) {
  const head = ledger.events.length
  if (head > HARD_CAPS.revisions) {
    throw new DemoFailure('demo', `history longer than the demo cap of ${HARD_CAPS.revisions} revisions`)
  }
  const first = callLibrary(() => lib.reconstructAsOf(ledger, 0))
  if (first.snapshot.nodes.length > HARD_CAPS.nodes) {
    throw new DemoFailure('demo', `snapshot larger than the demo cap of ${HARD_CAPS.nodes} nodes`)
  }
  return {
    id: meta.id,
    kind: meta.kind,
    title: meta.title,
    summary: meta.summary,
    shape: first.impact.shape,
    nodeCount: first.snapshot.nodes.length,
    ledger,
    head,
    replay,
    defaults: { revision: head, mode: 'recorded', select: null, proposed: [], ...defaults },
    points: new Map([['0|0', first]]),
    analyses: new Map(),
    flats: new Map(),
    comparisons: new Map(),
  }
}

function buildLedger(baseline, events, corrections) {
  if (isRecord(baseline) && Array.isArray(baseline.nodes) && baseline.nodes.length > HARD_CAPS.nodes) {
    throw new DemoFailure('demo', `snapshot larger than the demo cap of ${HARD_CAPS.nodes} nodes`)
  }
  return callLibrary(() => {
    let ledger = lib.createHistoryLedger(baseline)
    if (events.length > 0) ledger = lib.appendHistory(ledger, events)
    if (corrections === undefined || corrections.length === 0) return { ledger, replay: null }
    const replay = lib.replayCorrections(ledger, corrections)
    return { ledger: replay.ledger, replay }
  })
}

/** Build a session for a built-in scenario. Throws `DemoFailure` for an unknown id. */
export function createSession(scenarioId) {
  const scenario = ALL_SCENARIOS.find((entry) => entry.id === scenarioId)
  if (scenario === undefined) throw new DemoFailure('demo', 'unknown scenario')
  const built = scenario.build()
  const { ledger, replay } = buildLedger(built.baseline, built.events, built.corrections)
  return sessionFrom({ id: scenario.id, kind: 'scenario', title: scenario.title, summary: scenario.summary }, ledger, replay, built.defaults)
}

/**
 * Build a session for one snapshot that is not in any history: the edited copy
 * of the preview. Throws `DemoFailure` when the library refuses the snapshot.
 */
export function createPreviewSession(copy, title) {
  const { ledger } = buildLedger(copy, [], undefined)
  return sessionFrom({ id: 'preview', kind: 'preview', title, summary: PREVIEW_SUMMARY }, ledger, null, {})
}

/** The snapshot a view shows, in the alternatives shape, with its what-if changes applied. */
export function shownSnapshot(session, rawState) {
  const state = normalizeState(session, rawState)
  const { alt } = analyze(session, state.revision, state.mode, [])
  return state.proposed.length === 0 ? alt : callLibrary(() => lib.applyChanges(alt, state.proposed))
}

/** `[id, status key]` for every node of the first (only) revision of a preview session. */
export function previewStatuses(session) {
  const an = analyze(session, 0, 'recorded', [])
  return an.nodes.map((node, i) => [node.id, an.status[i]])
}

/**
 * Build a session from pasted text. Accepts a snapshot in any of the three
 * shapes, `{ snapshot, events?, changes? }`, or a history ledger.
 */
export function createSessionFromText(text) {
  if (typeof text !== 'string') throw new DemoFailure('json', 'empty input')
  // The size check comes first, so an oversized input is never scanned or parsed.
  if (text.length > HARD_CAPS.pasteBytes) {
    throw new DemoFailure('demo', `input larger than the demo cap of ${HARD_CAPS.pasteBytes} characters`)
  }
  if (text.trim() === '') throw new DemoFailure('json', 'empty input')
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new DemoFailure('json', 'invalid JSON')
  }
  const meta = { id: 'pasted', kind: 'pasted', title: 'Pasted snapshot', summary: 'Loaded from pasted JSON.' }

  if (isRecord(value) && (value.format === HISTORY_FORMAT || value.format === HISTORY_FORMAT_V1)) {
    if (Array.isArray(value.events) && value.events.length > HARD_CAPS.revisions) {
      throw new DemoFailure('demo', `history longer than the demo cap of ${HARD_CAPS.revisions} revisions`)
    }
    // A ledger that 0.2 recorded is migrated on load: its recorded answers stay,
    // and one appended event marks where the current rules start.
    const legacy = value.format === HISTORY_FORMAT_V1 && Array.isArray(value.events)
    if (legacy) value = callLibrary(() => lib.migrateHistoryLedger(value))
    // Reconstructing the baseline and the head makes the library validate the
    // ledger. The full replay check stays behind the "Verify ledger" button.
    const head = callLibrary(() => {
      lib.reconstructAsOf(value, 0)
      if (!Array.isArray(value.events)) throw new Error('invalid ledger')
      lib.reconstructAsOf(value, value.events.length)
      return value.events.length
    })
    const title = legacy ? 'Pasted history ledger, migrated from 0.2' : 'Pasted history ledger'
    return sessionFrom({ ...meta, title }, value, null, { revision: head })
  }

  const wrapped = isRecord(value) && Object.hasOwn(value, 'snapshot')
  if (wrapped && value.note === PREVIEW_EXPORT_NOTE) {
    meta.title = 'Pasted copy from an edited preview'
    meta.summary = 'Somebody edited this copy by hand in the preview. It was never recorded as evidence.'
  }
  const baseline = wrapped ? value.snapshot : value
  const events = wrapped && value.events !== undefined ? value.events : []
  const proposed = wrapped && value.changes !== undefined ? value.changes : []
  if (!Array.isArray(events) || !Array.isArray(proposed)) throw new DemoFailure('library', 'invalid graph')
  if (events.length > HARD_CAPS.revisions) {
    throw new DemoFailure('demo', `history longer than the demo cap of ${HARD_CAPS.revisions} revisions`)
  }
  if (proposed.length > HARD_CAPS.proposedChanges) {
    throw new DemoFailure('demo', `more than ${HARD_CAPS.proposedChanges} proposed changes`)
  }
  const { ledger } = buildLedger(baseline, events, undefined)
  const session = sessionFrom(meta, ledger, null, { proposed })
  // Surface a rejected snapshot or change now, as a load failure.
  analyze(session, session.head, 'recorded', proposed)
  return session
}

// ── Snapshot adapters ────────────────────────────────────────────────────────

function asGroups(inputs, shape) {
  if (inputs.length === 0) return []
  return [{ mode: 'all-of', inputs: shape === 'standard' ? inputs.map((id) => ({ id })) : inputs }]
}

/**
 * Read any snapshot shape as an alternatives snapshot. A versioned node's
 * inputs become one all-of group. A standard node's inputs carry no approved
 * version, so they become all-of inputs with an unknown consumed version.
 */
export function toAlternatives(source, shape) {
  if (shape === 'alternatives') return source.lifecycle === true ? source : { ...source, lifecycle: true }
  const nodes = new Array(source.nodes.length)
  for (let i = 0; i < source.nodes.length; i++) {
    const { inputs, formerInputs, ...rest } = source.nodes[i]
    if (rest.state !== 'deleted') nodes[i] = { ...rest, groups: asGroups(inputs, shape) }
    // What a tombstone remembers has to be in the shape of the snapshot too.
    else nodes[i] = formerInputs === undefined ? rest : { ...rest, formerGroups: asGroups(formerInputs, shape) }
  }
  return { ...source, lifecycle: true, nodes }
}

const UNKNOWN_VERSION = 'unknown'

/**
 * Flatten an alternatives snapshot to the standard shape `explainImpact`
 * takes: every group input becomes a plain edge. Path enumeration ignores
 * versions, so a node whose version is unknown gets a placeholder label.
 */
export function flattenSnapshot(alt) {
  const nodes = new Array(alt.nodes.length)
  for (let i = 0; i < alt.nodes.length; i++) {
    const node = alt.nodes[i]
    if (node.state === 'deleted') {
      // A path never follows what a tombstone remembers.
      const { groups, inputs, formerInputs, formerGroups, ...tombstone } = node
      nodes[i] = tombstone
      continue
    }
    const seen = new Set()
    const inputs = []
    for (const group of node.groups) {
      for (const input of group.inputs) {
        if (!seen.has(input.id)) {
          seen.add(input.id)
          inputs.push(input.id)
        }
      }
    }
    // Evidence about a live node says nothing about a path, and `unobserved`
    // would contradict the placeholder version.
    const { groups, version, evidence, ...rest } = node
    nodes[i] = { ...rest, version: typeof version === 'string' ? version : UNKNOWN_VERSION, inputs }
  }
  const { nodes: ignored, ...graph } = alt
  return { ...graph, lifecycle: true, nodes }
}

// ── Analysis (one library evaluation per revision / view / what-if) ──────────

function remember(cache, key, limit, make) {
  if (cache.has(key)) {
    const hit = cache.get(key)
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const value = make()
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value)
  return value
}

const knownAtFor = (session, revision, mode) => (mode === 'corrected' ? session.head : revision)

function pointAt(session, revision, knownAt) {
  return remember(session.points, `${revision}|${knownAt}`, 6, () =>
    callLibrary(() => lib.reconstructAsOf(session.ledger, revision, { knownAt })),
  )
}

function classify(node, id, an) {
  if (node.state === 'deleted') return 'deleted'
  if (an.proven.has(id)) return 'invalid'
  const entry = an.affected.get(id)
  if (entry !== undefined) {
    if (entry.approvalInvalidated === true) return 'reverify'
    let definite = false
    let unknown = false
    for (const reason of entry.reasons) {
      if (reason === 'restoredNode' || reason === 'restoredInput') return 'reverify'
      if (DEFINITE_REASONS.has(reason)) definite = true
      else if (UNKNOWN_REASONS.has(reason)) unknown = true
    }
    return unknown && !definite ? 'unknown' : 'possible'
  }
  if (an.uncertified.has(id)) return 'unknown'
  if (an.preserved.has(id)) return 'preserved'
  if (an.fresh.has(id)) return 'fresh'
  return 'unknown'
}

function analyze(session, revision, mode, proposed) {
  const knownAt = knownAtFor(session, revision, mode)
  const key = `${revision}|${knownAt}|${JSON.stringify(proposed)}`
  return remember(session.analyses, key, 4, () => {
    const point = pointAt(session, revision, knownAt)
    const alt = toAlternatives(point.snapshot, point.impact.shape)
    const evaluation = callLibrary(() => lib.evaluateAlternatives(alt, proposed))
    const nodes = alt.nodes
    const total = nodes.length

    const indexOf = new Map()
    for (let i = 0; i < total; i++) indexOf.set(nodes[i].id, i)

    const inputs = new Array(total)
    const consumers = new Array(total)
    for (let i = 0; i < total; i++) consumers[i] = []
    for (let i = 0; i < total; i++) {
      const node = nodes[i]
      const list = []
      if (node.state !== 'deleted') {
        const seen = new Set()
        for (const group of node.groups) {
          for (const input of group.inputs) {
            const j = indexOf.get(input.id)
            if (j === undefined || seen.has(j)) continue
            seen.add(j)
            list.push(j)
            consumers[j].push(i)
          }
        }
      }
      inputs[i] = list
    }

    const edgeNotes = new Map()
    const note = (edges) => {
      if (!Array.isArray(edges)) return
      for (const edge of edges) {
        let byFrom = edgeNotes.get(edge.to)
        if (byFrom === undefined) edgeNotes.set(edge.to, (byFrom = new Map()))
        byFrom.set(edge.from, edge)
      }
    }
    note(evaluation.staleEdges)
    note(evaluation.unknownVersionEdges)
    note(evaluation.deletedInputEdges)
    note(evaluation.danglingReferences)
    note(evaluation.restoredInputEdges)

    const an = {
      revision,
      knownAt,
      mode,
      preview: session.kind === 'preview',
      proposed,
      point,
      alt,
      evaluation,
      nodes,
      count: total,
      indexOf,
      inputs,
      consumers,
      edgeNotes,
      affected: new Map(evaluation.affected.map((entry) => [entry.id, entry])),
      proven: new Set(evaluation.provenInvalidNodes ?? []),
      uncertified: new Set(evaluation.uncertifiedNodes ?? []),
      preserved: new Map(evaluation.preserved.map((entry) => [entry.id, entry])),
      fresh: new Set(evaluation.fresh),
      grounding: new Map((evaluation.grounding ?? []).map((step) => [step.id, step])),
      tombstones: new Map((evaluation.tombstones ?? []).map((record) => [record.id, record])),
      status: new Array(total),
      counts: {},
    }
    for (const status of STATUSES) an.counts[status.key] = 0
    for (let i = 0; i < total; i++) {
      const status = classify(nodes[i], nodes[i].id, an)
      an.status[i] = status
      an.counts[status] += 1
    }
    return an
  })
}

// ── State ────────────────────────────────────────────────────────────────────

const toInt = (value) => {
  if (Number.isInteger(value)) return value
  return typeof value === 'string' && /^\d{1,7}$/.test(value) ? Number(value) : null
}
const clampInt = (value, min, max, fallback) => {
  const number = toInt(value)
  return number === null ? fallback : Math.min(max, Math.max(min, number))
}

/** Fill in defaults and clamp everything to its bounds. Never throws. */
export function normalizeState(session, raw = {}) {
  const input = isRecord(raw) ? raw : {}
  const head = session.head
  const revision = clampInt(input.revision, 0, head, clampInt(session.defaults.revision, 0, head, head))
  const mode = input.mode === 'corrected' || input.mode === 'recorded' ? input.mode : session.defaults.mode
  const select =
    typeof input.select === 'string' ? input.select : input.select === null ? null : session.defaults.select
  const filter = typeof input.filter === 'string' && STATUS_BY_KEY.has(input.filter) ? input.filter : null
  const query = typeof input.query === 'string' ? input.query.slice(0, HARD_CAPS.queryLength) : ''
  const proposed = Array.isArray(input.proposed)
    ? input.proposed.slice(0, HARD_CAPS.proposedChanges)
    : session.defaults.proposed
  const compareTo = clampInt(input.compareTo, 0, head, revision)
  const compareFrom = clampInt(input.compareFrom, 0, head, Math.max(0, compareTo - 1))
  return {
    revision,
    mode,
    select,
    filter,
    query,
    /** `null` means: open the page that holds the selected node. */
    page: clampInt(input.page, 0, Number.MAX_SAFE_INTEGER, null),
    limits: clampLimits(input.limits),
    columns: clampInt(input.columns, 1, HARD_CAPS.columns, 6),
    /** Comparing two revisions costs two reconstructions, so large snapshots do it on request. */
    compare: typeof input.compare === 'boolean' ? input.compare : session.nodeCount <= HARD_CAPS.eagerCompareNodes,
    proposed,
    compareFrom,
    compareTo,
  }
}

// ── Text helpers ─────────────────────────────────────────────────────────────

const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const count = (number, singular, plural = `${singular}s`) =>
  `${number.toLocaleString('en-US')} ${number === 1 ? singular : plural}`
const whereText = (an) => (an.preview ? 'in the edited copy' : `at revision ${an.revision}`)
const versionText = (version) => (typeof version === 'string' ? `v${version}` : 'unknown version')

export function describeChange(change) {
  const id = clip(String(change.id), 48)
  switch (change.kind) {
    case 'delete':
      return `delete ${id} (was ${versionText(change.from)})`
    case 'restore':
      return `restore ${id} at ${versionText(change.to)}`
    case 'reappear':
      return `${id} reappears at ${versionText(change.to)}`
    case 'regainVisibility':
      return `${id} is observed again at ${versionText(change.to)}`
    case 'loseVisibility':
      return `${id} can no longer be observed (was ${versionText(change.from)})`
    default:
      return `update ${id} ${versionText(change.from)} → ${versionText(change.to)}`
  }
}

function describeEvent(event) {
  switch (event.type) {
    case 'change': {
      const shown = event.changes.slice(0, 3).map(describeChange)
      const more = event.changes.length - shown.length
      return more > 0 ? `${shown.join('; ')}; +${more} more` : shown.join('; ')
    }
    case 'reverify':
      return `re-verify ${clip(String(event.id), 48)} against its current inputs`
    case 'declare': {
      const ids = event.nodes.slice(0, 3).map((node) => clip(String(node.id), 32))
      const more = event.nodes.length - ids.length
      return `declare ${ids.join(', ')}${more > 0 ? ` +${more} more` : ''}`
    }
    case 'rewire':
      return `rewire the dependencies of ${clip(String(event.id), 48)}`
    case 'coverage':
      if (!Array.isArray(event.evidence) || event.evidence.length === 0) {
        return event.complete ? 'manifest declared complete' : 'manifest declared incomplete'
      }
      return `manifest ${event.complete ? 'complete' : 'incomplete'}, evidence recorded for ${count(event.evidence.length, 'node')}`
    case 'migration':
      return 'ledger migrated from version 0.2'
    case 'correction':
      return event.replacement === null
        ? `correction: void revision ${event.corrects}`
        : `correction: replace revision ${event.corrects} with “${describeEvent(event.replacement)}”`
    default:
      return 'event'
  }
}

/** Keep the two ends of a long path and say how many steps are hidden. */
function elide(steps, keepHead = 3, keepTail = 4) {
  if (steps.length <= keepHead + keepTail + 1) return { head: steps, hidden: 0, tail: [] }
  return {
    head: steps.slice(0, keepHead),
    hidden: steps.length - keepHead - keepTail,
    tail: steps.slice(steps.length - keepTail),
  }
}

// ── List ─────────────────────────────────────────────────────────────────────

function rowNote(an, index) {
  const node = an.nodes[index]
  const status = an.status[index]
  if (status === 'deleted') {
    return typeof node.deletedFromVersion === 'string' ? `was v${node.deletedFromVersion}` : 'last version unknown'
  }
  const entry = an.affected.get(node.id)
  if (entry !== undefined && entry.reasons.length > 0) {
    return REASON_SHORT[entry.reasons[0]] ?? 'needs review'
  }
  if (status === 'preserved') return 'an alternative still holds'
  if (status === 'unknown') return an.evaluation.complete ? 'not certified' : 'incomplete manifest'
  if (Number.isInteger(node.generation) && node.generation > 0) {
    return `${node.restoration === 'reappear' ? 'reappeared' : 'restored'} · generation ${node.generation}`
  }
  return ''
}

function rowOf(an, index, selectedIndex) {
  const node = an.nodes[index]
  const status = STATUS_BY_KEY.get(an.status[index])
  return {
    id: node.id,
    index,
    status: status.key,
    statusLabel: status.label,
    icon: status.icon,
    version: node.state === 'deleted' ? 'deleted' : versionText(node.version),
    note: rowNote(an, index),
    evidence: evidenceOf(node, an.evaluation.complete),
    selected: index === selectedIndex,
  }
}

function buildList(an, state, selectedIndex) {
  const query = state.query.toLowerCase()
  const matches = []
  for (let i = 0; i < an.count; i++) {
    if (state.filter !== null && an.status[i] !== state.filter) continue
    if (query !== '' && !an.nodes[i].id.toLowerCase().includes(query)) continue
    matches.push(i)
  }
  const pageSize = state.limits.pageSize
  const pages = Math.max(1, Math.ceil(matches.length / pageSize))
  let page = state.page
  if (page === null) {
    // Follow the selection: open the page that holds it.
    const position = selectedIndex === -1 ? -1 : matches.indexOf(selectedIndex)
    page = position === -1 ? 0 : Math.floor(position / pageSize)
  }
  page = Math.min(pages - 1, Math.max(0, page))
  const start = page * pageSize
  const end = Math.min(matches.length, start + pageSize)
  const rows = []
  for (let k = start; k < end; k++) rows.push(rowOf(an, matches[k], selectedIndex))
  const cut = matches.length > rows.length
  const filtered = matches.length !== an.count
  let rangeText
  if (matches.length === 0) {
    rangeText = filtered ? `No node matches the filter (${count(an.count, 'node')} in total).` : 'This snapshot has no nodes.'
  } else if (cut) {
    rangeText =
      `Showing ${(start + 1).toLocaleString('en-US')}–${end.toLocaleString('en-US')} of ${count(matches.length, filtered ? 'matching node' : 'node')}; ` +
      `reason: page size ${pageSize} (hard cap ${LIMITS.pageSize.hard}).`
  } else {
    rangeText = `Showing all ${count(matches.length, filtered ? 'matching node' : 'node')}.`
  }
  return {
    total: an.count,
    matching: matches.length,
    filtered,
    page,
    pages,
    pageSize,
    start,
    end,
    rows,
    truncated: cut,
    rangeText,
    selectedOnPage: rows.some((row) => row.selected),
    selectedMatches: selectedIndex !== -1 && matches.includes(selectedIndex),
  }
}

// ── Graph: bounded neighbourhood and iterative layered layout ────────────────

export const GRAPH_METRICS = Object.freeze({ nodeWidth: 132, nodeHeight: 44, columnWidth: 156, rowHeight: 58, bandGap: 44, padding: 18 })

function defaultFocus(an) {
  for (const entry of an.evaluation.affected) {
    if (entry.via === null) return an.indexOf.get(entry.id) ?? 0
  }
  return 0
}

/**
 * Breadth-first neighbourhood of `focus`, cut by a node cap and a per-node
 * neighbour cap. When the neighbourhood is exhausted below the cap, the
 * remaining nodes are added in declaration order, so a small snapshot is
 * always drawn whole.
 */
function chooseDrawn(an, focus, limits) {
  const order = [focus]
  const seen = new Set(order)
  const follow = (neighbours) => {
    // Nodes that need attention first, then declaration order.
    const ranked =
      neighbours.length <= 1
        ? neighbours
        : [...neighbours].sort((a, b) => STATUS_RANK[an.status[b]] - STATUS_RANK[an.status[a]] || a - b)
    let taken = 0
    for (const next of ranked) {
      if (taken >= limits.fanout || order.length >= limits.drawNodes) return
      if (seen.has(next)) continue
      seen.add(next)
      order.push(next)
      taken += 1
    }
  }
  let head = 0
  let nextSeed = 0
  while (order.length < limits.drawNodes) {
    if (head < order.length) {
      follow(an.inputs[order[head]])
      follow(an.consumers[order[head]])
      head += 1
      continue
    }
    while (nextSeed < an.count && seen.has(nextSeed)) nextSeed += 1
    if (nextSeed === an.count) break
    seen.add(nextSeed)
    order.push(nextSeed)
  }
  // Links from a drawn node to a node that is not drawn.
  let foldedLinks = 0
  for (const index of order) {
    for (const input of an.inputs[index]) if (!seen.has(input)) foldedLinks += 1
    for (const consumer of an.consumers[index]) if (!seen.has(consumer)) foldedLinks += 1
  }
  return { drawn: order.sort((a, b) => a - b), seen, foldedLinks }
}

function layoutGraph(an, ids, columns) {
  const size = ids.length
  const local = new Map()
  for (let k = 0; k < size; k++) local.set(ids[k], k)

  // Edges u -> v mean "v consumes u". Declaration order keeps this stable.
  const out = Array.from({ length: size }, () => [])
  const edges = []
  for (let v = 0; v < size; v++) {
    for (const input of an.inputs[ids[v]]) {
      const u = local.get(input)
      if (u === undefined) continue
      out[u].push(edges.length)
      edges.push({ u, v, back: false })
    }
  }

  // Iterative depth-first search marks the edges that close a cycle.
  const colour = new Uint8Array(size)
  for (let root = 0; root < size; root++) {
    if (colour[root] !== 0) continue
    const stack = [[root, 0]]
    colour[root] = 1
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const [u, at] = frame
      if (at === out[u].length) {
        colour[u] = 2
        stack.pop()
        continue
      }
      frame[1] = at + 1
      const edge = edges[out[u][at]]
      if (colour[edge.v] === 1) edge.back = true
      else if (colour[edge.v] === 0) {
        colour[edge.v] = 1
        stack.push([edge.v, 0])
      }
    }
  }

  // Longest-path layering over the remaining acyclic edges.
  const indegree = new Int32Array(size)
  for (const edge of edges) if (!edge.back) indegree[edge.v] += 1
  const layer = new Int32Array(size)
  const queue = []
  for (let k = 0; k < size; k++) if (indegree[k] === 0) queue.push(k)
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head]
    for (const edgeIndex of out[u]) {
      const edge = edges[edgeIndex]
      if (edge.back) continue
      if (layer[edge.v] < layer[u] + 1) layer[edge.v] = layer[u] + 1
      indegree[edge.v] -= 1
      if (indegree[edge.v] === 0) queue.push(edge.v)
    }
  }

  // Row order inside a layer: mean row of the inputs, then declaration order.
  let layerCount = 0
  for (let k = 0; k < size; k++) if (layer[k] + 1 > layerCount) layerCount = layer[k] + 1
  const members = Array.from({ length: layerCount }, () => [])
  for (let k = 0; k < size; k++) members[layer[k]].push(k)
  const row = new Int32Array(size)
  const weightSum = new Float64Array(size)
  const weightCount = new Int32Array(size)
  for (let l = 0; l < layerCount; l++) {
    const list = members[l]
    if (l > 0) {
      const mean = (k) => (weightCount[k] === 0 ? Number.MAX_SAFE_INTEGER : weightSum[k] / weightCount[k])
      list.sort((a, b) => mean(a) - mean(b) || a - b)
    }
    for (let r = 0; r < list.length; r++) {
      row[list[r]] = r
      for (const edgeIndex of out[list[r]]) {
        const edge = edges[edgeIndex]
        if (edge.back) continue
        weightSum[edge.v] += r
        weightCount[edge.v] += 1
      }
    }
  }

  // Layers wrap into bands of `columns`, so a deep chain never needs a wide canvas.
  const { nodeWidth, nodeHeight, columnWidth, rowHeight, bandGap, padding } = GRAPH_METRICS
  const bandCount = Math.ceil(layerCount / columns)
  const bandRows = new Int32Array(bandCount)
  for (let l = 0; l < layerCount; l++) {
    const band = Math.floor(l / columns)
    if (members[l].length > bandRows[band]) bandRows[band] = members[l].length
  }
  const bandTop = new Int32Array(bandCount)
  let cursor = padding
  for (let b = 0; b < bandCount; b++) {
    bandTop[b] = cursor
    cursor += bandRows[b] * rowHeight - (rowHeight - nodeHeight) + bandGap
  }
  const height = size === 0 ? 0 : cursor - bandGap + padding
  const usedColumns = Math.min(columns, layerCount)
  const width = size === 0 ? 0 : padding * 2 + usedColumns * columnWidth - (columnWidth - nodeWidth)

  const x = new Int32Array(size)
  const y = new Int32Array(size)
  const band = new Int32Array(size)
  for (let k = 0; k < size; k++) {
    const l = layer[k]
    const b = Math.floor(l / columns)
    band[k] = b
    x[k] = padding + (l % columns) * columnWidth
    const slack = (bandRows[b] - members[l].length) * rowHeight
    y[k] = bandTop[b] + Math.round(slack / 2) + row[k] * rowHeight
  }

  const half = nodeHeight / 2
  const paths = edges.map((edge) => {
    const sx = x[edge.u] + nodeWidth
    const sy = y[edge.u] + half
    const tx = x[edge.v]
    const ty = y[edge.v] + half
    if (band[edge.u] === band[edge.v] && tx > sx) {
      const mid = Math.round((sx + tx) / 2)
      return { d: `M${sx} ${sy}C${mid} ${sy} ${mid} ${ty} ${tx} ${ty}`, wrapped: false }
    }
    // Wrapped or backward edge: route through the gap between bands.
    const lower = Math.max(band[edge.u], band[edge.v])
    const gutter =
      band[edge.v] > band[edge.u]
        ? bandTop[lower] - bandGap / 2
        : bandTop[band[edge.u]] + bandRows[band[edge.u]] * rowHeight - (rowHeight - nodeHeight) + bandGap / 2 - 6
    return { d: `M${sx} ${sy}H${sx + 12}V${gutter}H${tx - 12}V${ty}H${tx}`, wrapped: true }
  })

  return { local, edges, paths, layer, row, members, x, y, width, height, layerCount, bandCount }
}

function buildGraph(an, state, selectedIndex, chainIds) {
  if (an.count === 0) {
    return { empty: true, nodes: [], edges: [], width: 0, height: 0, drawn: 0, total: 0, truncated: false, focus: null, summary: 'No nodes to draw.', truncationText: '' }
  }
  const focus = selectedIndex === -1 ? defaultFocus(an) : selectedIndex
  const { drawn, seen, foldedLinks } = chooseDrawn(an, focus, state.limits)
  const layout = layoutGraph(an, drawn, state.columns)
  const { nodeWidth, nodeHeight } = GRAPH_METRICS

  const onChain = new Set()
  for (let k = 1; k < chainIds.length; k++) onChain.add(`${chainIds[k - 1]}\u0000${chainIds[k]}`)

  const nodes = drawn.map((index, k) => {
    const node = an.nodes[index]
    const status = STATUS_BY_KEY.get(an.status[index])
    let hiddenInputs = 0
    for (const input of an.inputs[index]) if (!seen.has(input)) hiddenInputs += 1
    let hiddenConsumers = 0
    for (const consumer of an.consumers[index]) if (!seen.has(consumer)) hiddenConsumers += 1
    const list = layout.members[layout.layer[k]]
    const at = layout.row[k]
    return {
      id: node.id,
      index,
      label: clip(node.id, 14),
      status: status.key,
      statusLabel: status.label,
      statusShort: status.short,
      icon: status.icon,
      x: layout.x[k],
      y: layout.y[k],
      width: nodeWidth,
      height: nodeHeight,
      selected: index === selectedIndex,
      focus: index === focus,
      hiddenInputs,
      hiddenConsumers,
      evidence: evidenceOf(node, an.evaluation.complete),
      unresolvedLineage: node.lineage === 'unresolved',
      nav: {
        up: at > 0 ? an.nodes[drawn[list[at - 1]]].id : null,
        down: at + 1 < list.length ? an.nodes[drawn[list[at + 1]]].id : null,
        left: null,
        right: null,
      },
    }
  })
  const edges = layout.edges.map((edge, e) => {
    const from = nodes[edge.u]
    const to = nodes[edge.v]
    if (to.nav.left === null) to.nav.left = from.id
    if (from.nav.right === null) from.nav.right = to.id
    const noted = an.edgeNotes.get(to.id)?.get(from.id)
    return {
      from: from.id,
      to: to.id,
      d: layout.paths[e].d,
      wrapped: layout.paths[e].wrapped,
      back: edge.back,
      kind: noted === undefined ? 'ok' : noted.status,
      onChain: onChain.has(`${from.id}\u0000${to.id}`),
    }
  })

  const truncated = drawn.length < an.count
  const focusId = an.nodes[focus].id
  const reasons = [`draw limit ${state.limits.drawNodes} (hard cap ${LIMITS.drawNodes.hard})`]
  if (foldedLinks > 0) {
    reasons.push(`${count(foldedLinks, 'link leads', 'links lead')} to nodes that are not drawn`)
  }
  return {
    empty: false,
    nodes,
    edges,
    width: layout.width,
    height: layout.height,
    drawn: drawn.length,
    total: an.count,
    truncated,
    foldedLinks,
    canRaise: truncated && state.limits.drawNodes < LIMITS.drawNodes.hard,
    focus: focusId,
    summary: `Dependency graph. ${count(drawn.length, 'node')} of ${an.count.toLocaleString('en-US')} drawn, centred on ${clip(focusId, 48)}. Arrows run from an input to the node that consumes it.`,
    truncationText: truncated
      ? `Showing ${drawn.length.toLocaleString('en-US')} of ${count(an.count, 'node')}, centred on ${clip(focusId, 48)}; reason: ${reasons.join('; ')}.`
      : '',
  }
}

// ── Explanation ("Why affected?") ────────────────────────────────────────────

const ASSESSMENT_TEXT = Object.freeze({
  deleted:
    'Deleted. This node existed and was removed; it stays in the snapshot as a tombstone. A tombstone has no current version and is never fresh.',
  invalid:
    'Proven invalid. Every declared way of supporting this node needs a node that is confirmed absent. This is the only finding the library reports as proven, and it is a statement about missing prerequisites, not about content.',
  possible:
    'Possible impact. A static check found a reason to review this node. Nothing is proven: a version or reachability check never proves that the content is wrong.',
  reverify:
    'Approval invalidated. An input came back as a new incarnation. Even when the version label is identical, the earlier approval is not reinstated until this node is re-verified.',
  unknown:
    'Unknown. The library can neither certify this node as fresh nor name a definite change. Missing coverage or a missing version never proves freshness.',
  preserved:
    'Preserved. One of its inputs was disturbed, but a declared any-of alternative is still fresh and grounded, so this node needs no review.',
  fresh:
    'Fresh. Every dependency group is satisfied at the approved versions, and the support is grounded in nodes that have no dependencies.',
})

function effectiveEvent(session, an, revision) {
  if (revision < 1) return null
  const event = session.ledger.events[revision - 1]
  let effective = event
  for (const applied of an.point.appliedCorrections) {
    if (applied.corrects !== revision) continue
    effective = applied.voided ? null : session.ledger.events[applied.revision - 1].replacement
  }
  return effective
}

/** Decide which (snapshot, changes) pair the witness search runs on. */
function witnessBasis(session, an) {
  if (an.proposed.length > 0) {
    return {
      kind: 'proposed',
      key: `at|${an.revision}|${an.knownAt}`,
      alt: an.alt,
      changes: an.proposed,
      text: `the ${count(an.proposed.length, 'what-if change')} proposed on revision ${an.revision}`,
    }
  }
  const event = effectiveEvent(session, an, an.revision)
  if (event !== null && event.type === 'change') {
    const before = pointAt(session, an.revision - 1, an.knownAt)
    return {
      kind: 'recordedChange',
      key: `at|${an.revision - 1}|${an.knownAt}`,
      alt: toAlternatives(before.snapshot, before.impact.shape),
      changes: event.changes,
      text: `the change recorded at revision ${an.revision}, evaluated against revision ${an.revision - 1}`,
    }
  }
  return {
    kind: 'snapshot',
    key: `at|${an.revision}|${an.knownAt}`,
    alt: an.alt,
    changes: [],
    text: an.preview ? 'the tombstones present in the edited copy' : `the tombstones present at revision ${an.revision}`,
  }
}

function buildWitnesses(session, an, state, id) {
  let basis = witnessBasis(session, an)
  const options = {
    targets: [id],
    maxPaths: state.limits.maxPaths,
    maxDepth: state.limits.maxDepth,
    maxSteps: state.limits.maxSteps,
  }
  const run = (from) => {
    const flat = remember(session.flats, from.key, 3, () => flattenSnapshot(from.alt))
    return lib.explainImpact(flat, from.changes, options)
  }
  let result
  try {
    try {
      result = run(basis)
    } catch (error) {
      // Some changes (visibility changes, for one) have no meaning in the
      // standard shape. Fall back to the tombstones of this revision.
      if (basis.kind === 'snapshot') throw error
      basis = {
        kind: 'snapshot',
        key: `at|${an.revision}|${an.knownAt}`,
        alt: an.alt,
        changes: [],
        text: `the tombstones present at revision ${an.revision} (the standard shape cannot express the ${basis.kind === 'proposed' ? 'proposed' : 'recorded'} change)`,
      }
      result = run(basis)
    }
  } catch (error) {
    return {
      available: false,
      basis: basis.kind,
      basisText: basis.text,
      error: error instanceof Error ? error.message : 'error',
      options,
      result: null,
      paths: [],
      truncated: false,
      truncationText: '',
      raise: null,
      text: 'The library could not enumerate paths for this view.',
    }
  }
  const paths = result.paths.map((path) => ({
    root: path.root,
    target: path.target,
    depth: path.depth,
    cause: path.cause ?? null,
    causeText: path.cause === undefined ? '' : REASON_SHORT[path.cause] ?? path.cause,
    steps: elide(path.path),
  }))
  const reasons = result.reasons.map((reason) => ({
    code: reason,
    text: TRUNCATION_TEXT[reason] ?? reason,
    limit: TRUNCATION_LIMIT[reason] ?? null,
    value: TRUNCATION_LIMIT[reason] === undefined ? null : state.limits[TRUNCATION_LIMIT[reason]],
  }))
  let raise = null
  for (const reason of reasons) {
    if (reason.limit !== null && state.limits[reason.limit] < LIMITS[reason.limit].hard) {
      raise = reason.limit
      break
    }
  }
  let text
  if (result.roots.length === 0 && (result.omittedRoots ?? []).length === 0) {
    text =
      'No changed or deleted node to start from in this view, so there is no path to list. The review chain above is the explanation.'
  } else if (paths.length === 0) {
    text = result.truncated
      ? 'No path was found before the search stopped.'
      : 'No dependency path leads from a changed or deleted node to this node.'
  } else {
    text = `${count(paths.length, 'dependency path')} from a changed or deleted node. These follow dependency edges only; any-of alternatives are judged in the sections above.`
  }
  return {
    available: true,
    basis: basis.kind,
    basisText: basis.text,
    error: null,
    options,
    /** The library result, unmodified. */
    result,
    roots: result.roots.slice(0, HARD_CAPS.listedIds),
    rootCount: result.roots.length,
    omittedRoots: (result.omittedRoots ?? []).length,
    deletedRoots: (result.deletedRoots ?? []).slice(0, HARD_CAPS.listedIds),
    paths,
    truncated: result.truncated,
    reasons,
    raise,
    truncationText: result.truncated
      ? `Showing ${count(paths.length, 'path')}; more may exist. Reason: ${reasons
          .map((reason) => (reason.value === null ? reason.text : `${reason.text} (${reason.limit} = ${reason.value.toLocaleString('en-US')}, hard cap ${LIMITS[reason.limit].hard.toLocaleString('en-US')})`))
          .join('; ')}. The total is not known because the search is bounded.`
      : '',
    text,
    stats: result.stats,
  }
}

/** Follow `via` from a node to its root. Bounded by `maxDepth`; never recursive. */
function walkVia(lookup, id, maxSteps) {
  const reversed = [id]
  let current = lookup.get(id)
  let reachedRoot = current === undefined || current.via === null
  while (current !== undefined && current.via !== null && reversed.length <= maxSteps) {
    reversed.push(current.via)
    current = lookup.get(current.via)
    reachedRoot = current === undefined || current.via === null
  }
  return { ids: reversed.reverse(), reachedRoot }
}

function originText(origin) {
  if (origin === null || origin === undefined) return ''
  const from = clip(String(origin.from), 48)
  switch (origin.kind) {
    case 'staleEdge':
      return `It starts at a stale edge from ${from}: the version changed after it was approved.`
    case 'unknownVersionEdge':
      return `It starts at an edge from ${from} whose approved or current version is unknown.`
    case 'unresolvedCycle':
      return `It starts at a cycle through ${from} that cannot justify itself.`
    case 'danglingReference':
      return `It starts at an edge to ${from}, which is not declared in the manifest.`
    case 'restoredInput':
      return `It starts at an edge from ${from}, which came back as a new incarnation.`
    default:
      return `It starts at ${from}.`
  }
}

function buildChain(an, state, id) {
  const entry = an.affected.get(id)
  if (entry === undefined) return null
  const walked = walkVia(an.affected, id, state.limits.maxDepth)
  const rootEntry = an.affected.get(walked.ids[0])
  return {
    ids: walked.ids,
    steps: elide(walked.ids),
    length: walked.ids.length,
    reachedRoot: walked.reachedRoot,
    root: walked.ids[0],
    originText: walked.reachedRoot ? originText(rootEntry?.origin) : '',
    truncationText: walked.reachedRoot
      ? ''
      : `Showing the last ${count(walked.ids.length, 'step')} of the chain; the root was not reached. Reason: maxDepth = ${state.limits.maxDepth.toLocaleString('en-US')} (hard cap ${LIMITS.maxDepth.hard.toLocaleString('en-US')}).`,
    raise: !walked.reachedRoot && state.limits.maxDepth < LIMITS.maxDepth.hard ? 'maxDepth' : null,
  }
}

function inputRow(an, nodeId, input) {
  const noted = an.edgeNotes.get(nodeId)?.get(input.id)
  const upstreamIndex = an.indexOf.get(input.id)
  const upstream = upstreamIndex === undefined ? null : an.nodes[upstreamIndex]
  const approved = typeof input.consumedVersion === 'string' ? `v${input.consumedVersion}` : 'an unknown version'
  const upstreamStatus = upstream === null ? null : STATUS_BY_KEY.get(an.status[upstreamIndex])
  const base = {
    id: input.id,
    known: upstream !== null,
    /** Status of the input node itself, which is separate from the state of this edge. */
    nodeStatus: upstreamStatus === null ? null : upstreamStatus.key,
    nodeStatusLabel: upstreamStatus === null ? 'Not declared' : upstreamStatus.label,
    nodeIcon: upstreamStatus === null ? 'status-unknown' : upstreamStatus.icon,
  }
  if (noted === undefined) {
    const current = upstream === null ? 'unknown' : versionText(upstream.version)
    return { ...base, state: 'matches', icon: 'check', label: 'Approved version matches', text: `approved at ${approved}, now ${current}` }
  }
  switch (noted.status) {
    case 'stale':
      return { ...base, state: 'stale', icon: 'triangle-alert', label: 'Stale', text: `approved at v${noted.consumedVersion}, now v${noted.currentVersion}` }
    case 'unknownVersion':
      return {
        ...base,
        state: 'unknownVersion',
        icon: 'status-unknown',
        label: 'Version unknown',
        text:
          noted.reason === 'missingCurrentVersion'
            ? `approved at ${approved}; the current version is not observable`
            : noted.reason === 'missingConsumedVersion'
              ? `no approved version is recorded; now ${versionText(noted.currentVersion)}`
              : 'neither the approved nor the current version is known',
      }
    case 'deletedInput':
      return {
        ...base,
        state: 'deletedInput',
        icon: 'trash-2',
        label: noted.proposed ? 'Deletion proposed' : noted.confirmed ? 'Deleted (confirmed)' : 'Deleted (not confirmed)',
        text: `approved at ${approved}; removed from ${versionText(noted.deletedFromVersion)}`,
      }
    case 'dangling':
      return {
        ...base,
        state: 'dangling',
        icon: noted.resolution === 'missingNode' ? 'circle-x' : 'status-unknown',
        label: noted.resolution === 'missingNode' ? 'Not declared (provably absent)' : 'Not declared (not observed)',
        text:
          noted.resolution === 'missingNode'
            ? 'the manifest is complete, so this input does not exist'
            : 'the manifest is incomplete, so nothing is proven about this input',
      }
    case 'restoredInput':
      return {
        ...base,
        state: 'restoredInput',
        icon: 'rotate-ccw',
        label: noted.restoration === 'reappear' ? 'Reappeared · approval invalidated' : 'Restored · approval invalidated',
        text:
          `approved against generation ${noted.consumedGeneration}, now generation ${noted.currentGeneration}; ` +
          (noted.versionMatches ? 'the version label is identical, which does not reinstate the approval' : 'the version label differs too'),
      }
    default:
      return { ...base, state: 'matches', icon: 'check', label: 'Recorded', text: '' }
  }
}

function buildGroups(an, node, entry) {
  if (node.state === 'deleted') return []
  const preserved = an.preserved.get(node.id)
  return node.groups.map((group, index) => {
    const witness = preserved?.preservedBy.find((item) => item.groupIndex === index)
    const unsatisfied = entry !== undefined && entry.unsatisfiedGroups.includes(index)
    const shown = group.inputs.slice(0, HARD_CAPS.groupInputs).map((input) => inputRow(an, node.id, input))
    return {
      index,
      mode: group.mode,
      modeText: group.mode === 'any-of' ? 'any one of these is enough' : 'all of these are required',
      state: unsatisfied ? 'unsatisfied' : witness !== undefined ? 'preserved' : 'satisfied',
      stateText: unsatisfied
        ? 'Not satisfied'
        : witness !== undefined
          ? `Still satisfied by ${witness.freshInputs.slice(0, HARD_CAPS.listedIds).map((id) => clip(id, 32)).join(', ')}`
          : entry === undefined && an.status[an.indexOf.get(node.id)] !== 'unknown'
            ? 'Satisfied'
            : 'Not reported as unsatisfied',
      inputs: shown,
      hiddenInputs: group.inputs.length - shown.length,
    }
  })
}

function buildGrounding(an, state, id) {
  const preserved = an.preserved.get(id)
  const step = an.grounding.get(id)
  if (preserved === undefined && step === undefined) return null
  let support = null
  if (step !== undefined) {
    const walked = walkVia(an.grounding, id, state.limits.maxDepth)
    support = {
      steps: elide(walked.ids),
      depth: step.depth,
      groupIndex: step.groupIndex,
      reachedRoot: walked.reachedRoot,
      text:
        step.via === null
          ? 'This node has no dependencies, so it supports itself.'
          : `Grounded in ${count(step.depth, 'step')} through dependency group ${step.groupIndex + 1}, ending at a node with no dependencies.`,
    }
  }
  return {
    disturbedInputs: preserved === undefined ? [] : preserved.disturbedInputs.slice(0, HARD_CAPS.listedIds),
    preservedBy:
      preserved === undefined
        ? []
        : preserved.preservedBy.map((item) => ({
            groupIndex: item.groupIndex,
            mode: item.mode,
            freshInputs: item.freshInputs.slice(0, HARD_CAPS.listedIds),
            more: Math.max(0, item.freshInputs.length - HARD_CAPS.listedIds),
          })),
    support,
  }
}

function tombstoneText(record, relation, proposed) {
  const version = typeof record.deletedFromVersion === 'string' ? `v${record.deletedFromVersion}` : 'an unknown version'
  const when = typeof record.tombstoneAt === 'string' ? `, labelled ${clip(record.tombstoneAt, 32)}` : ''
  const confirmation = proposed
    ? 'This deletion is only proposed.'
    : record.confirmed
      ? record.independent
        ? 'Confirmed independently: the manifest itself is incomplete.'
        : 'Confirmed: the manifest is complete.'
      : 'Not confirmed: the manifest is incomplete.'
  const who = relation === 'self' ? 'This node' : clip(record.id, 48)
  return `${who} was deleted from ${version}${when}. ${confirmation}`
}

function buildTombstones(an, node, witnesses) {
  const out = []
  const seen = new Set()
  const add = (record, relation, proposed) => {
    if (seen.has(record.id) || out.length >= HARD_CAPS.listedIds) return
    seen.add(record.id)
    out.push({
      id: record.id,
      relation,
      relationText: relation === 'self' ? 'this node' : relation === 'input' ? 'direct input' : 'further upstream',
      deletedFromVersion: record.deletedFromVersion ?? null,
      tombstoneAt: record.tombstoneAt ?? null,
      confirmed: record.confirmed === true,
      proposed,
      text: tombstoneText({ ...record, independent: !an.evaluation.complete }, relation, proposed),
    })
  }
  const self = an.tombstones.get(node.id)
  if (self !== undefined) add(self, 'self', false)
  const noted = an.edgeNotes.get(node.id)
  if (noted !== undefined) {
    for (const edge of noted.values()) {
      if (edge.status !== 'deletedInput') continue
      add({ id: edge.from, deletedFromVersion: edge.deletedFromVersion, tombstoneAt: edge.tombstoneAt, confirmed: edge.confirmed }, 'input', edge.proposed === true)
    }
  }
  if (witnesses.available) {
    const deleted = new Set(witnesses.result.deletedRoots ?? [])
    for (const path of witnesses.result.paths) {
      if (!deleted.has(path.root) || path.root === node.id) continue
      const record = an.tombstones.get(path.root)
      const change = witnesses.basis === 'snapshot' ? undefined : an.proposed.find((item) => item.id === path.root && item.kind === 'delete')
      if (record !== undefined) add(record, path.depth === 1 ? 'input' : 'upstream', false)
      else add({ id: path.root, deletedFromVersion: change?.from ?? null, tombstoneAt: change?.tombstoneAt ?? null, confirmed: an.evaluation.complete || change?.evidence === 'confirmedAbsent' }, path.depth === 1 ? 'input' : 'upstream', change !== undefined)
    }
  }
  return out
}

function lifecycleEventText(revision, change) {
  const id = clip(String(change.id), 48)
  switch (change.kind) {
    case 'delete':
      return `Revision ${revision}: ${id} deleted from ${versionText(change.from)}.`
    case 'restore':
      return `Revision ${revision}: ${id} restored at ${versionText(change.to)}. This is a new incarnation, so earlier approvals no longer count.`
    case 'reappear':
      return `Revision ${revision}: something reappeared under the id ${id} at ${versionText(change.to)}. No continuity is claimed; it is a new incarnation.`
    case 'regainVisibility':
      return `Revision ${revision}: ${id} observed again at ${versionText(change.to)}. Regained visibility is the same incarnation and invalidates nothing by itself.`
    case 'loseVisibility':
      return `Revision ${revision}: ${id} could no longer be observed (was ${versionText(change.from)}).`
    default:
      return `Revision ${revision}: ${id} updated ${versionText(change.from)} → ${versionText(change.to)}.`
  }
}

function buildRestoration(session, an, node, entry) {
  const relevant = new Set([node.id])
  if (node.state !== 'deleted') for (const group of node.groups) for (const input of group.inputs) relevant.add(input.id)

  const events = []
  let omitted = 0
  for (let revision = 1; revision <= an.revision; revision++) {
    const event = effectiveEvent(session, an, revision)
    if (event === null) continue
    const push = (kind, text) => {
      if (events.length < 12) events.push({ revision, kind, text })
      else omitted += 1
    }
    if (event.type === 'change') {
      for (const change of event.changes) {
        if (!relevant.has(change.id) || change.kind === undefined || change.kind === 'update') continue
        push(change.kind, lifecycleEventText(revision, change))
      }
    } else if (event.type === 'reverify' && event.id === node.id) {
      push('reverify', `Revision ${revision}: this node was re-verified against its current inputs. That reinstates the approval.`)
    }
  }

  const inputs = []
  const noted = an.edgeNotes.get(node.id)
  if (noted !== undefined) {
    for (const edge of noted.values()) {
      if (edge.status !== 'restoredInput' || inputs.length >= HARD_CAPS.listedIds) continue
      inputs.push({
        from: edge.from,
        kind: edge.restoration,
        consumedGeneration: edge.consumedGeneration,
        currentGeneration: edge.currentGeneration,
        versionMatches: edge.versionMatches,
        proposed: edge.proposed === true,
        text:
          `${clip(edge.from, 48)} ${edge.restoration === 'reappear' ? 'reappeared' : edge.restoration === 'restore' ? 'was restored' : 'came back'}` +
          `${edge.proposed ? ' (proposed)' : ''}: approved against generation ${edge.consumedGeneration}, now generation ${edge.currentGeneration}. ` +
          (edge.versionMatches
            ? 'The version label is the same as the approved one, and the approval is still invalid.'
            : 'The version label changed as well.'),
      })
    }
  }

  const generation = Number.isInteger(node.generation) ? node.generation : 0
  const approvalInvalidated = entry?.approvalInvalidated === true
  let self = null
  if (generation > 0) {
    self = {
      generation,
      kind: node.restoration ?? null,
      text:
        node.state === 'deleted'
          ? `The deleted incarnation was generation ${generation}.`
          : `This is generation ${generation}: it ${node.restoration === 'reappear' ? 'reappeared under the same id (no continuity claimed)' : 'was restored'}.`,
    }
  }
  if (self === null && inputs.length === 0 && events.length === 0 && !approvalInvalidated) return null
  return {
    self,
    inputs,
    approvalInvalidated,
    approvalText: approvalInvalidated
      ? 'Approval invalidated: at least one direct input must be re-verified. Only a re-verification reinstates it.'
      : inputs.length === 0 && events.some((event) => event.kind === 'reverify')
        ? 'Approval reinstated by re-verification.'
        : '',
    events,
    omittedEvents: omitted,
  }
}

function buildActions(an, node) {
  // The preview edits its copy directly, so it offers no second way to change it.
  if (an.preview || an.proposed.length >= HARD_CAPS.proposedChanges) return []
  if (an.proposed.some((change) => change.id === node.id)) return []
  const scope = an.alt.scope
  if (node.state === 'deleted') {
    const to = typeof node.deletedFromVersion === 'string' ? node.deletedFromVersion : '1'
    return [
      { key: 'restore', label: 'What if it is restored?', change: { scope, id: node.id, kind: 'restore', to } },
      { key: 'reappear', label: 'What if it reappears?', change: { scope, id: node.id, kind: 'reappear', to } },
    ]
  }
  if (typeof node.version !== 'string') return []
  return [
    { key: 'update', label: 'What if it changes?', change: { scope, id: node.id, from: node.version, to: `${node.version}-next` } },
    { key: 'delete', label: 'What if it is deleted?', change: { scope, id: node.id, kind: 'delete', from: node.version } },
  ]
}

/**
 * What a person can do about this node, most useful first. Every step names a
 * finding of the library and never claims that the finding is resolved.
 */
function buildNextSteps(an, node, entry, chain) {
  const steps = []
  const add = (code, text, target = null) => {
    if (steps.every((step) => step.code !== code || step.target !== target)) steps.push({ code, text, target })
  }
  const index = an.indexOf.get(node.id)
  const complete = an.evaluation.complete
  if (node.state === 'deleted') {
    if (!complete && node.evidence !== 'confirmedAbsent') {
      add('confirmRemoval', 'Ask the owner to confirm this removal. Until then it proves nothing about the nodes that depend on it.')
    } else if (an.consumers[index].length > 0) {
      add('replaceInput', 'The removal is confirmed. Give each node that depends on this one another input, or retire that node.')
    }
    return steps
  }
  if (node.lineage === 'unresolved') {
    add('declareDependencies', 'Find out what this node was built from and declare those dependencies. If it was built from nothing, declare that it has none.')
  }
  if (node.evidence === 'unobserved') {
    add('observe', 'Read this node again, then record its version and its full dependency list. Record a removal only if the owner confirms it.')
  }
  for (const edge of an.edgeNotes.get(node.id)?.values() ?? []) {
    const from = clip(edge.from, 48)
    const target = an.indexOf.has(edge.from) ? edge.from : null
    if (edge.status === 'stale') {
      add('reverify', `Check this node against ${from} at ${versionText(edge.currentVersion)}, then record the re-verification.`, target)
    } else if (edge.status === 'restoredInput') {
      add('reverify', `${from} came back as a new incarnation. Check this node against it, then record the re-verification.`, target)
    } else if (edge.status === 'unknownVersion') {
      add(
        'findVersion',
        edge.reason === 'missingConsumedVersion'
          ? `Find out which version of ${from} this node was approved with.`
          : `Find out the current version of ${from}.`,
        target,
      )
    } else if (edge.status === 'deletedInput') {
      add(
        'replaceInput',
        edge.confirmed || edge.proposed
          ? `Replace ${from} with another input, or retire this node.`
          : `Ask the owner whether ${from} was really removed.`,
        target,
      )
    } else if (edge.status === 'dangling') {
      add('declareInput', edge.resolution === 'missingNode' ? `Declare ${from}, or replace it with another input.` : `Read ${from}, which this node names and the manifest does not declare.`)
    }
  }
  // An alternative already carries a preserved node; its lost input can wait.
  if (entry === undefined && an.preserved.has(node.id)) return []
  if (an.evaluation.unresolvedCycleNodes.includes(node.id)) {
    add('groundCycle', 'Give one node of the cycle an input from outside the cycle.')
  }
  if (entry !== undefined && steps.length === 0 && chain !== null && chain.ids.length > 1 && chain.reachedRoot) {
    add('startUpstream', `Start with ${clip(chain.root, 48)}. This node needs review because of it.`, chain.root)
  }
  if (!complete && !an.fresh.has(node.id) && node.evidence !== 'unobserved' && node.lineage !== 'unresolved' && !an.proven.has(node.id)) {
    if (node.evidence !== 'observed') {
      add('stateEvidence', 'Check the version and the full dependency list of this node. If you saw both, state that it was observed.')
    } else if (steps.length === 0) {
      const open = an.inputs[index].find((input) => !an.fresh.has(an.nodes[input].id))
      if (open !== undefined) add('observeInput', `This node was observed. Its input ${clip(an.nodes[open].id, 48)} is not certified, so start there.`, an.nodes[open].id)
    }
  }
  if (entry !== undefined && steps.length === 0) add('review', 'Check this node against its current inputs, then record the result.')
  return steps
}

const SHOWN_STEPS = 3

function buildExplanation(session, an, state, index) {
  const node = an.nodes[index]
  const id = node.id
  const status = STATUS_BY_KEY.get(an.status[index])
  const entry = an.affected.get(id)
  const witnesses = buildWitnesses(session, an, state, id)
  const chain = buildChain(an, state, id)

  const facts = []
  if (node.state === 'deleted') {
    facts.push({ label: 'State', value: 'Deleted (tombstone)' })
    facts.push({ label: 'Last version', value: typeof node.deletedFromVersion === 'string' ? `v${node.deletedFromVersion}` : 'unknown' })
  } else {
    facts.push({ label: 'Version', value: typeof node.version === 'string' ? `v${node.version}` : 'unknown (not observable)' })
    facts.push({
      label: 'Depends on',
      value: node.lineage === 'unresolved' ? 'not known' : count(an.inputs[index].length, 'node'),
    })
  }
  const steps = buildNextSteps(an, node, entry, chain)
  const evidence = EVIDENCE_TEXT[node.evidence]
  if (evidence !== undefined) facts.push({ label: 'Evidence', value: evidence })
  facts.push({ label: 'Consumed by', value: count(an.consumers[index].length, 'node') })
  if (Number.isInteger(node.generation) && node.generation > 0) {
    facts.push({ label: 'Generation', value: `${node.generation}${node.restoration ? ` (${node.restoration})` : ''}` })
  }

  const assessment = entry?.assessment ?? null
  return {
    id,
    index,
    status: status.key,
    statusLabel: status.label,
    icon: status.icon,
    headline:
      entry === undefined
        ? `${clip(id, 48)} is not in the review set ${whereText(an)}.`
        : `${clip(id, 48)} needs review ${whereText(an)}.`,
    assessment: {
      /** The library's own field, or `null` when the node is not affected. */
      library: assessment,
      provenInvalid: entry?.provenInvalid === true || an.proven.has(id),
      text: ASSESSMENT_TEXT[status.key],
    },
    evidence: evidenceOf(node, an.evaluation.complete),
    unresolvedLineage: node.lineage === 'unresolved',
    next: { steps: steps.slice(0, SHOWN_STEPS), more: Math.max(0, steps.length - SHOWN_STEPS) },
    reasons: (entry?.reasons ?? []).map((code) => ({ code, text: REASON_TEXT[code] ?? `Reported by the library as “${code}”.` })),
    facts,
    groups: buildGroups(an, node, entry),
    chain,
    witnesses,
    grounding: buildGrounding(an, state, id),
    tombstones: buildTombstones(an, node, witnesses),
    restoration: buildRestoration(session, an, node, entry),
    cycle: an.evaluation.unresolvedCycleNodes.includes(id)
      ? 'This node is in the unresolved-cycle set. The library grounds freshness as a least fixed point: support has to reach a node with no dependencies in finitely many steps, so nodes that only support each other are not fresh.'
      : '',
    actions: buildActions(an, node),
  }
}

// ── History ──────────────────────────────────────────────────────────────────

const COMPARE_SECTIONS = Object.freeze([
  ['nodes', 'added', 'Nodes added'],
  ['nodes', 'deleted', 'Nodes deleted'],
  ['nodes', 'restored', 'Nodes that came back'],
  ['nodes', 'versionChanged', 'Versions changed'],
  ['nodes', 'dependenciesChanged', 'Dependencies changed'],
  ['impact', 'newlyAffected', 'Newly affected'],
  ['impact', 'resolved', 'No longer affected'],
  ['impact', 'stillAffected', 'Still affected'],
  ['impact', 'newlyProvenInvalid', 'Newly proven invalid'],
  ['impact', 'noLongerProvenInvalid', 'No longer proven invalid'],
  ['impact', 'approvalNewlyInvalidated', 'Approval newly invalidated'],
  ['impact', 'approvalReverified', 'Approval re-verified'],
])

function summarizeImpact(impact) {
  return {
    affected: impact.affected.length,
    possibleImpact: impact.possibleImpact.length,
    provenInvalid: impact.provenInvalid.length,
    fresh: impact.fresh === null ? null : impact.fresh.length,
    tombstones: impact.tombstones.length,
    approvalInvalidated: impact.approvalInvalidated.length,
  }
}

function buildComparison(session, state) {
  if (!state.compare) {
    return {
      from: state.compareFrom,
      to: state.compareTo,
      computed: false,
      error: null,
      sections: [],
      changed: false,
      text: `Not computed yet: comparing two revisions of ${session.nodeCount.toLocaleString('en-US')} nodes is done on request.`,
      result: null,
    }
  }
  const ref = (revision) => (state.mode === 'corrected' ? { revision, knownAt: session.head } : revision)
  let result
  try {
    result = remember(session.comparisons, `${state.compareFrom}|${state.compareTo}|${state.mode}`, 4, () =>
      lib.compareHistoryPoints(session.ledger, ref(state.compareFrom), ref(state.compareTo)),
    )
  } catch (error) {
    return { from: state.compareFrom, to: state.compareTo, computed: true, error: error instanceof Error ? error.message : 'error', sections: [], changed: false, text: 'The library could not compare these revisions.', result: null }
  }
  const sections = []
  for (const [group, key, label] of COMPARE_SECTIONS) {
    const list = result[group][key]
    if (list.length === 0) continue
    const items = list.slice(0, HARD_CAPS.listedIds).map((item) =>
      typeof item === 'string' ? clip(item, 40) : `${clip(item.id, 32)}: ${versionText(item.from)} → ${versionText(item.to)}`,
    )
    sections.push({ key, group, label, count: list.length, items, more: list.length - items.length })
  }
  return {
    from: result.from.revision,
    to: result.to.revision,
    fromKnownAt: result.from.knownAt,
    toKnownAt: result.to.knownAt,
    computed: true,
    error: null,
    sections,
    changed: sections.length > 0,
    text:
      sections.length === 0
        ? `Nothing to report between revision ${result.from.revision} and revision ${result.to.revision}: no node changed and no node needs review.`
        : `Revision ${result.from.revision} compared with revision ${result.to.revision}:`,
    /** The library result, unmodified. */
    result,
  }
}

function buildHistory(session, an, state) {
  const events = session.ledger.events
  const correctedBy = new Map()
  for (const applied of an.point.appliedCorrections) correctedBy.set(applied.corrects, applied)
  let hasCorrections = false
  const revisions = [{ revision: 0, type: 'baseline', label: 'Baseline', text: 'the snapshot as first recorded', current: state.revision === 0, corrected: null }]
  for (const event of events) {
    if (event.type === 'correction') hasCorrections = true
    const applied = correctedBy.get(event.revision)
    revisions.push({
      revision: event.revision,
      type: event.type,
      label: typeof event.label === 'string' && event.label !== '' ? clip(event.label, 80) : event.type === 'correction' && typeof event.reason === 'string' ? clip(event.reason, 80) : '',
      text: describeEvent(event),
      current: event.revision === state.revision,
      corrected:
        applied === undefined || event.revision > state.revision
          ? null
          : { by: applied.revision, voided: applied.voided, text: applied.voided ? `voided by revision ${applied.revision}` : `replaced by revision ${applied.revision}` },
    })
  }
  const replay =
    session.replay === null
      ? null
      : {
          firstCorrectedRevision: session.replay.firstCorrectedRevision,
          appended: session.replay.appended,
          rows: session.replay.revisions.map((row) => ({
            revision: row.revision,
            changed: row.changed,
            asRecorded: summarizeImpact(row.asRecorded),
            asCorrected: summarizeImpact(row.asCorrected),
          })),
        }
  return {
    head: session.head,
    revision: state.revision,
    knownAt: an.knownAt,
    mode: state.mode,
    hasCorrections,
    modeText:
      state.mode === 'corrected'
        ? `As corrected: corrections recorded up to revision ${session.head} are applied.`
        : `As recorded: only what was known at revision ${state.revision} is applied.`,
    revisions,
    summary: summarizeImpact(an.point.impact),
    appliedCorrections: an.point.appliedCorrections.map((applied) => ({
      revision: applied.revision,
      corrects: applied.corrects,
      voided: applied.voided,
      text: applied.voided ? `Revision ${applied.corrects} is voided by the correction at revision ${applied.revision}.` : `Revision ${applied.corrects} is replaced by the correction at revision ${applied.revision}.`,
    })),
    compare: buildComparison(session, state),
    replay,
  }
}

/** Replay every revision from the baseline and compare it with the checkpointed view. */
export function verifyLedger(session) {
  const result = callLibrary(() => lib.verifyHistoryLedger(session.ledger))
  return {
    ok: result.ok,
    checked: result.checked,
    mismatches: result.mismatches.length,
    text: result.ok
      ? `Verified: ${count(result.checked, 'view')} replayed from the baseline and matched exactly.`
      : `${count(result.mismatches.length, 'view')} of ${result.checked} did not match a full replay.`,
  }
}

const idList = (nodes) =>
  `${nodes.slice(0, 3).map((node) => clip(node.id, 32)).join(', ')}${nodes.length > 3 ? ` and ${nodes.length - 3} more` : ''}`

function evidenceSummary(an) {
  const totals = new Map()
  for (const node of an.nodes) {
    const { label } = evidenceOf(node, false)
    totals.set(label, (totals.get(label) ?? 0) + 1)
  }
  const parts = Object.values(EVIDENCE).filter(({ label }) => totals.has(label)).map(({ label }) => `${label.toLowerCase()} ${totals.get(label).toLocaleString('en-US')}`)
  return `Evidence: ${parts.join(', ')}.`
}

// ── View ─────────────────────────────────────────────────────────────────────

/**
 * Build the whole view-model. Deterministic: the same session contents and
 * state always produce a deep-equal result. Throws `DemoFailure` when the
 * library rejects the state (for example a what-if change that does not apply).
 */
export function buildView(session, rawState) {
  const state = normalizeState(session, rawState)
  const an = analyze(session, state.revision, state.mode, state.proposed)
  const selectedIndex = state.select === null ? -1 : an.indexOf.get(state.select) ?? -1
  if (selectedIndex === -1) state.select = null

  const explanation = selectedIndex === -1 ? null : buildExplanation(session, an, state, selectedIndex)
  const list = buildList(an, state, selectedIndex)
  const graph = buildGraph(an, state, selectedIndex, explanation?.chain?.ids ?? [])
  const history = buildHistory(session, an, state)

  const notices = []
  if (!an.evaluation.complete) {
    notices.push({
      id: 'incomplete',
      tone: 'partial',
      icon: 'circle-alert',
      title: 'Incomplete manifest: partial result',
      text: `This snapshot declares complete: false. ${
        an.nodes.some((node) => node.evidence === 'observed' || node.evidence === 'confirmedAbsent')
          ? 'Only nodes that carry their own evidence can be certified fresh or proven invalid.'
          : 'The library certifies nothing as fresh, and a deletion needs its own confirmation.'
      } ${count(an.counts.unknown, 'node is', 'nodes are')} reported as unknown. ${evidenceSummary(an)}`,
      raise: null,
    })
  }
  const unresolved = an.nodes.filter((node) => node.lineage === 'unresolved')
  if (unresolved.length > 0) {
    notices.push({
      id: 'lineage',
      tone: 'review',
      icon: 'status-unknown',
      title: 'Dependencies not known',
      text: `${count(unresolved.length, 'node')} came back without a usable record of what ${unresolved.length === 1 ? 'it was' : 'they were'} built from: ${idList(unresolved)}. ${unresolved.length === 1 ? 'It counts' : 'They count'} as unknown, not as a source, until the dependencies are declared.`,
      raise: null,
      select: unresolved[0].id,
    })
  }
  if (session.shape === 'standard') {
    notices.push({
      id: 'standard-shape',
      tone: 'partial',
      icon: 'circle-alert',
      title: 'Standard snapshot: no approved versions',
      text: 'Edges in this shape carry no approved version, so freshness cannot be certified for any node that has inputs.',
      raise: null,
    })
  }
  if (graph.truncated) {
    notices.push({ id: 'graph', tone: 'truncated', icon: 'layers-3', title: 'Graph truncated', text: graph.truncationText, raise: graph.canRaise ? 'drawNodes' : null })
  }
  if (explanation?.chain?.truncationText) {
    notices.push({ id: 'chain', tone: 'truncated', icon: 'layers-3', title: 'Review chain truncated', text: explanation.chain.truncationText, raise: explanation.chain.raise })
  }
  if (explanation?.witnesses.truncated) {
    notices.push({ id: 'witnesses', tone: 'truncated', icon: 'layers-3', title: 'Witness paths truncated', text: explanation.witnesses.truncationText, raise: explanation.witnesses.raise })
  }
  if (state.proposed.length > 0) {
    notices.push({
      id: 'what-if',
      tone: 'whatif',
      icon: 'flag',
      title: 'What-if view',
      text: `${count(state.proposed.length, 'proposed change is', 'proposed changes are')} applied on top of revision ${state.revision} and not recorded in the history: ${state.proposed.slice(0, 3).map(describeChange).join('; ')}${state.proposed.length > 3 ? '; …' : ''}.`,
      raise: null,
    })
  }
  const partial = notices.some((notice) => notice.tone === 'partial' || notice.tone === 'truncated')

  const legend = STATUSES.map((status) => ({ ...status, count: an.counts[status.key], active: state.filter === status.key }))
  return {
    scenario: { id: session.id, kind: session.kind, title: session.title, summary: session.summary, shape: session.shape },
    state,
    status: partial ? 'partial' : 'success',
    statusText: partial
      ? `Partial: ${notices.filter((notice) => notice.tone === 'partial' || notice.tone === 'truncated').map((notice) => notice.title.toLowerCase()).join('; ')}.`
      : `Ready: ${count(an.count, 'node')} at revision ${state.revision}, nothing truncated.`,
    complete: an.evaluation.complete,
    counts: { total: an.count, ...an.counts, affected: an.evaluation.affected.length },
    legend,
    notices,
    list,
    graph,
    explanation,
    history,
    limits: LIMIT_KEYS.map((key) => ({ key, label: LIMITS[key].label, value: state.limits[key], min: LIMITS[key].min, hard: LIMITS[key].hard, default: LIMITS[key].default })),
  }
}

/** Try a what-if change without committing to it. Returns the library's fixed error text on rejection. */
export function tryProposal(session, rawState, change) {
  const state = normalizeState(session, rawState)
  const proposed = [...state.proposed, change]
  try {
    analyze(session, state.revision, state.mode, proposed)
    return { ok: true, proposed, error: null }
  } catch (error) {
    return { ok: false, proposed: state.proposed, error: error instanceof Error ? error.message : 'error' }
  }
}

// ── Linkable state ───────────────────────────────────────────────────────────

const PARAM_LIMITS = Object.freeze({ draw: 'drawNodes', fanout: 'fanout', rows: 'pageSize', paths: 'maxPaths', depth: 'maxDepth', steps: 'maxSteps' })

/** Parse a location search string into `{ source, state, preview }`. Unknown keys are ignored. */
export function parseParams(search) {
  const params = new URLSearchParams(typeof search === 'string' ? search.slice(0, 4096) : '')
  const state = {}
  const number = (name) => {
    const value = params.get(name)
    return value !== null && /^\d{1,7}$/.test(value) ? Number(value) : undefined
  }
  if (params.has('rev')) state.revision = number('rev')
  if (params.has('mode')) state.mode = params.get('mode')
  if (params.has('select')) state.select = params.get('select') === '' ? null : params.get('select').slice(0, 512)
  if (params.has('filter')) state.filter = params.get('filter')
  if (params.has('q')) state.query = params.get('q')
  if (params.has('page')) state.page = number('page')
  if (params.has('from')) state.compareFrom = number('from')
  if (params.has('to')) state.compareTo = number('to')
  const limits = {}
  for (const [name, key] of Object.entries(PARAM_LIMITS)) {
    if (params.has(name)) limits[key] = number(name)
  }
  if (Object.keys(limits).length > 0) state.limits = limits

  const example = params.get('paste')
  const scenario = params.get('scenario')
  let source
  if (example !== null && Object.hasOwn(PASTE_EXAMPLES, example)) source = { kind: 'example', id: example }
  else if (scenario === 'none') source = { kind: 'none' }
  else if (scenario !== null && ALL_SCENARIOS.some((entry) => entry.id === scenario)) source = { kind: 'scenario', id: scenario }
  else source = { kind: 'scenario', id: DEFAULT_SCENARIO }
  const preview = params.get('preview')
  return { source, state, preview: preview === 'loading' ? 'loading' : null }
}

/** The inverse of `parseParams` for the parts worth sharing. */
export function formatParams(source, state) {
  const params = new URLSearchParams()
  if (source.kind === 'scenario') params.set('scenario', source.id)
  else if (source.kind === 'example') params.set('paste', source.id)
  else if (source.kind === 'none') params.set('scenario', 'none')
  if (state !== null && source.kind !== 'none') {
    params.set('rev', String(state.revision))
    if (state.mode === 'corrected') params.set('mode', 'corrected')
    params.set('select', state.select ?? '')
    if (state.filter !== null) params.set('filter', state.filter)
    if (state.query !== '') params.set('q', state.query)
    for (const [name, key] of Object.entries(PARAM_LIMITS)) {
      if (state.limits[key] !== LIMITS[key].default) params.set(name, String(state.limits[key]))
    }
  }
  return `?${params.toString()}`
}
