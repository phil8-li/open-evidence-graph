// The edit panel of the preview: fields for one node and for the whole copy.
// It holds no data of its own. It turns `editorView` from ./preview.js into
// elements and input into commands. Text is always written with textContent.

import { $, el, icon, isAvailable, number, replace, setAvailable, statusChip } from './dom.js'

const TYPING_DELAY = 350
const RULES = [
  ['all-of', 'All of these are required (all-of)'],
  ['any-of', 'Any one of these is enough (any-of)'],
]

const hiddenText = (text) => el('span', { class: 'visually-hidden', text })
const options = (list) => list.map(([value, text]) => el('option', { value, text }))

/**
 * `run(command, options)` applies a command and returns the problem or `null`.
 * `options.done` ends a run of keystrokes; `options.focus` lists the keys that
 * can take the focus afterwards, best first.
 */
export function createEditPanel({ run, undo, redo, reset, exportCopy, discard, selectNode }) {
  const panel = $('edit')
  const body = $('edit-node')
  // Problems of the small forms that add or delete something, by form.
  const formProblems = new Map()
  let model = null
  let shape = null
  let updates = []
  let timer = 0
  let pending = null
  let unsent = false // typed, but not in the copy yet

  // ── Building blocks ────────────────────────────────────────────────────────

  /** A labelled control with a hint and an error line that it is described by. */
  function field(id, label, control, extra = null) {
    const hint = el('p', { class: 'field-hint', id: `${id}-hint` })
    const problem = el('p', { class: 'field-problem', id: `${id}-problem`, hidden: true })
    control.id = id
    const show = (hintText, problemText) => {
      hint.textContent = hintText
      hint.hidden = hintText === ''
      problem.hidden = problemText === ''
      if (problem.dataset.text !== problemText) {
        problem.dataset.text = problemText
        replace(problem, ...(problemText === '' ? [] : [icon('circle-x'), el('span', { text: problemText })]))
      }
      const described = [problemText !== '' && problem.id, hintText !== '' && hint.id].filter(Boolean).join(' ')
      if (described === '') control.removeAttribute('aria-describedby')
      else control.setAttribute('aria-describedby', described)
      if (problemText === '') control.removeAttribute('aria-invalid')
      else control.setAttribute('aria-invalid', 'true')
    }
    const labelNode = el('label', { for: id })
    labelNode.append(...(Array.isArray(label) ? label : [label]))
    return { node: el('div', { class: 'field' }, labelNode, extra === null ? control : el('div', { class: 'field-row' }, control, ...extra), problem, hint), show }
  }

  /** Write the value of a control, but never under the hands of the person who types. */
  function setValue(control, value, force) {
    if (control.value !== value && (force || document.activeElement !== control)) control.value = value
  }

  const textInput = (key, attributes = {}) =>
    el('input', { type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', 'data-fk': key, ...attributes })
  const button = (key, attributes, ...children) => el('button', { type: 'button', class: 'button button--small', 'data-fk': key, ...attributes }, ...children)

  // ── Typed values: applied live, one undo step per field ────────────────────

  // Pressing the mouse somewhere else leaves the field first. Drawing the page
  // again at that moment would replace the thing under the pointer, and the click
  // would be lost. So the value waits for the click, and applies just before it.
  let pointerDown = false
  let held = false
  const release = () => held && send(true)
  window.addEventListener('pointerdown', () => { pointerDown = true }, true)
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, () => {
      pointerDown = false
      window.setTimeout(release, 0)
    }, true)
  }
  window.addEventListener('click', (event) => {
    // A checkbox has already switched when its click arrives. Drawing it now would
    // switch it back, so here the value applies after the click.
    if (!event.target.closest('input[type=checkbox], label')) release()
  }, true)

  function send(done) {
    window.clearTimeout(timer)
    if (pending === null) return
    const { control, command, value = control.value } = pending
    if (done) pending = null
    held = false
    unsent = false
    run({ ...command, value }, { done, force: done })
  }
  function typed(control, command) {
    control.addEventListener('input', () => {
      window.clearTimeout(timer)
      pending = { control, command }
      unsent = true
      if (model.live) timer = window.setTimeout(() => send(false), TYPING_DELAY)
    })
    control.addEventListener('change', () => {
      window.clearTimeout(timer)
      pending = { control, command, value: control.value }
      unsent = true
      if (pointerDown) held = true
      else send(true)
    })
    control.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      pending = { control, command }
      send(true)
    })
  }

  let problemField = null
  /** A small form: a problem stays next to its field until the person edits it. */
  function submit(slot, control, command, focus) {
    const problem = run(command, { focus })
    if (problem === null) formProblems.delete(slot)
    else {
      formProblems.set(slot, problem.message)
      problemField = problem.field ?? null
      refresh()
      ;(problemField === 'version' ? newVersion : control).focus()
    }
    return problem === null
  }
  const clearProblem = (slot) => {
    if (!formProblems.delete(slot)) return
    refresh()
  }

  // ── Node form ──────────────────────────────────────────────────────────────

  function evidenceField(node) {
    const control = el('select', { 'data-fk': 'edit-evidence' }, ...options(node.evidence.options))
    control.addEventListener('change', () => run({ type: 'evidence', id: node.id, value: control.value }, { done: true, force: true }))
    const part = field('edit-evidence', 'Evidence', control)
    updates.push((next) => {
      control.value = next.node.evidence.value
      part.show(next.node.evidence.hint, next.node.evidence.problem)
    })
    return part.node
  }

  function versionField(node) {
    const control = textInput('edit-version')
    typed(control, { type: 'version', id: node.id })
    const part = field('edit-version', 'Version', control)
    updates.push((next, force) => {
      setValue(control, next.node.version.value, force)
      part.show([next.node.version.hint, next.live ? '' : 'This copy is large: a value applies when you leave the field, and an edit can take a few seconds.'].filter(Boolean).join(' '), next.node.version.problem)
    })
    return part.node
  }

  function inputRow(node, group, input, at) {
    const place = `${group.index}-${at}`
    const control = textInput(`edit-approved-${place}`)
    typed(control, { type: 'approvedVersion', id: node.id, input: input.id })
    const approve = button(`edit-approve-${place}`, {}, 'Approve current', hiddenText(` version of ${input.id}`))
    approve.addEventListener('click', () => {
      if (isAvailable(approve)) run({ type: 'approveCurrent', id: node.id, input: input.id }, { done: true, force: true })
    })
    const remove = button(`edit-remove-${place}`, { class: 'button button--small button--quiet' }, 'Remove', hiddenText(` input ${input.id}`))
    remove.addEventListener('click', () => {
      const focus = [`edit-remove-${group.index}-${at}`, `edit-remove-${group.index}-${at - 1}`, `edit-add-${group.index}`, 'edit-group-input']
      // After the removal the next input has this place. The last one has none.
      run({ type: 'removeInput', id: node.id, group: group.index, input: input.id }, { done: true, focus: at + 1 < group.inputs.length ? focus : focus.slice(1) })
    })
    const part = field(`edit-approved-${place}`, ['Approved version', hiddenText(` of ${input.id}`)], control, [approve, remove])
    updates.push((next, force) => {
      const now = next.node.groups[group.index].inputs[at]
      setValue(control, now.approved, force)
      part.show(now.now, now.problem)
      setAvailable(approve, now.canApprove)
    })
    return el('li', { class: 'edit-input' }, el('span', { class: 'edit-input__id mono', text: input.id }), part.node)
  }

  function addInputForm(node, group) {
    const slot = `input-${group.index}`
    const control = textInput(`edit-add-${group.index}`, { list: 'edit-ids' })
    const add = () => submit(slot, control, { type: 'addInput', id: node.id, group: group.index, input: control.value }, [`edit-add-${group.index}`])
    const part = field(`edit-add-${group.index}`, [`Add an input`, hiddenText(` to group ${group.index + 1}`)], control, [
      (() => {
        const action = button(`edit-add-button-${group.index}`, {}, 'Add', hiddenText(` input to group ${group.index + 1}`))
        action.addEventListener('click', add)
        return action
      })(),
    ])
    onEnter(control, add)
    control.addEventListener('input', () => clearProblem(slot))
    updates.push(() => part.show('A new input has no approved version yet.', formProblems.get(slot) ?? ''))
    return part.node
  }

  function onEnter(control, action) {
    control.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      action()
    })
  }

  function groupForm(node, group) {
    const rule = el('select', { 'data-fk': `edit-rule-${group.index}` }, ...options(RULES))
    rule.addEventListener('change', () => run({ type: 'groupMode', id: node.id, group: group.index, mode: rule.value }, { done: true }))
    const part = field(`edit-rule-${group.index}`, ['Rule', hiddenText(` of group ${group.index + 1}`)], rule)
    updates.push((next) => {
      rule.value = next.node.groups[group.index].mode
      part.show('', '')
    })
    return el(
      'fieldset',
      { class: 'edit-group' },
      el('legend', { text: `Group ${group.index + 1}` }),
      part.node,
      el('ul', { class: 'edit-inputs' }, ...group.inputs.map((input, at) => inputRow(node, group, input, at))),
      addInputForm(node, group),
    )
  }

  function addGroupForm(node) {
    const rule = el('select', { 'data-fk': 'edit-group-rule', id: 'edit-group-rule' }, ...options(RULES))
    const control = textInput('edit-group-input', { list: 'edit-ids' })
    const add = () => submit('group', control, { type: 'addGroup', id: node.id, mode: rule.value, input: control.value }, [`edit-add-${node.groups.length}`])
    const action = button('edit-group-button', {}, 'Add group')
    action.addEventListener('click', add)
    onEnter(control, add)
    control.addEventListener('input', () => clearProblem('group'))
    const part = field('edit-group-input', 'First input', control, [action])
    updates.push(() => part.show('', formProblems.get('group') ?? ''))
    return el(
      'fieldset',
      { class: 'edit-group edit-group--new' },
      el('legend', { text: node.groups.length === 0 ? 'Add dependencies' : 'Add another group' }),
      el('div', { class: 'field' }, el('label', { for: 'edit-group-rule', text: 'Rule' }), rule),
      part.node,
    )
  }

  function deleteForm(node) {
    const confirmed = el('input', { type: 'checkbox', id: 'edit-confirmed', 'data-fk': 'edit-confirmed' })
    const action = button('edit-delete', {}, icon('trash-2'), el('span', {}, 'Delete ', el('span', { class: 'mono', text: node.id })))
    const problem = el('p', { class: 'field-problem', id: 'edit-delete-problem', hidden: true })
    action.addEventListener('click', () =>
      submit('delete', node.needsConfirmation ? confirmed : action, { type: 'delete', id: node.id, confirmed: node.needsConfirmation && confirmed.checked }, ['edit-node-title']),
    )
    confirmed.addEventListener('change', () => clearProblem('delete'))
    updates.push(() => {
      const text = formProblems.get('delete') ?? ''
      problem.hidden = text === ''
      replace(problem, ...(text === '' ? [] : [icon('circle-x'), el('span', { text })]))
      for (const [name, value] of [['aria-describedby', problem.id], ['aria-invalid', 'true']]) {
        if (text === '') confirmed.removeAttribute(name)
        else confirmed.setAttribute(name, value)
      }
    })
    return el(
      'div',
      { class: 'edit-delete' },
      node.needsConfirmation && el('label', { class: 'check', for: 'edit-confirmed' }, confirmed, el('span', { text: 'The owner confirmed that it was removed' })),
      problem,
      action,
    )
  }

  function returnForm(node) {
    const control = textInput('edit-return')
    control.value = node.lastVersion
    const bring = (kind) => submit('return', control, { type: 'return', id: node.id, kind, to: control.value }, ['edit-node-title'])
    const restore = button('edit-restore', {}, 'Restore the same thing')
    const reappear = button('edit-reappear', {}, 'Something new appeared')
    restore.addEventListener('click', () => bring('restore'))
    reappear.addEventListener('click', () => bring('reappear'))
    control.addEventListener('input', () => clearProblem('return'))
    const part = field('edit-return', 'Version that is there now', control)
    updates.push(() =>
      part.show(
        node.recorded
          ? 'Restoring the deleted version brings back its recorded dependencies. Any other return leaves them unknown.'
          : 'Its dependencies were not recorded, so they stay unknown after a return.',
        formProblems.get('return') ?? '',
      ),
    )
    return el('div', { class: 'edit-return' }, part.node, el('div', { class: 'actions' }, restore, reappear))
  }

  function buildNode(node) {
    const title = el('h3', { id: 'edit-node-title', tabindex: '-1', 'data-fk': 'edit-node-title' })
    if (node === null) {
      title.textContent = 'No node selected'
      return [title, el('p', { class: 'muted', text: 'Select a node in the list or the graph to edit it.' })]
    }
    title.append(node.live ? 'Edit ' : 'Deleted: ', el('span', { class: 'mono', text: node.id }))
    const status = el('p', { class: 'edit-node__status' })
    updates.push((next) => replace(status, statusChip(next.node.status, next.node.statusLabel, next.node.icon)))
    const head = el('div', { class: 'edit-node__head' }, title, status)
    if (!node.live) return [head, returnForm(node), evidenceField(node)]
    const parts = [head, el('div', { class: 'edit-pair' }, versionField(node), evidenceField(node))]
    if (node.unresolvedLineage) {
      const none = button('edit-source', {}, 'Declare that it has none')
      none.addEventListener('click', () => run({ type: 'declareSource', id: node.id }, { done: true, focus: ['edit-group-input'] }))
      parts.push(
        el('div', { class: 'edit-lineage' }, icon('status-unknown'), el('div', {}, el('p', { class: 'notice__title', text: 'Dependencies not known' }), el('p', { text: 'Add what this node was built from, or declare that it was built from nothing.' })), none),
      )
    } else if (node.groups.length === 0) parts.push(el('p', { class: 'muted', text: 'It has no dependencies, so it counts as a source.' }))
    parts.push(...node.groups.map((group) => groupForm(node, group)), addGroupForm(node), deleteForm(node))
    return parts
  }

  const shapeOf = (node) =>
    node === null ? 'none' : JSON.stringify([node.id, node.live, node.unresolvedLineage, node.needsConfirmation, node.recorded, node.groups.map((group) => group.inputs.map((input) => input.id))])

  // ── Whole copy ─────────────────────────────────────────────────────────────

  const complete = $('edit-complete')
  complete.addEventListener('change', () => {
    const value = complete.checked
    // Flush any pending typed edit before toggling `complete`, so a form
    // rebuild triggered by the toggle never discards what the person typed.
    if (pending !== null) send(true)
    run({ type: 'complete', value }, { done: true })
  })
  const newId = $('edit-new-id')
  const newVersion = $('edit-new-version')
  $('edit-new').addEventListener('submit', (event) => {
    event.preventDefault()
    const command = { type: 'addNode', newId: newId.value, version: newVersion.value }
    if (submit('node', newId, command, ['edit-node-title'])) {
      newId.value = ''
      newVersion.value = ''
    }
  })
  for (const control of [newId, newVersion]) control.addEventListener('input', () => clearProblem('node'))

  const actions = { 'edit-undo': undo, 'edit-redo': redo, 'edit-reset': reset, 'edit-export': exportCopy, 'edit-discard': discard }
  for (const [id, action] of Object.entries(actions)) {
    $(id).addEventListener('click', (event) => {
      if (isAvailable(event.currentTarget)) action()
    })
  }
  panel.addEventListener('click', (event) => {
    const pick = event.target.closest('[data-select]')
    if (pick) selectNode(pick.dataset.select)
  })

  function describeProblem(node, controls, text) {
    node.hidden = text === ''
    replace(node, ...(text === '' ? [] : [icon('circle-x'), el('span', { text })]))
    for (const control of controls) {
      if (text === '') {
        control.removeAttribute('aria-invalid')
        control.removeAttribute('aria-describedby')
      } else {
        control.setAttribute('aria-invalid', 'true')
        control.setAttribute('aria-describedby', node.id)
      }
    }
  }

  function renderWhole(next) {
    $('edit-basis').textContent = [next.basis, next.converted].filter(Boolean).join(' ')
    setAvailable($('edit-undo'), next.canUndo)
    setAvailable($('edit-redo'), next.canRedo)
    setAvailable($('edit-reset'), next.canReset)
    $('edit-last').textContent = [next.lastEdit, next.droppedText].filter(Boolean).join(' ')
    $('edit-note').hidden = next.note === ''
    $('edit-note').textContent = next.note
    $('edit-problems').hidden = next.problems === 0
    replace(
      $('edit-problems'),
      next.problemText === '' ? null : el('span', { text: `${next.problemText} ` }),
      ...next.problemNodes.map((id) => el('button', { type: 'button', class: 'path__node', 'data-select': id, 'data-fk': `problem:${id}` }, el('span', { class: 'visually-hidden', text: 'Go to ' }), id)),
    )
    complete.checked = next.complete.value
    describeProblem($('edit-complete-problem'), [complete], next.complete.problem)
    const nodeProblem = formProblems.get('node') ?? ''
    describeProblem($('edit-new-problem'), [newId, newVersion], '')
    if (nodeProblem !== '') describeProblem($('edit-new-problem'), [problemField === 'version' ? newVersion : newId], nodeProblem)
    const ids = $('edit-ids')
    if (ids.childElementCount !== next.suggestions.length || ids.lastElementChild?.value !== next.suggestions.at(-1)) {
      replace(ids, ...next.suggestions.map((id) => el('option', { value: id })))
    }
    const { effects } = next
    $('edit-effects-text').textContent =
      effects.total === 0 ? 'No status differs from the start of this copy.' : `${number(effects.total)} ${effects.total === 1 ? 'node has' : 'nodes have'} another status than at the start of this copy.`
    replace(
      $('edit-effects'),
      ...effects.items.map((item) =>
        el(
          'li',
          { class: 'edit-effect' },
          el('button', { type: 'button', class: 'path__node', 'data-select': item.id, 'data-fk': `effect:${item.id}`, text: item.id }),
          el('span', { class: `status status--${item.status}` }, el('span', { class: 'muted', text: `${item.before} → ` }), icon(item.icon), el('span', { text: item.after })),
        ),
      ),
      effects.more > 0 && el('li', { class: 'muted', text: `and ${number(effects.more)} more. Use the status filter of the node list to see them all.` }),
    )
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  /** Update what changed. The node form is rebuilt only when its fields differ. */
  function render(next, force = false) {
    model = next
    const nextShape = shapeOf(next.node)
    if (nextShape !== shape) {
      shape = nextShape
      window.clearTimeout(timer)
      pending = null
      held = false
      unsent = false
      for (const slot of [...formProblems.keys()]) if (slot !== 'node') formProblems.delete(slot)
      updates = []
      replace(body, ...buildNode(next.node))
      force = true
    }
    for (const update of updates) update(next, force)
    renderWhole(next)
  }
  const refresh = () => {
    for (const update of updates) update(model, false)
    renderWhole(model)
  }

  return {
    render,
    /** Forget the form, so that the next copy starts clean. */
    close() {
      window.clearTimeout(timer)
      pending = null
      held = false
      unsent = false
      shape = null
      model = null
      updates = []
      formProblems.clear()
      replace(body)
    },
    contains: (node) => panel.contains(node),
    /** True while typed text has not reached the copy. */
    waiting: () => unsent,
  }
}
