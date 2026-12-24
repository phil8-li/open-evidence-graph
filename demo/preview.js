// The editable preview: a copy of one snapshot that a person can change in the
// page. Pure and DOM-free, like model.js.
//
// Every edit goes through the public functions of the library, so a copy can
// never hold something the library would refuse, and the rules about evidence,
// lineage and approvals are the library's own. The copy never touches the
// session it was made from. Nothing here writes anywhere: `exportCopy` returns
// text, and only the page's Export button turns it into a file.

import * as lib from '../index.js'
import {
  DemoFailure,
  HARD_CAPS,
  PREVIEW_EXPORT_NOTE,
  STATUSES,
  createPreviewSession,
  normalizeState,
  previewStatuses,
  shownSnapshot,
} from './model.js'

export const PREVIEW_CAPS = Object.freeze({
  /** Undo steps that are kept. The oldest is dropped first, and the page says so. */
  steps: 100,
  textLength: 200,
  listedEffects: 6,
  suggestions: 200,
  /** Above this many nodes a typed value applies when the person leaves the field. */
  liveNodes: 2_000,
})

const STATUS_BY_KEY = new Map(STATUSES.map((status, rank) => [status.key, { ...status, rank }]))
const clip = (text, max = 48) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const count = (number, singular, plural = `${singular}s`) => `${number.toLocaleString('en-US')} ${number === 1 ? singular : plural}`
const isLive = (node) => node !== undefined && node.state !== 'deleted'
const known = (version) => typeof version === 'string'
const named = (version) => (known(version) ? `v${clip(version, 24)}` : 'unknown')
const nodeOf = (snapshot, id) => snapshot.nodes.find((node) => node.id === id)

// ── Commands ─────────────────────────────────────────────────────────────────

/** Commands that belong to one field. An invalid value stays in the field as a draft. */
const FIELD_KEYS = {
  version: (command) => `version:${command.id}`,
  evidence: (command) => `evidence:${command.id}`,
  approvedVersion: (command) => `approved:${command.id}:${command.input}`,
  complete: () => 'complete',
}
const TYPED = new Set(['version', 'approvedVersion'])
/** What a person types, per command. An id that the page itself fills in is never trimmed. */
const TYPED_TEXT = { version: ['value'], approvedVersion: ['value'], addInput: ['input'], addGroup: ['input'], return: ['to'], addNode: ['newId', 'version'] }

function readCommand(raw, snapshot = null) {
  const command = { ...raw }
  for (const name of TYPED_TEXT[command.type] ?? []) {
    const text = String(command[name] ?? '')
    // Match exact declared node IDs (including ones with leading/trailing
    // whitespace) before trimming user-typed input references.
    if (
      name === 'input' &&
      (command.type === 'addInput' || command.type === 'addGroup') &&
      snapshot !== null &&
      nodeOf(snapshot, text) !== undefined
    ) {
      command[name] = text
    } else {
      command[name] = text.trim()
    }
  }
  return command
}

export const fieldKey = (command) => (Object.hasOwn(FIELD_KEYS, command.type) ? FIELD_KEYS[command.type](command) : null)

const tooLong = (text) => typeof text === 'string' && text.length > PREVIEW_CAPS.textLength
const TOO_LONG = `Use at most ${PREVIEW_CAPS.textLength} characters.`

function groupHas(snapshot, command) {
  const group = nodeOf(snapshot, command.id)?.groups[command.group]
  return group !== undefined && group.inputs.some((input) => input.id === command.input)
}

/**
 * Why a command cannot apply, in words that say what to do, or `null`.
 * The library stays the authority: these are its own rules, explained. The test
 * suite checks on random edits that the two always agree.
 */
export function problemOf(snapshot, command) {
  const node = command.id === undefined ? undefined : nodeOf(snapshot, command.id)
  const needsLive = !['complete', 'addNode', 'return', 'evidence'].includes(command.type)
  if (needsLive && !isLive(node)) return 'This node is deleted. Bring it back first.'
  switch (command.type) {
    case 'version':
      if (tooLong(command.value)) return TOO_LONG
      return command.value === '' && snapshot.complete
        ? 'A complete manifest needs a version for every live node. Enter a version, or mark the manifest as incomplete first.'
        : null
    case 'evidence':
      if (node === undefined) return 'This node is not in the copy.'
      if (command.value === '' || (command.value === 'confirmedAbsent' && !isLive(node))) return null
      if (!isLive(node) || command.value === 'confirmedAbsent') return 'This statement does not fit the node.'
      if (command.value === 'observed') {
        if (!known(node.version)) return 'A node without a version was not observed. Enter its version first.'
        return node.lineage === 'unresolved'
          ? 'The dependencies of this node are not known, so it was not observed in full. Declare them first.'
          : null
      }
      if (snapshot.complete) return 'A complete manifest has no unobserved nodes. Mark the manifest as incomplete first.'
      return known(node.version) ? 'A node that was not observed has no version. Clear the version first.' : null
    case 'complete': {
      if (!command.value) return null
      const open = snapshot.nodes.filter((item) => isLive(item) && !known(item.version))
      if (open.length === 0) return null
      const ids = open.slice(0, 3).map((item) => clip(item.id, 32)).join(', ')
      return `${count(open.length, 'node has', 'nodes have')} no version: ${ids}${open.length > 3 ? ` and ${open.length - 3} more` : ''}. Enter ${open.length === 1 ? 'it' : 'them'} first.`
    }
    case 'approvedVersion':
      return tooLong(command.value) ? TOO_LONG : null
    case 'approveCurrent': {
      const input = nodeOf(snapshot, command.input)
      return isLive(input) && known(input.version) ? null : 'There is no current version to approve.'
    }
    case 'addInput':
    case 'addGroup': {
      if (command.input === '') return 'Enter the id of a node.'
      if (nodeOf(snapshot, command.input) === undefined && snapshot.danglingReferences !== 'report') {
        return 'No node has this id. Use the id of a node in the list, or add the node first.'
      }
      if (command.type === 'addGroup') return null
      if (groupHas(snapshot, command)) return 'This group already has that input.'
      return node.groups[command.group].inputs.length >= HARD_CAPS.groupInputs
        ? `The preview shows at most ${HARD_CAPS.groupInputs} inputs in a group.`
        : null
    }
    case 'delete':
      return !snapshot.complete && command.confirmed !== true
        ? 'The manifest is incomplete, so a deletion needs its own confirmation. Tick the box if the owner confirmed the removal.'
        : null
    case 'return': {
      if (isLive(node)) return 'This node is not deleted.'
      if (command.to === '') return 'Enter the version that is there now.'
      if (tooLong(command.to)) return TOO_LONG
      if (
        command.kind === 'restore' &&
        snapshot.danglingReferences !== 'report' &&
        Array.isArray(node.formerGroups) &&
        command.to === node.deletedFromVersion
      ) {
        const missing = node.formerGroups
          .flatMap((group) => group.inputs)
          .find((input) => nodeOf(snapshot, input.id) === undefined)
        if (missing !== undefined) {
          return `Its recorded dependencies name ${clip(missing.id, 32)}, which is not in the copy. Add that node first, or use Reappear instead.`
        }
      }
      return null
    }
    case 'addNode':
      if (command.newId === '') return 'Enter an id for the new node.'
      if (tooLong(command.newId) || tooLong(command.version)) return TOO_LONG
      if (nodeOf(snapshot, command.newId) !== undefined) return 'A node with this id already exists.'
      if (snapshot.nodes.length >= HARD_CAPS.nodes) return `The explorer shows at most ${count(HARD_CAPS.nodes, 'node')}.`
      return command.version === '' && snapshot.complete ? 'A complete manifest needs a version for every live node. Enter a version.' : null
    default:
      return null
  }
}

/** Keep every node that did not change, so that a hundred undo steps stay small. */
function mergeNode(before, after, id) {
  const at = after.nodes.findIndex((node) => node.id === id)
  const nodes = before.nodes.slice()
  nodes[at] = after.nodes[at]
  return { ...before, complete: after.complete, nodes }
}

function throughLedger(snapshot, event) {
  const ledger = lib.appendHistory(lib.createHistoryLedger(snapshot, { shape: 'alternatives' }), [event])
  return lib.reconstructAsOf(ledger, 1).snapshot
}

const copyGroups = (node) => node.groups.map((group) => ({ mode: group.mode, inputs: group.inputs.map((input) => ({ ...input })) }))

function editGroups(snapshot, id, change) {
  const node = nodeOf(snapshot, id)
  const groups = change(copyGroups(node), node)
  return mergeNode(snapshot, lib.rewireInputs(snapshot, { id, groups }), id)
}

/** A new edge has no approval yet, unless another group already holds one for the same input. */
function newEdge(node, id) {
  for (const group of node.groups) {
    const same = group.inputs.find((input) => input.id === id)
    if (same !== undefined) return { ...same }
  }
  return { id, consumedVersion: null }
}

/** Apply one command through the library. Returns the same object when nothing changes. */
export function perform(snapshot, command) {
  const { scope } = snapshot
  const { id } = command
  const node = id === undefined ? undefined : nodeOf(snapshot, id)
  const change = (item) => mergeNode(snapshot, lib.applyChanges(snapshot, [{ scope, id, ...item }]), id)
  switch (command.type) {
    case 'version': {
      const from = known(node.version) ? node.version : null
      if (isLive(node) && command.value === (from ?? '')) return snapshot
      if (command.value === '') return change({ kind: 'loseVisibility', from })
      return change(from === null ? { kind: 'regainVisibility', to: command.value } : { from, to: command.value })
    }
    case 'evidence': {
      const value = command.value === '' ? null : command.value
      if (value === (node.evidence ?? null)) return snapshot
      return mergeNode(snapshot, throughLedger(snapshot, { type: 'coverage', complete: snapshot.complete, evidence: [{ id, evidence: value }] }), id)
    }
    case 'complete':
      if (command.value === snapshot.complete) return snapshot
      return { ...snapshot, complete: throughLedger(snapshot, { type: 'coverage', complete: command.value }).complete }
    case 'approvedVersion': {
      const value = command.value === '' ? null : command.value
      const edges = node.groups.flatMap((group) => group.inputs).filter((input) => input.id === command.input)
      if (edges.every((edge) => (edge.consumedVersion ?? null) === value)) return snapshot
      // One node holds one approval per input, so every group that names it changes.
      return editGroups(snapshot, id, (groups) => {
        for (const group of groups) for (const input of group.inputs) if (input.id === command.input) input.consumedVersion = value
        return groups
      })
    }
    case 'approveCurrent':
      return mergeNode(snapshot, lib.reverifyInputs(snapshot, { id, inputs: [command.input] }), id)
    case 'addInput':
      return editGroups(snapshot, id, (groups) => {
        groups[command.group].inputs.push(newEdge(node, command.input))
        return groups
      })
    case 'removeInput':
      return editGroups(snapshot, id, (groups) => {
        groups[command.group].inputs = groups[command.group].inputs.filter((input) => input.id !== command.input)
        return groups.filter((group) => group.inputs.length > 0)
      })
    case 'addGroup':
      return editGroups(snapshot, id, (groups) => [...groups, { mode: command.mode, inputs: [newEdge(node, command.input)] }])
    case 'groupMode':
      if (node.groups[command.group].mode === command.mode) return snapshot
      return editGroups(snapshot, id, (groups) => {
        groups[command.group].mode = command.mode
        return groups
      })
    case 'declareSource':
      return editGroups(snapshot, id, () => [])
    case 'delete':
      return change({ kind: 'delete', from: known(node.version) ? node.version : null, ...(command.confirmed === true ? { evidence: 'confirmedAbsent' } : {}) })
    case 'return':
      return change({ kind: command.kind, to: command.to })
    case 'addNode': {
      const added = { scope, id: command.newId, version: command.version === '' ? null : command.version, groups: [] }
      return { ...snapshot, nodes: [...snapshot.nodes, throughLedger(snapshot, { type: 'declare', nodes: [added] }).nodes.at(-1)] }
    }
    default:
      throw new DemoFailure('demo', 'unknown edit')
  }
}

function describe(before, command) {
  const id = clip(command.id ?? command.newId ?? '')
  const input = clip(command.input ?? '')
  switch (command.type) {
    case 'version':
      return `${id} set to version ${named(command.value === '' ? null : command.value)}`
    case 'evidence': {
      const words = { observed: 'observed', unobserved: 'not observed', confirmedAbsent: 'removal confirmed' }
      return command.value === '' ? `evidence withdrawn for ${id}` : `${id} stated as ${words[command.value] ?? 'unknown'}`
    }
    case 'complete':
      return `manifest marked as ${command.value ? 'complete' : 'incomplete'}`
    case 'approvedVersion':
      return `${id} approved with ${input} at version ${named(command.value === '' ? null : command.value)}`
    case 'approveCurrent':
      return `${id} re-verified against ${input}`
    case 'addInput':
      return `input ${input} added to ${id}`
    case 'removeInput':
      return `input ${input} removed from ${id}`
    case 'addGroup':
      return `${command.mode} group with ${input} added to ${id}`
    case 'groupMode':
      return `group ${command.group + 1} of ${id} set to ${command.mode}`
    case 'declareSource':
      return `${id} declared to have no dependencies`
    case 'delete':
      return `${id} deleted`
    case 'return':
      return `${id} ${command.kind === 'restore' ? 'restored' : 'reappeared'} at version ${named(command.to)}`
    case 'addNode':
      return `${id} added`
    default:
      return 'edit'
  }
}

/** What an edit did besides the obvious, because the library's rules say so. */
function sideEffect(before, after, command) {
  if (command.id === undefined) return ''
  const was = nodeOf(before, command.id)
  const now = nodeOf(after, command.id)
  if (command.type === 'return') {
    return now.lineage === 'unresolved'
      ? 'Its dependencies are not known now, so it does not count as a source. Declare them next.'
      : 'The dependencies recorded at the deletion are back as they were approved.'
  }
  if (!isLive(now) || command.type === 'evidence') return ''
  const notes = []
  if (was.evidence === 'observed' && now.evidence !== 'observed') {
    notes.push('The statement “observed” ended, because it was about the earlier state. State it again if it still holds.')
  }
  if (command.type === 'removeInput' && now.groups.length === 0) notes.push('It has no dependencies now, so it counts as a source.')
  else if (command.type === 'removeInput' && now.groups.length < was.groups.length) notes.push('The empty group is gone too.')
  return notes.join(' ')
}

// ── One evaluated session per copy ───────────────────────────────────────────

let evaluated = { snapshot: null, title: null, session: null }

function sessionOf(snapshot, title) {
  if (evaluated.snapshot === snapshot && evaluated.title === title) return evaluated.session
  const session = createPreviewSession(snapshot, title)
  previewStatuses(session) // makes the library evaluate it, so a refusal shows here
  evaluated = { snapshot, title, session }
  return session
}

/** The session the explorer shows for the current copy. */
export const previewSession = (preview) => sessionOf(preview.present.snapshot, preview.title)

// ── Edit history of the copy ─────────────────────────────────────────────────

const step = (fields) => ({ drafts: [], label: '', note: '', nodeId: null, key: null, value: undefined, open: false, ...fields })

/** Copy what a view shows. The session is only read. Throws `DemoFailure` when the library refuses the copy. */
export function createPreview(session, rawState) {
  const state = normalizeState(session, rawState)
  const snapshot = structuredClone(shownSnapshot(session, state))
  const first = step({ snapshot })
  const title = `Edited copy: ${session.title}`
  return {
    title,
    basedOn: { title: session.title, revision: state.revision, reading: state.mode, whatIfChanges: state.proposed.length },
    converted: session.shape !== 'alternatives',
    first,
    startStatuses: new Map(previewStatuses(sessionOf(snapshot, title))),
    past: [],
    present: first,
    future: [],
    dropped: 0,
  }
}

const reasonOf = (error) =>
  error instanceof DemoFailure && error.source === 'demo'
    ? `This is outside the limits of the explorer: ${error.message}.`
    : `The library refuses this: “${error instanceof Error ? error.message : 'error'}”.`

/** Run a command on a copy. Returns `{ snapshot }` or `{ message }`, and never throws. */
function attempt(snapshot, command, title) {
  const message = problemOf(snapshot, command)
  if (message !== null) return { message }
  try {
    const next = perform(snapshot, command)
    sessionOf(next, title)
    return { snapshot: next }
  } catch (error) {
    return { message: reasonOf(error) }
  }
}

/** The field of a draft is gone, or this command just answered it. */
function isGone(snapshot, draft, command) {
  if (draft.id === undefined) return false
  const node = nodeOf(snapshot, draft.id)
  if (!isLive(node)) return true
  if (draft.type !== 'approvedVersion') return false
  const answered = command.type === 'approveCurrent' && command.id === draft.id && command.input === draft.input
  return answered || node.groups.every((group) => group.inputs.every((input) => input.id !== draft.input))
}

/**
 * Apply one edit. Returns `{ preview, problem }`.
 * An invalid value of a field is kept as a draft next to the last valid copy;
 * any other invalid command changes nothing. Keystrokes in one field are one
 * undo step until `sealStep`.
 */
export function applyEdit(preview, raw) {
  const { present } = preview
  const command = readCommand(raw, present.snapshot)
  const key = fieldKey(command)
  const continues = key !== null && present.open && present.key === key
  // Leaving a field sends its value again. It is already there.
  if (continues && present.value === command.value) return { preview, problem: null }
  const base = continues ? preview.past.at(-1) : present
  const result = attempt(base.snapshot, command, preview.title)
  if (result.message !== undefined && key === null) {
    const problem = { message: result.message }
    // Two fields share this form, so say which of them is wrong.
    if (command.type === 'addNode') problem.field = problemOf(present.snapshot, { ...command, version: '1' }) === null ? 'version' : 'newId'
    return { preview, problem }
  }

  let snapshot = result.snapshot ?? present.snapshot
  const applied = []
  const drafts = []
  // Another edit can make an earlier invalid value valid. Then it applies, because
  // the field already shows it.
  for (const draft of base.drafts) {
    if (draft.key === key) continue
    if (isGone(snapshot, draft.command, command)) continue
    const again = attempt(snapshot, draft.command, preview.title)
    if (again.message !== undefined) drafts.push({ ...draft, message: again.message })
    else {
      snapshot = again.snapshot
      applied.push(describe(snapshot, draft.command))
    }
  }
  if (result.message !== undefined) drafts.push({ key, command, message: result.message })

  const unchanged =
    snapshot === base.snapshot && drafts.length === base.drafts.length && drafts.every((draft, i) => draft.key === base.drafts[i].key && draft.command.value === base.drafts[i].command.value)
  if (unchanged) {
    if (!continues) return { preview, problem: null }
    return { preview: { ...preview, past: preview.past.slice(0, -1), present: base }, problem: null }
  }
  const next = step({
    snapshot,
    drafts,
    label: result.message === undefined ? [describe(base.snapshot, command), ...applied].join('; ') : `${describe(base.snapshot, command)} (not applied)`,
    note: result.message === undefined ? sideEffect(base.snapshot, snapshot, command) : '',
    nodeId: command.id ?? command.newId ?? null,
    key,
    value: command.value,
    open: TYPED.has(command.type),
  })
  const past = continues ? preview.past : [...preview.past, present]
  const over = Math.max(0, past.length - PREVIEW_CAPS.steps)
  return {
    preview: { ...preview, past: over > 0 ? past.slice(over) : past, present: next, future: [], dropped: preview.dropped + over },
    problem: result.message === undefined ? null : { message: result.message },
  }
}

/** End the current run of keystrokes, so that the next one is its own undo step. */
export function sealStep(preview) {
  return preview.present.open ? { ...preview, present: { ...preview.present, open: false } } : preview
}

export const canUndo = (preview) => preview.past.length > 0
export const canRedo = (preview) => preview.future.length > 0
export const hasEdits = (preview) => preview.present.snapshot !== preview.first.snapshot || preview.present.drafts.length > 0

export function undoEdit(raw) {
  const preview = sealStep(raw)
  if (!canUndo(preview)) return preview
  return { ...preview, past: preview.past.slice(0, -1), present: preview.past.at(-1), future: [preview.present, ...preview.future] }
}

export function redoEdit(raw) {
  const preview = sealStep(raw)
  if (!canRedo(preview)) return preview
  return { ...preview, past: [...preview.past, preview.present], present: preview.future[0], future: preview.future.slice(1) }
}

/** Go back to the copy as it was made. This is an edit too, so it can be undone. */
export function resetEdits(raw) {
  const preview = sealStep(raw)
  if (!hasEdits(preview)) return preview
  const past = [...preview.past, preview.present]
  const over = Math.max(0, past.length - PREVIEW_CAPS.steps)
  return { ...preview, past: past.slice(over), present: step({ snapshot: preview.first.snapshot, label: 'all edits reset' }), future: [], dropped: preview.dropped + over }
}

/** The copy as JSON text, marked as an edited preview. The caller decides what happens to it. */
export function exportCopy(preview) {
  const text = `${JSON.stringify({ note: PREVIEW_EXPORT_NOTE, basedOn: preview.basedOn, snapshot: preview.present.snapshot }, null, 2)}\n`
  return { name: 'edited-preview-copy.json', text, leftOut: preview.present.drafts.length, loadable: text.length <= HARD_CAPS.pasteBytes }
}

// ── View ─────────────────────────────────────────────────────────────────────

function effectsOf(preview) {
  const items = []
  const seen = new Set()
  for (const [id, status] of previewStatuses(previewSession(preview))) {
    seen.add(id)
    const before = preview.startStatuses.get(id)
    if (before !== status) items.push({ id, before: before === undefined ? 'New node' : STATUS_BY_KEY.get(before).label, status })
  }
  // Deleted and invalid first, fresh last (the status list backwards), then the order of the nodes.
  items.sort((a, b) => STATUS_BY_KEY.get(b.status).rank - STATUS_BY_KEY.get(a.status).rank)
  const shown = items.slice(0, PREVIEW_CAPS.listedEffects).map((item) => {
    const status = STATUS_BY_KEY.get(item.status)
    return { ...item, after: status.label, icon: status.icon }
  })
  return { items: shown, total: items.length, more: items.length - shown.length }
}

const EVIDENCE_OPTIONS = {
  live: [
    ['', 'No statement'],
    ['observed', 'Observed: version and full dependency list were seen'],
    ['unobserved', 'Not observed'],
  ],
  deleted: [
    ['', 'No statement'],
    ['confirmedAbsent', 'Removal confirmed by its owner'],
  ],
}

function inputView(snapshot, node, input, draft) {
  const target = nodeOf(snapshot, input.id)
  const approved = known(input.consumedVersion) ? input.consumedVersion : ''
  const generation = target?.generation ?? 0
  const usable = isLive(target) && known(target.version)
  const matches = usable && approved === target.version && (input.consumedGeneration ?? 0) === generation
  let now
  if (target === undefined) now = 'Not declared in this copy.'
  else if (!isLive(target)) now = 'Now deleted.'
  else if (!known(target.version)) now = 'Its current version is unknown.'
  else if (matches) now = `Now ${named(target.version)}. The approval matches.`
  else if (approved === target.version) now = `Now ${named(target.version)}, but it came back as a new incarnation. The approval does not count.`
  else if (approved === '') now = `Now ${named(target.version)}. No approved version is recorded.`
  else now = `Now ${named(target.version)}. The approval is stale.`
  return {
    id: input.id,
    key: `approved:${node.id}:${input.id}`,
    approved: draft?.command.value ?? approved,
    problem: draft?.message ?? '',
    now,
    canApprove: usable && !matches,
  }
}

function statusOf(preview, id) {
  const [, key] = previewStatuses(previewSession(preview)).find(([other]) => other === id)
  return STATUS_BY_KEY.get(key)
}

function nodeEditor(preview, id) {
  const { snapshot, drafts } = preview.present
  const node = id === null ? undefined : nodeOf(snapshot, id)
  if (node === undefined) return null
  const draft = (key) => drafts.find((item) => item.key === key)
  const live = isLive(node)
  const evidence = draft(`evidence:${id}`)
  const version = draft(`version:${id}`)
  const status = statusOf(preview, id)
  return {
    id,
    live,
    status: status.key,
    statusLabel: status.label,
    icon: status.icon,
    version: live
      ? { value: version?.command.value ?? (known(node.version) ? node.version : ''), problem: version?.message ?? '', hint: snapshot.complete ? '' : 'Leave it empty when the version is unknown.' }
      : null,
    evidence: {
      value: evidence?.command.value ?? node.evidence ?? '',
      problem: evidence?.message ?? '',
      options: EVIDENCE_OPTIONS[live ? 'live' : 'deleted'],
      hint: snapshot.complete ? 'The manifest is complete, so it already speaks for every node.' : '',
    },
    unresolvedLineage: node.lineage === 'unresolved',
    groups: live
      ? node.groups.map((group, index) => ({ index, mode: group.mode, inputs: group.inputs.map((input) => inputView(snapshot, node, input, draft(`approved:${id}:${input.id}`))) }))
      : [],
    needsConfirmation: live && !snapshot.complete,
    lastVersion: live ? null : (node.deletedFromVersion ?? ''),
    recorded: !live && node.formerGroups !== undefined,
  }
}

/** Everything the edit panel shows. */
export function editorView(preview, selectedId) {
  const { present } = preview
  const steps = preview.past.length + preview.dropped
  const complete = present.drafts.find((draft) => draft.key === 'complete')
  const problems = present.drafts.length
  return {
    steps,
    canUndo: canUndo(preview),
    canRedo: canRedo(preview),
    canReset: hasEdits(preview),
    lastEdit: canUndo(preview) ? `Undo takes back: ${present.label}.` : 'No edits to undo.',
    note: present.note,
    problems,
    problemText: problems === 0 ? '' : `${count(problems, 'value has', 'values have')} a problem and ${problems === 1 ? 'is' : 'are'} not applied. The result shows the last valid copy.`,
    /** Nodes whose form holds such a value, when that form is not on screen. */
    problemNodes: [...new Set(present.drafts.map((draft) => draft.command.id).filter((id) => id !== undefined && id !== selectedId))].slice(0, PREVIEW_CAPS.listedEffects),
    droppedText: preview.dropped === 0 ? '' : `Only the last ${PREVIEW_CAPS.steps} edits can be undone. Reset still goes back to the start.`,
    basis: `Copied from ${preview.basedOn.title}, revision ${preview.basedOn.revision}, ${preview.basedOn.reading === 'corrected' ? 'as corrected' : 'as recorded'}${preview.basedOn.whatIfChanges > 0 ? `, with ${count(preview.basedOn.whatIfChanges, 'what-if change')} applied` : ''}.`,
    converted: preview.converted ? 'This copy uses dependency groups, and so does its export. The input used another snapshot shape.' : '',
    complete: { value: complete?.command.value ?? present.snapshot.complete, problem: complete?.message ?? '' },
    live: present.snapshot.nodes.length <= PREVIEW_CAPS.liveNodes,
    suggestions: present.snapshot.nodes.slice(0, PREVIEW_CAPS.suggestions).map((node) => node.id),
    node: nodeEditor(preview, selectedId),
    effects: effectsOf(preview),
  }
}
