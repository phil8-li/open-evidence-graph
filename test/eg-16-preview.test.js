// EG-16: the editable preview, and evidence, lineage and next steps in the explorer.
//
// The preview is DOM-free. What the page does with it (keyboard, focus,
// announcements, export) is checked in browsers by scripts/browser-check.mjs.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import * as lib from '../index.js'
import {
  ALL_SCENARIOS,
  EVIDENCE_SCENARIOS,
  PREVIEW_EXPORT_NOTE,
  SCENARIOS,
  buildView,
  createSession,
  createSessionFromText,
  formatParams,
  parseParams,
  shownSnapshot,
} from '../demo/model.js'
import {
  PREVIEW_CAPS,
  applyEdit,
  canRedo,
  canUndo,
  createPreview,
  editorView,
  exportCopy,
  hasEdits,
  perform,
  previewSession,
  problemOf,
  redoEdit,
  resetEdits,
  sealStep,
  undoEdit,
} from '../demo/preview.js'

const SMALL = ALL_SCENARIOS.filter((scenario) => !scenario.id.startsWith('stress-')).map((scenario) => scenario.id)
const all = { limits: { pageSize: 100 } }
const statusesOf = (session, state = {}) => Object.fromEntries(buildView(session, { ...all, ...state }).list.rows.map((row) => [row.id, row.status]))
const nodeOf = (preview, id) => preview.present.snapshot.nodes.find((node) => node.id === id)
const statusIn = (preview, id) => statusesOf(previewSession(preview))[id]
const lab = (extra = {}, nodes = []) =>
  createSessionFromText(
    JSON.stringify({
      scope: 'demo',
      complete: true,
      ...extra,
      nodes: [
        { scope: 'demo', id: 'data', version: '1', groups: [] },
        { scope: 'demo', id: 'plot', version: '1', groups: [{ mode: 'all-of', inputs: [{ id: 'data', consumedVersion: '1' }] }] },
        { scope: 'demo', id: 'report', version: '1', groups: [{ mode: 'all-of', inputs: [{ id: 'plot', consumedVersion: '1' }] }] },
        ...nodes,
      ],
    }),
  )

/** Apply edits that must all be valid. */
function edit(preview, ...commands) {
  for (const command of commands) {
    const next = applyEdit(preview, command)
    assert.equal(next.problem, null, JSON.stringify(command))
    preview = sealStep(next.preview)
  }
  return preview
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

// ── The copy ─────────────────────────────────────────────────────────────────

test('EG-16 acceptance: edits recompute the result, and the recorded session never changes', () => {
  const session = createSession('pipeline')
  const before = JSON.stringify([session.ledger, buildView(session, all)])
  let preview = createPreview(session, { revision: 1 })
  assert.equal(hasEdits(preview), false)
  assert.equal(statusIn(preview, 'clean-orders'), 'preserved')
  const shown = new Set(shownSnapshot(session, { revision: 1 }).nodes)
  assert.ok(preview.present.snapshot.nodes.every((node) => !shown.has(node)), 'the copy shares no object with the recorded view')

  preview = edit(preview, { type: 'delete', id: 'mirror-feed' })
  assert.equal(statusIn(preview, 'clean-orders'), 'invalid')
  assert.equal(statusIn(preview, 'board-report'), 'invalid')
  const { effects } = editorView(preview, 'mirror-feed')
  assert.equal(effects.total, 5)
  assert.deepEqual(effects.items[0], { id: 'mirror-feed', before: 'Fresh', status: 'deleted', after: 'Deleted', icon: 'trash-2' })
  assert.deepEqual(effects.items.slice(1).map((item) => [item.id, item.before, item.after]), [
    ['clean-orders', 'Preserved by alternative', 'Proven invalid'],
    ['revenue-model', 'Fresh', 'Proven invalid'],
    ['board-report', 'Fresh', 'Proven invalid'],
    ['compliance-pack', 'Fresh', 'Proven invalid'],
  ])
  // The result is the library's own answer about the copy.
  const direct = lib.evaluateAlternatives(preview.present.snapshot)
  assert.deepEqual(direct.provenInvalidNodes.includes('board-report'), true)

  assert.equal(JSON.stringify([session.ledger, buildView(session, all)]), before)
  assert.equal(statusesOf(session, { revision: 1 })['clean-orders'], 'preserved')
})

test('EG-16: a new copy has exactly the statuses of the view it came from, at every revision and in every shape', () => {
  const sessions = SMALL.map((id) => createSession(id))
  sessions.push(
    lab(),
    createSessionFromText(JSON.stringify({ scope: 'demo', complete: true, nodes: [{ scope: 'demo', id: 'a', version: '2', inputs: [] }, { scope: 'demo', id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1' }] }] })),
    createSessionFromText(JSON.stringify({ scope: 'demo', complete: true, nodes: [{ scope: 'demo', id: 'a', version: '1', inputs: [] }, { scope: 'demo', id: 'b', version: '1', inputs: ['a'] }] })),
  )
  for (const session of sessions) {
    for (let revision = 0; revision <= session.head; revision++) {
      for (const mode of ['recorded', 'corrected']) {
        const preview = createPreview(session, { revision, mode })
        assert.deepEqual(statusesOf(previewSession(preview)), statusesOf(session, { revision, mode }), `${session.title} r${revision} ${mode}`)
        assert.equal(editorView(preview, null).effects.total, 0)
        assert.equal(editorView(preview, null).converted !== '', session.shape !== 'alternatives')
      }
    }
  }
})

test('EG-16: a copy of a what-if view starts with the proposed changes applied, and says so', () => {
  const session = lab()
  const preview = createPreview(session, { proposed: [{ scope: 'demo', id: 'data', from: '1', to: '2' }] })
  assert.equal(nodeOf(preview, 'data').version, '2')
  assert.equal(statusIn(preview, 'plot'), 'possible')
  assert.match(editorView(preview, null).basis, /with 1 what-if change applied\.$/)
  assert.equal(statusesOf(session).plot, 'fresh')
})

test('EG-16: the preview offers no what-if and never speaks of a revision', () => {
  const session = previewSession(createPreview(createSession('evidence'), {}))
  for (const { id } of buildView(session, all).list.rows) {
    const { explanation } = buildView(session, { select: id })
    assert.deepEqual(explanation.actions, [])
    assert.ok(!/revision/.test(`${explanation.headline} ${explanation.witnesses.basisText}`), id)
  }
})

// ── Fields: live values, drafts ──────────────────────────────────────────────

test('EG-16 acceptance: an invalid value is explained at its field and the last valid result stays', () => {
  const session = lab()
  let { preview, problem } = applyEdit(createPreview(session, {}), { type: 'version', id: 'data', value: '2' })
  assert.equal(problem, null)
  ;({ preview, problem } = applyEdit(preview, { type: 'version', id: 'data', value: '' }))
  assert.match(problem.message, /^A complete manifest needs a version for every live node\./)
  assert.equal(nodeOf(preview, 'data').version, '2', 'the last valid value')
  assert.equal(statusIn(preview, 'plot'), 'possible')
  let editor = editorView(preview, 'data')
  assert.deepEqual([editor.node.version.value, editor.node.version.problem], ['', problem.message])
  assert.match(editor.problemText, /^1 value has a problem and is not applied\. The result shows the last valid copy\.$/)
  // The library refuses the same thing.
  assert.throws(() => lib.evaluateAlternatives({ ...preview.present.snapshot, nodes: preview.present.snapshot.nodes.map((n) => (n.id === 'data' ? { ...n, version: null } : n)) }), { message: 'invalid node' })

  // Another field can still be edited, and the draft stays where it is.
  preview = applyEdit(sealStep(preview), { type: 'version', id: 'report', value: '7' }).preview
  assert.equal(editorView(preview, 'data').node.version.problem, problem.message)
  assert.deepEqual([editorView(preview, 'data').problemNodes, editorView(preview, 'report').problemNodes], [[], ['data']])
  // As soon as the value is valid it applies, because the field already shows it.
  preview = applyEdit(sealStep(preview), { type: 'complete', value: false }).preview
  editor = editorView(preview, 'data')
  assert.deepEqual([editor.node.version.value, editor.node.version.problem, editor.problems], ['', '', 0])
  assert.equal(nodeOf(preview, 'data').version, null)
  assert.match(preview.present.label, /^manifest marked as incomplete; data set to version unknown$/)
})

test('EG-16: undo of an invalid value brings the field back to its last valid value', () => {
  const start = createPreview(lab(), {})
  const wrong = applyEdit(start, { type: 'version', id: 'data', value: ' ' }).preview
  assert.equal(hasEdits(wrong), true)
  assert.equal(editorView(wrong, 'data').lastEdit, 'Undo takes back: data set to version unknown (not applied).')
  const undone = undoEdit(wrong)
  assert.equal(editorView(undone, 'data').node.version.value, '1')
  assert.equal(hasEdits(undone), false)
  assert.equal(editorView(redoEdit(undone), 'data').node.version.value, '')
})

test('EG-16: keystrokes in one field are one undo step, until the person leaves the field', () => {
  const start = createPreview(lab({ complete: false }), {})
  let preview = edit(start, { type: 'evidence', id: 'data', value: 'observed' })
  for (const value of ['1.', '1.0', '1.05', '1.05-rc']) preview = applyEdit(preview, { type: 'version', id: 'data', value }).preview
  assert.equal(preview.past.length, 2)
  assert.equal(preview.present.label, 'data set to version v1.05-rc')
  assert.equal(applyEdit(preview, { type: 'version', id: 'data', value: ' 1.05-rc ' }).preview, preview, 'leaving the field sends the value again')
  // Every keystroke starts from the value before the first one, so typing the old
  // value again leaves nothing behind, not even the ended statement.
  const back = applyEdit(preview, { type: 'version', id: 'data', value: '1' }).preview
  assert.equal(back.past.length, 1)
  assert.equal(nodeOf(back, 'data').evidence, 'observed')
  preview = applyEdit(sealStep(preview), { type: 'version', id: 'data', value: '3' }).preview
  assert.equal(preview.past.length, 3)
  assert.equal(nodeOf(undoEdit(preview), 'data').version, '1.05-rc')
  assert.equal(nodeOf(undoEdit(undoEdit(preview)), 'data').version, '1')
})

test('EG-16: every other problem names the reason and changes nothing', () => {
  const preview = createPreview(lab({ complete: false }, [{ scope: 'demo', id: 'gone', state: 'deleted', groups: [] }]), {})
  const cases = [
    [{ type: 'addInput', id: 'plot', group: 0, input: '' }, /^Enter the id of a node\.$/],
    [{ type: 'addInput', id: 'plot', group: 0, input: 'nope' }, /^No node has this id\./],
    [{ type: 'addInput', id: 'plot', group: 0, input: ' data ' }, /^This group already has that input\.$/],
    [{ type: 'addGroup', id: 'plot', mode: 'any-of', input: 'nope' }, /^No node has this id\./],
    [{ type: 'delete', id: 'data', confirmed: false }, /^The manifest is incomplete, so a deletion needs its own confirmation\./],
    [{ type: 'delete', id: 'gone', confirmed: true }, /^This node is deleted\./],
    [{ type: 'return', id: 'gone', kind: 'restore', to: '' }, /^Enter the version that is there now\.$/],
    [{ type: 'addNode', newId: '', version: '1' }, /^Enter an id for the new node\.$/, 'newId'],
    [{ type: 'addNode', newId: 'data', version: '1' }, /^A node with this id already exists\.$/, 'newId'],
    [{ type: 'addNode', newId: 'x'.repeat(201), version: '1' }, /^Use at most 200 characters\.$/, 'newId'],
    [{ type: 'addNode', newId: 'x', version: 'v'.repeat(201) }, /^Use at most 200 characters\.$/, 'version'],
  ]
  for (const [command, message, field] of cases) {
    const result = applyEdit(preview, command)
    assert.match(result.problem.message, message, JSON.stringify(command))
    assert.equal(result.problem.field, field)
    assert.equal(result.preview, preview)
  }
  const complete = createPreview(lab(), {})
  assert.equal(applyEdit(complete, { type: 'addNode', newId: 'x', version: '' }).problem.field, 'version')
  // Fields keep what was chosen, with the reason.
  const dark = edit(preview, { type: 'version', id: 'data', value: '' }, { type: 'evidence', id: 'data', value: 'unobserved' })
  const whole = applyEdit(dark, { type: 'complete', value: true })
  assert.match(whole.problem.message, /^1 node has no version: data\. Enter it first\.$/)
  assert.deepEqual(editorView(whole.preview, null).complete, { value: true, problem: whole.problem.message })
  assert.equal(whole.preview.present.snapshot.complete, false)
  assert.match(applyEdit(preview, { type: 'evidence', id: 'data', value: 'unobserved' }).problem.message, /^A node that was not observed has no version\./)
})

// ── The library's rules hold in the copy ─────────────────────────────────────

test('EG-16: an edit never keeps evidence or an approval that it took the ground from', () => {
  // An observed node that is edited is not observed any more.
  let preview = createPreview(createSession('evidence'), { revision: 1 })
  assert.equal(statusIn(preview, 'mirror-feed'), 'fresh')
  preview = edit(preview, { type: 'version', id: 'mirror-feed', value: '2' })
  assert.equal(nodeOf(preview, 'mirror-feed').evidence, undefined)
  assert.equal(statusIn(preview, 'mirror-feed'), 'unknown')
  assert.match(preview.present.note, /^The statement “observed” ended/)

  // Typing an approved version does not approve a new incarnation. A re-verification does.
  preview = edit(createPreview(createSession('restore'), { revision: 2 }), { type: 'approvedVersion', id: 'signed-summary', input: 'source-archive', value: '6' })
  preview = edit(preview, { type: 'approvedVersion', id: 'signed-summary', input: 'source-archive', value: '7' })
  assert.equal(statusIn(preview, 'signed-summary'), 'reverify')
  assert.match(editorView(preview, 'signed-summary').node.groups[0].inputs[0].now, /came back as a new incarnation\. The approval does not count\.$/)
  preview = edit(preview, { type: 'approveCurrent', id: 'signed-summary', input: 'source-archive' })
  assert.equal(statusIn(preview, 'signed-summary'), 'fresh')

  // A new input has no approval, so the node is not certified by adding it.
  preview = edit(createPreview(lab(), {}), { type: 'addNode', newId: 'extra', version: '1' }, { type: 'addInput', id: 'plot', group: 0, input: 'extra' })
  assert.deepEqual(nodeOf(preview, 'plot').groups[0].inputs[1], { id: 'extra', consumedVersion: null })
  assert.equal(statusIn(preview, 'plot'), 'unknown')
  assert.deepEqual(editorView(preview, 'extra').effects.items.map((item) => [item.id, item.before, item.after]), [
    ['plot', 'Fresh', 'Unknown'],
    ['report', 'Fresh', 'Possible impact'],
    ['extra', 'New node', 'Fresh'],
  ])
})

test('EG-16: a node that comes back in the copy follows the lineage rules of EG-14b', () => {
  const gone = edit(createPreview(lab(), {}), { type: 'delete', id: 'plot' })
  assert.equal(editorView(gone, 'plot').node.recorded, true)
  const same = edit(gone, { type: 'return', id: 'plot', kind: 'restore', to: '1' })
  assert.deepEqual(nodeOf(same, 'plot').groups, [{ mode: 'all-of', inputs: [{ id: 'data', consumedVersion: '1' }] }])
  assert.match(same.present.note, /back as they were approved/)

  for (const command of [{ kind: 'reappear', to: '1' }, { kind: 'restore', to: '2' }]) {
    let other = edit(gone, { type: 'return', id: 'plot', ...command })
    assert.equal(nodeOf(other, 'plot').lineage, 'unresolved')
    assert.equal(editorView(other, 'plot').node.unresolvedLineage, true)
    assert.match(other.present.note, /does not count as a source/)
    assert.notEqual(statusIn(other, 'plot'), 'fresh')
    const declared = edit(other, { type: 'addGroup', id: 'plot', mode: 'all-of', input: 'data' }, { type: 'approveCurrent', id: 'plot', input: 'data' })
    assert.equal(statusIn(declared, 'plot'), 'fresh')
    assert.equal(statusIn(edit(other, { type: 'declareSource', id: 'plot' }), 'plot'), 'fresh')
  }
  const alone = edit(createPreview(lab(), {}), { type: 'removeInput', id: 'plot', group: 0, input: 'data' })
  assert.match(alone.present.note, /counts as a source/)
})

/** A random command, valid or not, about a small set of ids. */
function randomCommand(rng, preview) {
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const { nodes } = preview.present.snapshot
  const node = pick(nodes)
  const id = node.id
  const groups = node.groups ?? []
  const group = groups.length === 0 ? 0 : Math.floor(rng() * groups.length)
  const inputs = groups.flatMap((item) => item.inputs.map((input) => input.id))
  const input = inputs.length > 0 && rng() < 0.8 ? pick(inputs) : pick(nodes).id
  const live = node.state !== 'deleted'
  const options = [
    { type: 'version', id, value: pick(['', '1', '2', '3']) },
    { type: 'evidence', id, value: pick(live ? ['', 'observed', 'unobserved'] : ['', 'confirmedAbsent', 'observed']) },
    { type: 'complete', value: rng() < 0.5 },
    { type: 'delete', id, confirmed: rng() < 0.6 },
    { type: 'return', id, kind: pick(['restore', 'reappear']), to: pick(['', '1', '2']) },
    { type: 'addNode', newId: pick(['', 'n1', 'n2', 'n3', id]), version: pick(['', '1']) },
    { type: 'addGroup', id, mode: pick(['all-of', 'any-of']), input: pick(['', 'nope', input]) },
  ]
  if (groups.length > 0) {
    options.push({ type: 'addInput', id, group, input: pick(['', 'nope', input, pick(nodes).id]) }, { type: 'groupMode', id, group, mode: pick(['all-of', 'any-of']) })
    options.push({ type: 'removeInput', id, group, input: pick(groups[group].inputs).id })
  }
  if (inputs.length > 0) options.push({ type: 'approvedVersion', id, input: pick(inputs), value: pick(['', '1', '2']) }, { type: 'approveCurrent', id, input: pick(inputs) })
  if (live) options.push({ type: 'declareSource', id })
  return pick(options)
}

test('EG-16 oracle: on random edits the explained problems are exactly the refusals of the library', () => {
  const rng = makeRng(16)
  const seen = { refused: new Set(), accepted: new Set() }
  for (let walk = 0; walk < 60; walk++) {
    let preview = createPreview(rng() < 0.5 ? createSession(SMALL[walk % SMALL.length]) : lab({ complete: rng() < 0.5 }), {})
    const reports = preview.present.snapshot.danglingReferences === 'report'
    for (let k = 0; k < 25; k++) {
      const command = randomCommand(rng, preview)
      const { snapshot } = preview.present
      const text = JSON.stringify(snapshot)
      const problem = problemOf(snapshot, command)
      let next = null
      try {
        // The same command, without the explanation in front of it.
        next = perform(snapshot, command)
        lib.evaluateAlternatives(next)
      } catch {
        next = null
      }
      assert.equal(problem === null, next !== null, `${JSON.stringify(command)} on ${text}: ${problem}`)
      assert.equal(JSON.stringify(snapshot), text, 'the copy before the edit is not changed')
      ;(next === null ? seen.refused : seen.accepted).add(command.type)
      const result = applyEdit(preview, command)
      if (next !== null) {
        // What the explorer shows is a fresh evaluation of the whole copy.
        assert.equal(result.problem, null)
        const evaluation = lib.evaluateAlternatives(result.preview.present.snapshot)
        const view = buildView(previewSession(result.preview), all)
        assert.equal(view.counts.affected, evaluation.affected.length)
        assert.deepEqual(new Set(view.list.rows.filter((row) => row.status === 'fresh' || row.status === 'preserved').map((row) => row.id)), new Set(evaluation.fresh))
      }
      preview = sealStep(result.preview)
      if (!reports) assert.ok(!('danglingReferences' in preview.present.snapshot && preview.present.snapshot.danglingReferences === 'report'))
    }
  }
  for (const type of ['addGroup', 'addInput', 'addNode', 'complete', 'delete', 'evidence', 'return', 'version']) assert.ok(seen.refused.has(type), `refused ${type}`)
  assert.equal(seen.accepted.size, 13, [...seen.accepted].join())
})

// ── Undo, redo, reset ────────────────────────────────────────────────────────

test('EG-16 acceptance: undo and redo walk through every state exactly, and reset can be undone', () => {
  const rng = makeRng(1616)
  const stateOf = (preview) => JSON.stringify([preview.present.snapshot, preview.present.drafts])
  for (let walk = 0; walk < 25; walk++) {
    let preview = createPreview(createSession(SMALL[walk % SMALL.length]), {})
    const states = [stateOf(preview)]
    for (let k = 0; k < 30; k++) {
      const next = sealStep(applyEdit(preview, randomCommand(rng, preview)).preview)
      if (next.past.length > preview.past.length) states.push(stateOf(next))
      else assert.equal(stateOf(next), stateOf(preview))
      preview = next
    }
    const end = preview
    for (let k = states.length - 1; k >= 0; k--) {
      assert.equal(stateOf(preview), states[k])
      assert.equal(canUndo(preview), k > 0)
      preview = undoEdit(preview)
    }
    assert.equal(hasEdits(preview), false)
    for (let k = 1; k < states.length; k++) {
      preview = redoEdit(preview)
      assert.equal(stateOf(preview), states[k])
    }
    assert.equal(canRedo(preview), false)
    assert.equal(stateOf(preview), stateOf(end))
    const reset = resetEdits(end)
    assert.equal(stateOf(reset), states[0])
    assert.equal(stateOf(undoEdit(reset)), stateOf(end))
  }
})

test('EG-16: a new edit clears redo, and undo keeps the last 100 steps and says so', () => {
  let preview = createPreview(lab(), {})
  for (let i = 2; i < 2 + PREVIEW_CAPS.steps + 5; i++) preview = edit(preview, { type: 'version', id: 'data', value: String(i) })
  assert.equal(preview.past.length, PREVIEW_CAPS.steps)
  assert.equal(preview.dropped, 5)
  assert.equal(editorView(preview, null).droppedText, 'Only the last 100 edits can be undone. Reset still goes back to the start.')
  assert.equal(nodeOf(resetEdits(preview), 'data').version, '1')
  preview = undoEdit(preview)
  assert.equal(canRedo(preview), true)
  assert.equal(canRedo(edit(preview, { type: 'version', id: 'data', value: 'x' })), false)
  // An edit that changes nothing is not a step.
  assert.equal(applyEdit(preview, { type: 'version', id: 'data', value: nodeOf(preview, 'data').version }).preview, preview)
})

test('EG-16: undo steps share every node that did not change, and a large copy stays usable', () => {
  const preview = createPreview(createSession('stress-chain'), {})
  const next = edit(preview, { type: 'version', id: 'step-00005', value: '2' })
  const [a, b] = [preview.present.snapshot.nodes, next.present.snapshot.nodes]
  assert.equal(b.length, 20_000)
  assert.deepEqual(b.map((node, i) => (node === a[i] ? -1 : i)).filter((i) => i !== -1), [5])
  const editor = editorView(next, 'step-00005')
  assert.equal(editor.live, false)
  assert.equal(editor.suggestions.length, PREVIEW_CAPS.suggestions)
  assert.ok(editor.effects.items.length <= PREVIEW_CAPS.listedEffects)
})

// ── Export ───────────────────────────────────────────────────────────────────

test('EG-16: an export is marked as an edited copy, holds the last valid copy, and loads again', () => {
  const session = createSession('evidence')
  let preview = edit(createPreview(session, { revision: 1 }), { type: 'version', id: 'partner-feed', value: '1' })
  preview = applyEdit(preview, { type: 'evidence', id: 'old-ledger', value: '' }).preview
  const wrong = applyEdit(sealStep(preview), { type: 'evidence', id: 'draft-note', value: 'unobserved' }).preview
  const { name, text, leftOut, loadable } = exportCopy(wrong)
  assert.deepEqual([name, leftOut, loadable], ['edited-preview-copy.json', 1, true])
  const file = JSON.parse(text)
  assert.equal(file.note, PREVIEW_EXPORT_NOTE)
  assert.deepEqual(file.basedOn, { title: session.title, revision: 1, reading: 'recorded', whatIfChanges: 0 })
  assert.deepEqual(file.snapshot, preview.present.snapshot)
  const loaded = createSessionFromText(text)
  assert.equal(loaded.title, 'Pasted copy from an edited preview')
  assert.match(loaded.summary, /never recorded as evidence/)
  assert.deepEqual(statusesOf(loaded), statusesOf(previewSession(preview)))
})

test('EG-16: the preview cannot write anywhere by itself', () => {
  const read = (name) => readFileSync(new URL(`../demo/${name}`, import.meta.url), 'utf8')
  for (const name of ['app.js', 'dom.js', 'edit-panel.js', 'model.js', 'preview.js']) {
    const text = read(name)
    assert.ok(!/localStorage|sessionStorage|indexedDB|document\.cookie|showSaveFilePicker|from 'node:/.test(text), `${name} keeps nothing`)
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/.test(text), `${name} sends nothing`)
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/.test(text), `${name} never writes markup from text`)
    // The one way out is the file that a person asks for.
    assert.equal((text.match(/createObjectURL/g) ?? []).length, name === 'app.js' ? 1 : 0, name)
  }
  const saveCopy = read('app.js').match(/\nfunction saveCopy\(\) \{[\s\S]*?\n\}\n/)[0]
  assert.ok(saveCopy.includes('createObjectURL'))
  // It runs from the Export button and from nowhere else.
  assert.equal(read('app.js').match(/saveCopy/g).length, 2)
  assert.match(read('app.js'), /exportCopy: saveCopy,/)
  assert.equal(read('edit-panel.js').match(/exportCopy/g).length, 2)
  assert.match(read('edit-panel.js'), /'edit-export': exportCopy,/)
})

// ── Evidence, lineage and next steps in the explorer ─────────────────────────

test('EG-16: the evidence and lineage scenarios are listed, linkable and show what EG-14 and EG-14b added', () => {
  assert.deepEqual(EVIDENCE_SCENARIOS.map((scenario) => scenario.id), ['evidence', 'lineage'])
  assert.deepEqual(ALL_SCENARIOS, [...SCENARIOS, ...EVIDENCE_SCENARIOS])
  for (const { id } of EVIDENCE_SCENARIOS) {
    const view = buildView(createSession(id), {})
    assert.deepEqual(parseParams(formatParams({ kind: 'scenario', id }, view.state)).source, { kind: 'scenario', id })
  }
  const view = buildView(createSession('evidence'), {})
  assert.deepEqual(
    view.list.rows.map((row) => [row.id, row.status, row.evidence.label]),
    [
      ['old-ledger', 'deleted', 'Removal confirmed'],
      ['partner-feed', 'unknown', 'Not observed'],
      ['mirror-feed', 'fresh', 'Observed'],
      ['tax-report', 'invalid', 'Observed'],
      ['daily-dash', 'preserved', 'Observed'],
      ['partner-view', 'unknown', 'Observed'],
      ['draft-note', 'unknown', 'No evidence stated'],
    ],
  )
  assert.deepEqual(view.graph.nodes.map((node) => node.evidence.key), view.list.rows.map((row) => row.evidence.key))
  assert.match(view.notices[0].text, /Evidence: observed 4, not observed 1, removal confirmed 1, no evidence stated 1\.$/)
  assert.equal(statusesOf(createSession('evidence'), { revision: 2 })['draft-note'], 'fresh')
  // A complete manifest speaks for its nodes, so nothing is said about them one by one.
  assert.ok(buildView(createSession('pipeline'), {}).list.rows.every((row) => row.evidence === null))
  const partial = createSessionFromText(JSON.stringify({ scope: 'demo', complete: false, nodes: [{ scope: 'demo', id: 'x', state: 'deleted', groups: [] }] }))
  assert.equal(buildView(partial, {}).list.rows[0].evidence.label, 'Removal not confirmed')

  const lineage = createSession('lineage')
  assert.deepEqual([2, 4, 5].map((revision) => statusesOf(lineage, { revision }).plot), ['fresh', 'unknown', 'fresh'])
  const open = buildView(lineage, {})
  assert.deepEqual(open.graph.nodes.filter((node) => node.unresolvedLineage).map((node) => node.id), ['plot'])
  const notice = open.notices.find((item) => item.id === 'lineage')
  assert.equal(notice.select, 'plot')
  assert.match(notice.text, /^1 node came back without a usable record of what it was built from: plot\. It counts as unknown, not as a source/)
  assert.ok(buildView(lineage, { revision: 5 }).notices.every((item) => item.id !== 'lineage'))
})

test('EG-16: every node that is not certified has a next step, and a certified one has none', () => {
  const codes = new Set()
  const checkSession = (session, revision) => {
    for (const { id, status } of buildView(session, { ...all, revision }).list.rows) {
      const { explanation } = buildView(session, { revision, select: id })
      const where = `${session.title} r${revision} ${id}`
      for (const step of explanation.next.steps) {
        codes.add(step.code)
        assert.ok(step.text.length > 20 && !step.text.includes('undefined'), where)
        assert.ok(step.target === null || step.target in statusesOf(session, { revision }), where)
      }
      if (status === 'fresh' || status === 'preserved') assert.deepEqual(explanation.next, { steps: [], more: 0 }, where)
      else if (status !== 'deleted') assert.ok(explanation.next.steps.length > 0, where)
    }
  }
  for (const id of SMALL) {
    const session = createSession(id)
    for (let revision = 0; revision <= session.head; revision++) checkSession(session, revision)
  }
  const rng = makeRng(7)
  for (let walk = 0; walk < 40; walk++) {
    let preview = createPreview(createSession(SMALL[walk % SMALL.length]), {})
    for (let k = 0; k < 12; k++) preview = sealStep(applyEdit(preview, randomCommand(rng, preview)).preview)
    checkSession(previewSession(preview), 0)
  }
  assert.deepEqual([...codes].sort(), [
    'confirmRemoval', 'declareDependencies', 'declareInput', 'findVersion', 'groundCycle', 'observe', 'observeInput', 'replaceInput', 'reverify', 'startUpstream', 'stateEvidence',
  ].concat(codes.has('review') ? ['review'] : []).sort())

  const step = (id, revision, select) => buildView(createSession(id), { revision, select }).explanation.next.steps
  assert.deepEqual(step('lineage', 4, 'plot').map((item) => item.code), ['declareDependencies'])
  assert.deepEqual(step('lineage', 4, 'report').map((item) => [item.code, item.target]), [['reverify', 'plot']])
  assert.deepEqual(step('evidence', 1, 'partner-feed').map((item) => item.code), ['observe'])
  assert.deepEqual(step('evidence', 1, 'draft-note').map((item) => item.code), ['stateEvidence'])
  assert.deepEqual(step('evidence', 1, 'tax-report').map((item) => [item.code, item.target]), [['replaceInput', 'old-ledger']])
})
