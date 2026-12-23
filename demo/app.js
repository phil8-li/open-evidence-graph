// DOM layer of the explorer demo. All data comes from ./model.js; this file only
// turns a view-model into elements and user input into state changes.
// Text is always written with textContent, never as markup.

import {
  ALL_SCENARIOS,
  APP_STATES,
  DEFAULT_SCENARIO,
  GRAPH_METRICS,
  HARD_CAPS,
  LIMITS,
  PASTE_EXAMPLES,
  buildView,
  createSession,
  createSessionFromText,
  describeFailure,
  formatParams,
  parseParams,
  tryProposal,
  verifyLedger,
} from './model.js'
import { $, ICON, el, icon, isAvailable, number, replace, setAvailable, statusChip, svg } from './dom.js'
import { createEditPanel } from './edit-panel.js'
import { applyEdit, createPreview, editorView, exportCopy, hasEdits, previewSession, redoEdit, resetEdits, sealStep, undoEdit } from './preview.js'

const NARROW = '(max-width: 760px)'

// ── Application state ────────────────────────────────────────────────────────

const app = {
  phase: 'loading', // empty | loading | failure | ready
  source: { kind: 'scenario', id: DEFAULT_SCENARIO },
  pasteText: '',
  session: null,
  state: {},
  view: null,
  failure: null,
  lastFailureText: null,
  recovered: null,
  whatIfError: null,
  verify: null,
  preview: null,
  loadToken: 0,
  origin: null,
  pendingFocus: null,
  lastGraphFocus: null,
  initialState: {},
  /** The edited copy (see preview.js), or `null` in the recorded view. */
  copy: null,
  /** What the page showed before the copy was made. It is never changed. */
  recorded: null,
  /** The last copy that was closed with edits in it, so that it can come back. */
  parked: null,
  copyError: null,
}

const live = $('live')
let liveTimer = 0
function announce(text) {
  // Clearing first makes a repeated message audible again.
  window.clearTimeout(liveTimer)
  live.textContent = ''
  liveTimer = window.setTimeout(() => {
    live.textContent = text
  }, 30)
}

const sourceTitle = (source) => {
  if (source.kind === 'scenario') return ALL_SCENARIOS.find((entry) => entry.id === source.id)?.title ?? 'Scenario'
  if (source.kind === 'example') return `Pasted example: ${PASTE_EXAMPLES[source.id].label}`
  return 'Pasted snapshot'
}

function measureColumns() {
  const width = $('graph-scroll').clientWidth
  if (width === 0) return app.state.columns ?? 6
  const { columnWidth, nodeWidth, padding } = GRAPH_METRICS
  const fit = Math.floor((width - 2 * padding + (columnWidth - nodeWidth)) / columnWidth)
  return Math.max(1, Math.min(HARD_CAPS.columns, fit))
}

// ── Loading ──────────────────────────────────────────────────────────────────

function load(source, initialState = {}, options = {}) {
  parkCopy()
  app.loadToken += 1
  const token = app.loadToken
  app.source = source
  app.phase = source.kind === 'none' ? 'empty' : 'loading'
  app.session = null
  app.view = null
  app.failure = null
  app.whatIfError = null
  app.verify = null
  app.origin = null
  app.preview = options.preview ?? null
  app.initialState = initialState
  if (source.kind === 'example') app.pasteText = PASTE_EXAMPLES[source.id].text
  if (source.kind === 'paste') app.pasteText = source.text
  // The first load of a page runs straight away: index.html already shows the
  // loading state, and the page is complete by the time its load event fires.
  if (options.immediate && source.kind !== 'none' && app.preview !== 'loading') {
    finishLoad(token, source, initialState, options)
    return
  }
  render()
  if (source.kind === 'none') {
    app.recovered = null
    announce('No snapshot is loaded.')
    syncLocation()
    return
  }
  announce(`Loading ${sourceTitle(source)}.`)
  if (app.preview === 'loading') return
  // Let the loading state paint before the synchronous build starts.
  window.setTimeout(() => finishLoad(token, source, initialState), 40)
}

function finishLoad(token, source, initialState, options = {}) {
  if (token !== app.loadToken) return
  try {
    app.session = source.kind === 'scenario' ? createSession(source.id) : createSessionFromText(app.pasteText)
    app.state = { ...initialState }
    app.view = buildView(app.session, app.state)
    app.state = { ...app.view.state }
    app.phase = 'ready'
    app.recovered = app.lastFailureText === null ? null : { failure: app.lastFailureText, title: app.view.scenario.title }
    app.lastFailureText = null
  } catch (error) {
    app.failure = describeFailure(error)
    app.lastFailureText = app.failure.message
    app.recovered = null
    app.session = null
    app.view = null
    app.phase = 'failure'
  }
  render()
  if (app.phase === 'ready') {
    // The graph width is only known once the workspace is visible.
    const columns = measureColumns()
    if (columns !== app.view.state.columns) rebuild({ columns })
    announce(`${app.recovered ? 'Recovered. ' : ''}${app.view.scenario.title} loaded. ${app.view.statusText}`)
    // The button that started this load can be gone with the loading screen.
    if (document.activeElement === document.body && !options.immediate) $('overview-title').focus({ preventScroll: true })
  } else {
    announce(`Failed. ${app.failure.title}: ${app.failure.message}.`)
    $('stage-title')?.focus()
  }
  syncLocation()
}

function rebuild(patch) {
  const next = { ...app.state, ...patch }
  try {
    app.view = buildView(app.session, next)
    app.state = { ...app.view.state }
  } catch (error) {
    app.failure = describeFailure(error)
    app.lastFailureText = app.failure.message
    app.phase = 'failure'
    app.view = null
  }
  render()
  syncLocation()
}

function syncLocation() {
  // A link never carries edits: it stays the link of the recorded view.
  if (app.source.kind === 'paste' || app.copy !== null) return
  const search = formatParams(app.source, app.phase === 'ready' ? app.view.state : null)
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${search}`)
  } catch {
    // A sandboxed frame may refuse; the page still works without a shareable link.
  }
}

// ── Edited copy ──────────────────────────────────────────────────────────────

/** Keep a copy that is being closed, when it has edits in it. */
function parkCopy() {
  if (app.copy === null) return
  if (hasEdits(app.copy)) app.parked = { copy: sealStep(app.copy), recorded: app.recorded }
  app.copy = null
  app.recorded = null
  editPanel.close()
}

/** Show the current copy. The recorded session is not touched. */
function showCopy(patch = {}) {
  app.session = previewSession(app.copy)
  rebuild({ ...patch, revision: 0, mode: 'recorded', proposed: [], compare: false })
}

function startCopy(focus = 'edit-title') {
  if (app.phase !== 'ready' || app.copy !== null) return
  try {
    app.copy = createPreview(app.session, app.state)
  } catch (error) {
    app.copyError = describeFailure(error).message
    render()
    announce(`The copy could not be made: ${app.copyError}.`)
    return
  }
  app.copyError = null
  app.recovered = null
  app.whatIfError = null
  app.recorded = { source: app.source, pasteText: app.pasteText, session: app.session, state: { ...app.state } }
  app.pendingFocus = focus
  showCopy()
  announce('Edited copy open. Edits change this copy only and are not recorded.')
}

function closeCopy() {
  const { session, state } = app.recorded
  const { select, limits, columns } = app.view.state
  const kept = hasEdits(app.copy)
  parkCopy()
  app.session = session
  app.pendingFocus = 'edit-open'
  rebuild({ ...state, select, limits, columns, page: null })
  announce(`Back to the recorded view. ${kept ? 'The edited copy was discarded. You can bring it back until you reload the page.' : 'The copy had no edits.'}`)
}

function bringCopyBack() {
  const { copy, recorded } = app.parked
  app.parked = null
  parkCopy()
  app.loadToken += 1
  Object.assign(app, { copy, recorded, source: recorded.source, pasteText: recorded.pasteText, phase: 'ready', failure: null, lastFailureText: null, recovered: null, whatIfError: null, verify: null, state: { ...recorded.state }, pendingFocus: 'edit-title' })
  showCopy({ select: copy.present.nodeId ?? recorded.state.select })
  const columns = measureColumns()
  if (columns !== app.view.state.columns) rebuild({ columns })
  announce('The edited copy is back.')
}

function runEdit(command, { done = true, focus = null, force = false } = {}) {
  const before = app.copy
  const { preview, problem } = applyEdit(before, command)
  app.copy = done ? sealStep(preview) : preview
  if (preview === before) {
    if (problem === null) renderEdit(app.view, force)
    else announce(`Not applied. ${problem.message}`)
    return problem
  }
  if (problem === null && focus !== null) app.pendingFocus = focus
  app.forceFields = force
  showCopy(command.type === 'addNode' && problem === null ? { select: app.copy.present.nodeId, page: null, filter: null, query: '' } : {})
  if (problem !== null) announce(`Not applied. ${problem.message} The result shows the last valid copy.`)
  else announce(`Copy updated: ${preview.present.label}. ${reviewText()} ${preview.present.note}`)
  return problem
}

const reviewText = () => `${number(app.view.counts.affected)} ${app.view.counts.affected === 1 ? 'node needs' : 'nodes need'} review.`

/** Undo, redo and reset. Shows the node that the step was about. */
function moveInEdits(move, words) {
  const from = app.copy
  app.copy = move(from)
  if (app.copy === from) return
  const step = move === undoEdit ? from.present : app.copy.present
  const { nodeId } = step
  const known = nodeId !== null && app.copy.present.snapshot.nodes.some((node) => node.id === nodeId)
  app.forceFields = true
  showCopy(known ? { select: nodeId, page: null } : {})
  announce(`${words}${move === resetEdits ? '' : `: ${step.label}`}. ${reviewText()}`)
}

/** The only way out of the page. It runs when a person asks for the file. */
function saveCopy() {
  const { name, text, leftOut, loadable } = exportCopy(app.copy)
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = el('a', { href: url, download: name })
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  announce(
    `Exported ${name}. It is marked as an edited preview copy.${leftOut === 0 ? '' : ' Values with a problem are not in it.'}${loadable ? '' : ' It is too large to paste into this page again.'}`,
  )
}

const editPanel = createEditPanel({
  run: runEdit,
  undo: () => moveInEdits(undoEdit, 'Undone'),
  redo: () => moveInEdits(redoEdit, 'Done again'),
  reset: () => moveInEdits(resetEdits, 'All edits reset. Undo brings them back'),
  exportCopy: saveCopy,
  discard: closeCopy,
  selectNode: (id) => select(id, 'edit'),
})

function renderEdit(view, force = false) {
  editPanel.render(editorView(app.copy, view.state.select), force)
}

// ── User actions ─────────────────────────────────────────────────────────────

function select(id, origin) {
  if (app.phase !== 'ready') return
  const patch = { select: id }
  if (origin !== 'list') patch.page = null
  if (origin === 'list' || origin === 'graph') {
    app.origin = `${origin === 'list' ? 'row' : 'gnode'}:${id}`
    app.pendingFocus = app.origin
  }
  if (origin === 'why') app.pendingFocus = 'why-title'
  if (origin === 'edit') app.pendingFocus = 'edit-node-title'
  app.whatIfError = null
  rebuild(patch)
  const explanation = app.view?.explanation
  if (!explanation) return
  announce(`Selected ${explanation.id}: ${explanation.statusLabel}. ${explanation.headline}`)
  if (window.matchMedia(NARROW).matches && origin !== 'why') {
    const title = $(app.copy === null ? 'why-title' : 'edit-node-title')
    title.focus({ preventScroll: true })
    title.scrollIntoView({ block: 'start' })
  }
}

function closeWhy() {
  if (app.phase !== 'ready' || app.view.state.select === null) return
  const back = app.origin
  app.pendingFocus = back
  app.whatIfError = null
  rebuild({ select: null, page: app.view.list.page })
  if (back === null || !findFocus(back)) focusListCursor()
  announce('Explanation closed.')
}

function setRevision(revision) {
  if (app.phase !== 'ready') return
  const head = app.view.history.head
  const next = Math.max(0, Math.min(head, revision))
  if (next === app.view.state.revision) return
  app.whatIfError = null
  rebuild({ revision: next, proposed: [], compareTo: next, compareFrom: Math.max(0, next - 1), compare: undefined, page: null })
  if (app.phase !== 'ready') return
  const row = app.view.history.revisions[next]
  announce(`Revision ${next} of ${head}${row.label ? `: ${row.label}` : ''}. ${app.view.history.modeText} ${reviewText()}`)
}

function setLimit(key, value) {
  const limits = { ...app.view.state.limits, [key]: value }
  rebuild({ limits })
  if (app.phase === 'ready') announce(`${LIMITS[key].label} is now ${number(app.view.state.limits[key])}. ${app.view.statusText}`)
}

function propose(change) {
  const attempt = tryProposal(app.session, app.state, change)
  if (!attempt.ok) {
    app.whatIfError = attempt.error
    render()
    announce(`The library rejected this change: ${attempt.error}.`)
    return
  }
  app.whatIfError = null
  app.pendingFocus = 'why-title'
  rebuild({ proposed: attempt.proposed })
  announce(`What-if applied. ${reviewText()}`)
}

function focusListCursor() {
  const rows = $('node-list').querySelectorAll('.node-row')
  const target = [...rows].find((row) => row.tabIndex === 0) ?? rows[0]
  if (target) target.focus()
  else $('node-list').focus()
}

// ── Rendering: chrome and stage ──────────────────────────────────────────────

function displayState() {
  if (app.phase === 'ready') return app.recovered ? 'recovered' : app.view.status
  return app.phase
}

function renderChrome() {
  const key = displayState()
  const meta = APP_STATES[key]
  const chip = $('app-state')
  chip.dataset.state = key
  $('app-state-icon').setAttribute('href', `${ICON}${meta.icon}`)
  chip.querySelector('.icon').classList.toggle('spin', key === 'loading')
  $('app-state-label').textContent =
    key === 'recovered' ? `${meta.label} · ${APP_STATES[app.view.status].label}` : meta.label
  chip.title = meta.text

  const picker = $('scenario')
  const custom = picker.querySelector('option[value="__custom"]')
  if (app.source.kind === 'scenario') {
    picker.value = app.source.id
    custom.hidden = true
  } else {
    custom.hidden = false
    custom.textContent = app.source.kind === 'none' ? 'No snapshot loaded' : sourceTitle(app.source)
    picker.value = '__custom'
  }
  $('stage').hidden = app.phase === 'ready'
  $('workspace').hidden = app.phase !== 'ready'
  setAvailable($('clear'), app.phase !== 'empty')
  const copying = app.phase === 'ready' && app.copy !== null
  document.title = `${copying ? 'Edited copy · ' : ''}Evidence Graph Explorer · open-evidence-graph`
  for (const tag of document.querySelectorAll('.copy-tag')) tag.hidden = !copying
  for (const id of ['history', 'compare']) $(id).hidden = copying
  $('edit').hidden = !copying
  $('edit-open').hidden = copying
  // The skip link has to lead to something that is on the page.
  const skip = $('skip')
  skip.setAttribute('href', app.phase === 'ready' ? '#node-list' : '#stage-title')
  skip.textContent = app.phase === 'ready' ? 'Skip to the node list' : 'Skip to the message'
}

const parkedButton = () => app.parked !== null && el('button', { type: 'button', class: 'button', 'data-action': 'copy-back', text: 'Bring the edited copy back' })

function renderStage() {
  const card = $('stage-card')
  card.dataset.state = app.phase
  if (app.phase === 'empty') {
    replace(
      card,
      icon('folder-open', 'icon icon--feature'),
      el('h2', { id: 'stage-title', tabindex: '-1', text: 'No snapshot loaded' }),
      el('p', { class: 'muted', text: 'Pick a built-in scenario, or paste your own snapshot JSON. Nothing leaves this page.' }),
      el(
        'div',
        { class: 'stage-actions' },
        el('button', { type: 'button', class: 'button button--primary', 'data-action': 'reset', text: 'Load the default scenario' }),
        el('button', { type: 'button', class: 'button', 'data-action': 'paste', text: 'Paste snapshot JSON' }),
        parkedButton(),
      ),
    )
  } else if (app.phase === 'loading') {
    replace(
      card,
      icon('loader-circle', 'icon icon--feature spin'),
      el('h2', { id: 'stage-title', tabindex: '-1', text: `Loading: ${sourceTitle(app.source)}` }),
      el('p', { class: 'muted', text: 'Building the snapshot, replaying its history and evaluating it with the library.' }),
      el('div', { class: 'progress-track', role: 'progressbar', 'aria-label': 'Loading', 'aria-valuetext': 'In progress' }),
      app.preview === 'loading' &&
        el(
          'div',
          { class: 'stage-actions' },
          el('p', { class: 'muted', text: 'This is a held preview of the loading state.' }),
          el('button', { type: 'button', class: 'button button--primary', 'data-action': 'continue', text: 'Continue loading' }),
        ),
    )
  } else if (app.phase === 'failure') {
    const failure = app.failure
    const editable = app.source.kind === 'paste' || app.source.kind === 'example'
    replace(
      card,
      icon('file-x-2', 'icon icon--feature'),
      el('h2', { id: 'stage-title', tabindex: '-1', text: failure.title }),
      el('p', { class: 'error-label', text: failure.source === 'library' ? 'Library error text' : 'Reason' }),
      el('code', { class: 'error-text', id: 'failure-message', text: failure.message }),
      el('p', { class: 'muted', text: failure.detail }),
      el(
        'div',
        { class: 'stage-actions' },
        editable
          ? el('button', { type: 'button', class: 'button button--primary', 'data-action': 'paste' }, icon('refresh-cw'), el('span', { text: 'Edit and retry' }))
          : el('button', { type: 'button', class: 'button button--primary', 'data-action': 'retry' }, icon('refresh-cw'), el('span', { text: 'Retry' })),
        el('button', { type: 'button', class: 'button', 'data-action': 'reset' }, icon('rotate-ccw'), el('span', { text: 'Reset to the default scenario' })),
        parkedButton(),
      ),
    )
  }
}

// ── Rendering: overview, notices, legend, list ───────────────────────────────

function raiseButton(key, place) {
  const spec = LIMITS[key]
  return el(
    'button',
    { type: 'button', class: 'button button--small', 'data-raise': key, 'data-fk': `raise:${place}:${key}` },
    icon('plus'),
    el('span', { text: `Raise ${key} to ${number(spec.hard)}` }),
  )
}

function renderOverview(view) {
  $('overview-title').textContent = view.scenario.title
  $('overview-summary').textContent = view.scenario.summary
  const items = []
  if (app.recovered) {
    items.push(
      el(
        'div',
        { class: 'notice', 'data-tone': 'recovered' },
        icon('refresh-cw'),
        el(
          'div',
          {},
          el('p', { class: 'notice__title', text: 'Recovered' }),
          el('p', { class: 'notice__text', text: `The earlier input failed with “${app.recovered.failure}”. “${app.recovered.title}” is now loaded.` }),
        ),
        el('div', { class: 'notice__actions' }, el('button', { type: 'button', class: 'button button--small', 'data-dismiss': 'recovered', 'data-fk': 'recovered-dismiss', text: 'Dismiss' })),
      ),
    )
  }
  if (app.copy !== null) {
    items.push(
      el(
        'div',
        { class: 'notice', 'data-tone': 'copy' },
        icon('flag'),
        el('div', {}, el('p', { class: 'notice__title', text: 'Preview of an edited copy' }), el('p', { class: 'notice__text', text: 'Every result on this page is about the copy. Nothing here is recorded, and it is not evidence about the real files.' })),
      ),
    )
  } else if (app.parked !== null) {
    items.push(
      el(
        'div',
        { class: 'notice', 'data-tone': 'whatif' },
        icon('rotate-ccw'),
        el(
          'div',
          {},
          el('p', { class: 'notice__title', text: 'Edited copy discarded' }),
          el('p', { class: 'notice__text', text: `${app.parked.copy.title}. It stays in this page until you reload or discard another copy.` }),
        ),
        el(
          'div',
          { class: 'notice__actions' },
          el('button', { type: 'button', class: 'button button--small', 'data-copy-back': 'true', 'data-fk': 'copy-back', text: 'Bring it back' }),
          el('button', { type: 'button', class: 'button button--small button--quiet', 'data-dismiss': 'copy', 'data-fk': 'copy-dismiss' }, 'Dismiss', el('span', { class: 'visually-hidden', text: ' the discarded copy' })),
        ),
      ),
    )
  }
  if (app.copyError !== null) {
    items.push(el('div', { class: 'notice', 'data-tone': 'error' }, icon('circle-x'), el('div', {}, el('p', { class: 'notice__title', text: 'The copy could not be made' }), el('p', { class: 'notice__text mono', text: app.copyError }))))
  }
  for (const notice of view.notices) {
    const actions = []
    if (notice.raise) actions.push(raiseButton(notice.raise, 'notice'))
    if (notice.select && view.state.select !== notice.select) {
      actions.push(el('button', { type: 'button', class: 'button button--small', 'data-show': notice.select, 'data-fk': `show:${notice.id}` }, 'Show ', el('span', { class: 'mono', text: notice.select })))
    }
    if (notice.id === 'what-if') {
      actions.push(el('button', { type: 'button', class: 'button button--small', 'data-clear-whatif': 'true', 'data-fk': 'clear-whatif', text: 'Clear what-if' }))
    }
    items.push(
      el(
        'div',
        { class: 'notice', 'data-tone': notice.tone },
        icon(notice.icon),
        el('div', {}, el('p', { class: 'notice__title', text: notice.title }), el('p', { class: 'notice__text', text: notice.text })),
        actions.length > 0 && el('div', { class: 'notice__actions' }, ...actions),
      ),
    )
  }
  replace($('notices'), ...items)
}

function renderLegend(view) {
  replace(
    $('legend'),
    ...view.legend.map((status) =>
      el(
        'button',
        {
          type: 'button',
          class: `legend__item status--${status.key}`,
          'aria-pressed': status.active ? 'true' : 'false',
          'data-filter': status.key,
          'data-fk': `legend:${status.key}`,
          'data-empty': status.count === 0 ? 'true' : 'false',
          title: `${status.label}: ${number(status.count)}. Select to show only these nodes.`,
        },
        icon(status.icon),
        el('span', { text: status.chip }),
        el('span', { class: 'legend__count', text: number(status.count) }),
      ),
    ),
  )
}

function renderList(view) {
  const list = view.list
  $('list-count').textContent = `${number(list.total)} in this ${app.copy === null ? 'revision' : 'copy'}`
  const cursor = list.rows.find((row) => row.selected)?.id ?? list.rows[0]?.id ?? null
  const rows = list.rows.map((row) =>
    el(
      'li',
      {
        class: 'node-row',
        role: 'option',
        'aria-selected': row.selected ? 'true' : 'false',
        tabindex: row.id === cursor ? '0' : '-1',
        'data-id': row.id,
        'data-fk': `row:${row.id}`,
        title: row.id,
      },
      icon(row.icon, `icon st-${row.status}`),
      el('span', { class: 'node-row__id', text: row.id }),
      el('span', { class: 'node-row__version', text: row.version }),
      el(
        'span',
        { class: 'node-row__meta' },
        el('span', { class: 'node-row__status', text: row.statusLabel }),
        row.note && el('span', { text: ` · ${row.note}` }),
        row.selected && el('span', { class: 'node-row__selected', text: ' · selected' }),
      ),
      row.evidence && el('span', { class: 'node-row__evidence' }, row.evidence.icon && icon(row.evidence.icon), el('span', { text: row.evidence.label })),
    ),
  )
  const box = $('node-list')
  const shown = box.querySelector('[aria-selected=true]')?.dataset.id ?? null
  if (rows.length === 0) replace(box, el('li', { class: 'node-list__empty', role: 'presentation', text: list.rangeText }))
  else replace(box, ...rows)
  // A new selection has to be on screen inside the scrolling list.
  const chosen = box.querySelector('[aria-selected=true]')
  if (chosen && chosen.dataset.id !== shown) {
    const top = chosen.offsetTop - box.offsetTop
    if (top < box.scrollTop || top + chosen.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top - box.clientHeight / 2
  }
  $('list-range').textContent = list.rangeText
  $('page-label').textContent = `Page ${number(list.page + 1)} of ${number(list.pages)}`
  setAvailable($('page-prev'), list.page > 0)
  setAvailable($('page-next'), list.page + 1 < list.pages)
  const search = $('list-search')
  if (document.activeElement !== search) search.value = view.state.query
}

function renderLimits(view) {
  const form = $('limits-form')
  // Keep the inputs across renders so a focused field keeps its caret.
  if (form.childElementCount === 0) {
    for (const limit of view.limits) {
      form.append(
        el(
          'div',
          { class: 'field' },
          el('label', { for: `limit-${limit.key}`, text: limit.label }),
          el('input', { id: `limit-${limit.key}`, type: 'number', inputmode: 'numeric', min: limit.min, max: limit.hard, step: 1, 'data-limit': limit.key, 'aria-describedby': `limit-${limit.key}-cap` }),
          el('span', { class: 'limits__cap', id: `limit-${limit.key}-cap`, text: `${number(limit.min)} to ${number(limit.hard)} (hard cap)` }),
        ),
      )
    }
    form.append(el('button', { type: 'button', class: 'button button--small', id: 'limits-reset', text: 'Reset limits' }))
  }
  for (const limit of view.limits) {
    const input = $(`limit-${limit.key}`)
    if (document.activeElement !== input) input.value = String(limit.value)
  }
}

// ── Rendering: history ───────────────────────────────────────────────────────

function summaryText(summary) {
  const parts = [
    `${number(summary.affected)} need review`,
    `${number(summary.possibleImpact)} possible impact`,
    `${number(summary.provenInvalid)} proven invalid`,
    summary.fresh === null ? 'freshness not certifiable' : `${number(summary.fresh)} fresh`,
    `${number(summary.tombstones)} deleted`,
    `${number(summary.approvalInvalidated)} approvals invalidated`,
  ]
  return parts.join(' · ')
}

function renderHistory(view) {
  const history = view.history
  const current = history.revisions[history.revision]
  $('history-position').textContent = `Revision ${history.revision} of ${history.head}`
  const range = $('rev-range')
  range.max = String(history.head)
  range.value = String(history.revision)
  range.disabled = history.head === 0
  range.setAttribute('aria-valuetext', `Revision ${history.revision} of ${history.head}${current.label ? `: ${current.label}` : ''}`)
  setAvailable($('rev-prev'), history.revision > 0)
  setAvailable($('rev-next'), history.revision < history.head)
  replace(
    $('rev-current'),
    el('span', { class: 'mono', text: `r${current.revision} ` }),
    el('span', { text: current.label ? `${current.label}: ${current.text}` : current.text }),
    current.corrected && el('span', { class: 'tag' }, icon('flag'), el('span', { text: current.corrected.text })),
  )
  for (const input of $('mode').querySelectorAll('input')) input.checked = input.value === history.mode
  $('mode-text').textContent = history.hasCorrections
    ? history.modeText
    : `${history.modeText} This ledger holds no corrections, so both readings are the same.`
  $('history-summary').textContent = `Library summary for this point: ${summaryText(history.summary)}.`
  replace($('applied-corrections'), ...history.appliedCorrections.map((item) => el('li', { class: 'tag' }, icon('flag'), el('span', { text: item.text }))))

  replace(
    $('revision-list'),
    ...history.revisions.map((row) =>
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', class: 'revision', 'data-revision': row.revision, 'data-fk': `rev:${row.revision}`, 'aria-current': row.current ? 'true' : 'false' },
          el('span', { class: 'revision__number', text: `r${row.revision}` }),
          el('span', { class: 'revision__label', text: row.label || row.text }),
          row.label && el('span', { class: 'revision__text', text: row.text }),
          row.corrected && el('span', { class: 'revision__flag' }, icon('flag'), el('span', { text: row.corrected.text })),
          row.current && el('span', { class: 'revision__flag' }, icon('eye'), el('span', { text: 'shown now' })),
        ),
      ),
    ),
  )

  const options = (selected) =>
    history.revisions.map((row) => el('option', { value: row.revision, selected: row.revision === selected, text: `r${row.revision}${row.label ? ` · ${row.label}` : ''}` }))
  for (const [id, value] of [
    ['compare-from', view.state.compareFrom],
    ['compare-to', view.state.compareTo],
  ]) {
    const picker = $(id)
    if (document.activeElement !== picker || picker.childElementCount !== history.revisions.length) replace(picker, ...options(value))
    picker.value = String(value)
  }
  const compare = history.compare
  $('compare-run').hidden = compare.computed !== false
  const result = [el('p', { class: compare.error ? '' : 'muted', text: compare.error ? `${compare.text} (${compare.error})` : compare.text })]
  if (compare.computed) {
    result.push(el('p', { class: 'muted', text: `Read ${history.mode === 'corrected' ? 'as corrected' : 'as recorded'}: knownAt ${compare.fromKnownAt} and ${compare.toKnownAt}.` }))
  }
  for (const section of compare.sections) {
    result.push(
      el(
        'div',
        { class: 'compare-section' },
        el('span', { class: 'compare-section__label', text: `${section.label} (${number(section.count)}): ` }),
        el('span', { class: 'mono', text: section.items.join(', ') }),
        section.more > 0 && el('span', { class: 'muted', text: ` and ${number(section.more)} more (showing ${section.items.length} of ${number(section.count)}; list cap ${HARD_CAPS.listedIds})` }),
      ),
    )
  }
  replace($('compare-result'), ...result)

  const replay = history.replay
  if (replay === null) {
    replace($('replay'))
  } else {
    const cell = (summary) => `${number(summary.affected)} need review, ${number(summary.provenInvalid)} proven invalid`
    replace(
      $('replay'),
      el(
        'div',
        { class: 'table-scroll' },
        el(
          'table',
          {},
          el('caption', { text: `Correction replay: revisions ${replay.firstCorrectedRevision} onward, corrections appended as revisions ${replay.appended.join(' and ')}` }),
          el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: 'Revision' }), el('th', { scope: 'col', text: 'As recorded' }), el('th', { scope: 'col', text: 'As corrected' }), el('th', { scope: 'col', text: 'Reading changed' }))),
          el(
            'tbody',
            {},
            ...replay.rows.map((row) =>
              el('tr', {}, el('th', { scope: 'row', text: `r${row.revision}` }), el('td', { text: cell(row.asRecorded) }), el('td', { text: cell(row.asCorrected) }), el('td', { text: row.changed ? 'Yes' : 'No' })),
            ),
          ),
        ),
      ),
    )
  }
  $('verify-result').textContent = app.verify === null ? '' : app.verify.text
}

// ── Rendering: graph ─────────────────────────────────────────────────────────

const EDGE_TEXT = {
  ok: 'approved version matches',
  stale: 'stale: the input changed version after approval',
  unknownVersion: 'version unknown',
  dangling: 'input not declared',
  deletedInput: 'input deleted',
  restoredInput: 'input came back; approval invalidated',
}

/** Explain the small marks on nodes, but only those that are drawn. */
function renderMarks(graph) {
  const marks = new Map()
  for (const node of graph.nodes) {
    if (node.evidence?.icon) marks.set(node.evidence.label, icon(node.evidence.icon))
    if (node.unresolvedLineage) marks.set('Dependencies not known', el('span', { class: 'mono', 'aria-hidden': 'true', text: '?' }))
  }
  const list = $('graph-marks')
  list.hidden = marks.size === 0
  replace(list, ...[...marks].map(([label, mark]) => el('li', {}, mark, el('span', { text: label.toLowerCase() }))))
}

function renderGraph(view) {
  const graph = view.graph
  $('graph-count').textContent = graph.empty ? '' : `${number(graph.drawn)} of ${number(graph.total)} nodes drawn`
  const note = $('graph-truncation')
  note.hidden = !graph.truncated
  if (graph.truncated) replace(note, el('span', { text: `${graph.truncationText} ` }), graph.canRaise && raiseButton('drawNodes', 'graph'))

  const scroll = $('graph-scroll')
  if (graph.empty) {
    renderMarks(graph)
    replace(scroll, el('p', { class: 'node-list__empty', text: graph.summary }))
    return
  }
  const tabStop = graph.nodes.find((node) => node.selected)?.id ?? graph.focus
  const edges = svg('g', { 'aria-hidden': 'true' })
  for (const edge of graph.edges) {
    edges.append(
      svg(
        'path',
        { class: `edge edge--${edge.kind}${edge.onChain ? ' edge--chain' : ''}`, d: edge.d, 'marker-end': 'url(#edge-arrow)' },
        svg('title', { text: `${edge.from} → ${edge.to}: ${EDGE_TEXT[edge.kind] ?? edge.kind}${edge.back ? ' (closes a cycle)' : ''}` }),
      ),
    )
  }
  const nodes = svg('g', {})
  for (const node of graph.nodes) {
    const hidden = node.hiddenInputs + node.hiddenConsumers
    const facts = [
      node.statusLabel,
      node.unresolvedLineage && 'dependencies not known',
      node.evidence && `evidence: ${node.evidence.label.toLowerCase()}`,
    ].filter(Boolean).join(', ')
    const hiddenText = hidden === 0 ? '' : `, ${number(node.hiddenInputs)} inputs and ${number(node.hiddenConsumers)} consumers not drawn`
    nodes.append(
      svg(
        'g',
        {
          class: `gnode gnode--${node.status}`,
          role: 'button',
          tabindex: node.id === tabStop ? '0' : '-1',
          'aria-pressed': node.selected ? 'true' : 'false',
          'aria-label': `${node.id}: ${facts}${hiddenText}`,
          'data-id': node.id,
          'data-fk': `gnode:${node.id}`,
          transform: `translate(${node.x} ${node.y})`,
        },
        svg('title', { text: `${node.id}: ${facts}${hiddenText}` }),
        svg('rect', { class: 'gnode__ring', x: -5, y: -5, width: node.width + 10, height: node.height + 10, rx: 13 }),
        svg('rect', { class: 'gnode__box', width: node.width, height: node.height, rx: 9 }),
        svg('use', { class: 'gnode__icon', href: `${ICON}${node.icon}`, x: 8, y: 6, width: 16, height: 16 }),
        node.evidence?.icon && svg('use', { class: 'gnode__evidence', href: `${ICON}${node.evidence.icon}`, x: 10, y: 27, width: 12, height: 12 }),
        // Unknown dependencies are drawn as an open end, not as a node without inputs.
        node.unresolvedLineage && svg('path', { class: 'edge edge--unknownVersion', d: 'M-7 22H-1' }),
        node.unresolvedLineage && svg('text', { class: 'gnode__open', x: -13, y: 26, text: '?' }),
        svg('text', { class: 'gnode__label', x: 30, y: 18, text: node.label }),
        svg('text', { class: 'gnode__status', x: 30, y: 34, text: node.statusShort }),
        // Selection is a shape, not a colour: an outer ring plus a check badge on the corner.
        node.selected && svg('circle', { class: 'gnode__badge', cx: node.width - 2, cy: 2, r: 9 }),
        node.selected && svg('use', { class: 'gnode__check', href: `${ICON}check`, x: node.width - 8, y: -4, width: 12, height: 12 }),
        hidden > 0 && svg('text', { class: 'gnode__hidden', x: node.width - 8, y: 34, text: `+${number(hidden)}` }),
      ),
    )
  }
  replace(
    scroll,
    svg(
      'svg',
      {
        class: 'graph-svg',
        width: graph.width,
        height: graph.height,
        viewBox: `0 0 ${graph.width} ${graph.height}`,
        role: 'application',
        'aria-roledescription': 'dependency graph',
        'aria-label': graph.summary,
        'aria-describedby': 'graph-help',
      },
      svg('defs', {}, svg('marker', { id: 'edge-arrow', viewBox: '0 0 8 8', refX: 7.5, refY: 4, markerWidth: 9, markerHeight: 9, markerUnits: 'userSpaceOnUse', orient: 'auto' }, svg('path', { class: 'edge-arrow', d: 'M0 0L8 4L0 8Z' }))),
      edges,
      nodes,
    ),
  )
  renderMarks(graph)
  // Bring the centred node into view when the centre moves.
  if (app.lastGraphFocus !== `${graph.focus}|${graph.width}|${graph.height}`) {
    app.lastGraphFocus = `${graph.focus}|${graph.width}|${graph.height}`
    const centre = graph.nodes.find((node) => node.id === graph.focus)
    if (centre) {
      scroll.scrollTop = Math.max(0, centre.y + centre.height / 2 - scroll.clientHeight / 2)
      scroll.scrollLeft = Math.max(0, centre.x + centre.width / 2 - scroll.clientWidth / 2)
    }
  }
}

// ── Rendering: "Why affected?" ───────────────────────────────────────────────

let pathSerial = 0

function pathView(steps, currentId, label) {
  const list = el('ol', { class: 'path', 'aria-label': label })
  const step = (id) =>
    el(
      'li',
      {},
      el('button', { type: 'button', class: 'path__node', 'data-select': id, 'data-fk': `path:${pathSerial++}`, 'aria-current': id === currentId ? 'true' : false, title: `Select ${id}`, text: id }),
    )
  const arrow = () => el('li', { 'aria-hidden': 'true' }, icon('arrow-right'))
  steps.head.forEach((id, index) => {
    if (index > 0) list.append(arrow())
    list.append(step(id))
  })
  if (steps.hidden > 0) {
    list.append(arrow(), el('li', { class: 'path__gap', text: `${number(steps.hidden)} steps not shown` }))
    for (const id of steps.tail) list.append(arrow(), step(id))
  }
  return list
}

function section(title, ...children) {
  return el('section', { class: 'why-section' }, el('h3', { text: title }), ...children)
}

/** What is known about the node, and what a person can do next. */
function nextStep(explanation) {
  const { evidence, next, unresolvedLineage } = explanation
  const stated = evidence && el('p', { class: 'evidence-line' }, evidence.icon && icon(evidence.icon), el('span', {}, el('strong', { text: `${evidence.label}. ` }), evidence.text))
  const lineage =
    unresolvedLineage &&
    el('p', { class: 'evidence-line' }, icon('status-unknown'), el('span', {}, el('strong', { text: 'Dependencies not known. ' }), 'The node came back without a usable record, so nothing says what it was built from.'))
  return section(
    stated || lineage ? 'Evidence and next step' : 'Next step',
    stated,
    lineage,
    next.steps.length === 0
      ? el('p', { text: 'No review step is open for this node.' })
      : el(
          'ol',
          { class: 'next-steps' },
          ...next.steps.map((step, at) =>
            el(
              'li',
              {},
              el('span', { text: step.text }),
              step.target !== null && el('button', { type: 'button', class: 'path__node', 'data-select': step.target, 'data-fk': `step:${at}` }, 'Show', el('span', { class: 'visually-hidden', text: ` ${step.target}` })),
            ),
          ),
        ),
    next.more > 0 && el('p', { class: 'muted', text: `and ${next.more} more like these. The dependency groups below list every input.` }),
    next.steps.length > 0 && app.copy === null && el('div', { class: 'actions' }, el('button', { type: 'button', class: 'button button--small', 'data-edit-node': 'true', 'data-fk': 'edit-node', text: 'Try it in an edited copy' })),
  )
}

function renderWhy(view) {
  const body = $('why-body')
  const explanation = view.explanation
  $('why-close').hidden = explanation === null
  pathSerial = 0
  if (explanation === null) {
    replace(
      body,
      el(
        'div',
        { class: 'why-empty' },
        icon('search', 'icon icon--feature'),
        el('p', { text: 'Select a node in the list or the graph to see why it does or does not need review.' }),
        el('p', { text: `${number(view.counts.affected)} of ${number(view.counts.total)} nodes need review ${app.copy === null ? `at revision ${view.state.revision}` : 'in the edited copy'}.` }),
      ),
    )
    return
  }
  const parts = []
  parts.push(
    el(
      'div',
      { class: 'why-top' },
      el('p', { class: 'why-id', text: explanation.id }),
      statusChip(explanation.status, explanation.statusLabel, explanation.icon),
      el('p', { text: explanation.headline }),
    ),
  )
  parts.push(
    el(
      'div',
      { class: 'assessment', 'data-status': explanation.status },
      el('p', { text: explanation.assessment.text }),
      el('p', {
        class: 'library-fields mono',
        text:
          explanation.assessment.library === null
            ? 'library: not in affected[]'
            : `library: assessment "${explanation.assessment.library}", provenInvalid ${explanation.assessment.provenInvalid}`,
      }),
    ),
  )
  parts.push(el('dl', { class: 'facts' }, ...explanation.facts.flatMap((fact) => [el('dt', { text: fact.label }), el('dd', { text: fact.value })])))

  parts.push(nextStep(explanation))

  if (app.whatIfError) {
    parts.push(
      el(
        'div',
        { class: 'notice', 'data-tone': 'error' },
        icon('circle-x'),
        el('div', {}, el('p', { class: 'notice__title', text: 'The library rejected this what-if change' }), el('p', { class: 'notice__text mono', text: app.whatIfError })),
      ),
    )
  }

  if (explanation.reasons.length > 0) {
    parts.push(
      section(
        'Reasons reported',
        el('ul', { class: 'reason-list' }, ...explanation.reasons.map((reason) => el('li', {}, el('span', { text: reason.text }), el('span', { class: 'library-fields mono', text: reason.code })))),
        explanation.cycle && el('p', { class: 'callout', text: explanation.cycle }),
      ),
    )
  }

  if (explanation.chain) {
    const chain = explanation.chain
    parts.push(
      section(
        'Shortest review chain',
        el('p', { class: 'muted', text: `How the review requirement reaches this node: ${number(chain.length)} ${chain.length === 1 ? 'node' : 'nodes'}, following the library's via links.` }),
        pathView(chain.steps, explanation.id, 'Review chain'),
        chain.originText && el('p', { text: chain.originText }),
        chain.truncationText && el('p', { class: 'inline-notice' }, el('span', { text: `${chain.truncationText} ` }), chain.raise && raiseButton(chain.raise, 'chain')),
      ),
    )
  }

  if (explanation.groups.length > 0) {
    parts.push(
      section(
        'Dependency groups and alternatives',
        ...explanation.groups.map((group) =>
          el(
            'div',
            { class: 'group', 'data-state': group.state },
            el(
              'div',
              { class: 'group__head' },
              el('span', { class: 'group__mode', text: `Group ${group.index + 1} · ${group.mode}` }),
              el('span', { class: 'muted', text: group.modeText }),
              el('span', { class: 'group__state', text: group.stateText }),
            ),
            el(
              'ul',
              { class: 'input-list' },
              ...group.inputs.map((input) =>
                el(
                  'li',
                  { class: 'input-row' },
                  icon(input.icon, `icon st-edge-${input.state}`),
                  el(
                    'div',
                    {},
                    el(
                      'div',
                      { class: 'input-row__line' },
                      input.known
                        ? el('button', { type: 'button', class: 'path__node', 'data-select': input.id, 'data-fk': `path:${pathSerial++}`, title: `Select ${input.id}`, text: input.id })
                        : el('span', { class: 'mono', text: input.id }),
                      el('span', { class: 'tag' }, el('span', { text: `edge: ${input.label}` })),
                      el('span', { class: `tag status--${input.nodeStatus ?? 'unknown'}` }, icon(input.nodeIcon), el('span', { text: `node: ${input.nodeStatusLabel}` })),
                    ),
                    input.text && el('p', { class: 'input-row__text', text: input.text }),
                  ),
                ),
              ),
            ),
            group.hiddenInputs > 0 && el('p', { class: 'inline-notice', text: `Showing ${group.inputs.length} of ${number(group.inputs.length + group.hiddenInputs)} inputs; reason: list cap ${HARD_CAPS.groupInputs}.` }),
          ),
        ),
      ),
    )
  }

  if (explanation.grounding) {
    const grounding = explanation.grounding
    parts.push(
      section(
        'Grounded support',
        grounding.disturbedInputs.length > 0 && el('p', { text: `Disturbed inputs: ${grounding.disturbedInputs.join(', ')}.` }),
        ...grounding.preservedBy.map((item) =>
          el('p', { class: 'callout', text: `Preserved by group ${item.groupIndex + 1} (${item.mode}): still fresh through ${item.freshInputs.join(', ')}${item.more > 0 ? ` and ${item.more} more` : ''}.` }),
        ),
        grounding.support && el('p', { text: grounding.support.text }),
        grounding.support && pathView(grounding.support.steps, explanation.id, 'Grounded support path'),
      ),
    )
  }

  const witnesses = explanation.witnesses
  parts.push(
    section(
      'Witness paths',
      el('p', { class: 'muted', text: `Basis: ${witnesses.basisText}.` }),
      el('p', { text: witnesses.error ? `${witnesses.text} (${witnesses.error})` : witnesses.text }),
      witnesses.paths.length > 0 &&
        el(
          'ol',
          { class: 'path-list' },
          ...witnesses.paths.map((path) =>
            el(
              'li',
              {},
              el('span', { class: 'path-meta', text: `${number(path.depth)} ${path.depth === 1 ? 'step' : 'steps'}${path.causeText ? ` · ${path.causeText}` : ''}` }),
              pathView(path.steps, explanation.id, `Path from ${path.root}`),
            ),
          ),
        ),
      witnesses.truncated && el('p', { class: 'inline-notice' }, el('span', { text: `${witnesses.truncationText} ` }), witnesses.raise && raiseButton(witnesses.raise, 'paths')),
      witnesses.available &&
        el('p', {
          class: 'library-fields mono',
          text: `explainImpact: maxPaths ${number(witnesses.options.maxPaths)}, maxDepth ${number(witnesses.options.maxDepth)}, maxSteps ${number(witnesses.options.maxSteps)}; visited ${number(witnesses.stats.visitedSteps)} steps, ${number(witnesses.rootCount)} roots${witnesses.omittedRoots > 0 ? `, ${number(witnesses.omittedRoots)} roots omitted` : ''}`,
        }),
    ),
  )

  if (explanation.tombstones.length > 0) {
    parts.push(
      section(
        'Deletion tombstones',
        el(
          'ul',
          { class: 'input-list' },
          ...explanation.tombstones.map((tombstone) =>
            el(
              'li',
              { class: 'input-row' },
              icon('trash-2'),
              el(
                'div',
                {},
                el(
                  'div',
                  { class: 'input-row__line' },
                  el('button', { type: 'button', class: 'path__node', 'data-select': tombstone.id, 'data-fk': `path:${pathSerial++}`, title: `Select ${tombstone.id}`, text: tombstone.id }),
                  el('span', { class: 'tag', text: tombstone.relationText }),
                  el('span', { class: 'tag' }, icon(tombstone.proposed ? 'flag' : tombstone.confirmed ? 'check' : 'status-unknown'), el('span', { text: tombstone.proposed ? 'proposed' : tombstone.confirmed ? 'confirmed' : 'not confirmed' })),
                ),
                el('p', { class: 'input-row__text', text: tombstone.text }),
              ),
            ),
          ),
        ),
      ),
    )
  }

  if (explanation.restoration) {
    const restoration = explanation.restoration
    parts.push(
      section(
        'Restoration history',
        restoration.self && el('p', { text: restoration.self.text }),
        ...restoration.inputs.map((input) => el('p', {}, icon('rotate-ccw', 'icon st-reverify'), el('span', { text: ` ${input.text}` }))),
        restoration.approvalText && el('p', { class: 'callout', text: restoration.approvalText }),
        restoration.events.length > 0 && el('ol', { class: 'timeline' }, ...restoration.events.map((event) => el('li', { text: event.text }))),
        restoration.omittedEvents > 0 && el('p', { class: 'inline-notice', text: `Showing ${restoration.events.length} of ${restoration.events.length + restoration.omittedEvents} lifecycle events; reason: list cap 12.` }),
      ),
    )
  }

  if (explanation.actions.length > 0) {
    parts.push(
      section(
        'What if',
        el('p', { class: 'muted', text: 'Propose a change on top of this revision. It is evaluated by the library and never recorded in the history.' }),
        el('div', { class: 'actions' }, ...explanation.actions.map((action) => el('button', { type: 'button', class: 'button button--small', 'data-proposal': action.key, 'data-fk': `proposal:${action.key}`, text: action.label }))),
      ),
    )
  }
  replace(body, ...parts)
}

// ── Render ───────────────────────────────────────────────────────────────────

const findFocus = (key) => document.querySelector(`[data-fk="${CSS.escape(key)}"]`)

function render() {
  const active = document.activeElement
  const wanted = app.pendingFocus ?? active?.getAttribute?.('data-fk') ?? null
  const focusKeys = wanted === null || Array.isArray(wanted) ? wanted : [wanted]
  // The heading of the part that holds the focus now, in case the control goes away.
  const heading = active?.closest?.('section, aside')?.querySelector('h2[tabindex]') ?? null
  const forceFields = app.forceFields === true
  app.pendingFocus = null
  app.forceFields = false

  renderChrome()
  if (app.phase !== 'ready') {
    renderStage()
    return
  }
  const view = app.view
  renderOverview(view)
  renderLegend(view)
  renderList(view)
  renderLimits(view)
  renderHistory(view)
  renderGraph(view)
  renderWhy(view)
  if (app.copy !== null) renderEdit(view, forceFields)

  if (focusKeys === null) return
  const target = focusKeys.map(findFocus).find(Boolean)
  if (target) {
    if (target !== document.activeElement) target.focus({ preventScroll: !focusKeys[0].startsWith('edit') })
  } else if (focusKeys[0].startsWith('row:')) focusListCursor()
  else (heading ?? $('overview-title')).focus({ preventScroll: true })
}

// ── Events ───────────────────────────────────────────────────────────────────

function setupStaticControls() {
  const picker = $('scenario')
  const groups = new Map()
  for (const scenario of ALL_SCENARIOS) {
    if (!groups.has(scenario.group)) groups.set(scenario.group, el('optgroup', { label: scenario.group }))
    groups.get(scenario.group).append(el('option', { value: scenario.id, text: scenario.title }))
  }
  picker.append(...groups.values(), el('option', { value: '__custom', hidden: true, text: 'Pasted snapshot' }))
  picker.addEventListener('change', () => {
    if (picker.value !== '__custom') load({ kind: 'scenario', id: picker.value })
  })

  $('clear').addEventListener('click', () => {
    if (isAvailable($('clear'))) load({ kind: 'none' })
  })

  const theme = $('theme-toggle')
  const setTheme = (dark) => {
    document.documentElement.classList.toggle('dark', dark)
    theme.setAttribute('aria-pressed', dark ? 'true' : 'false')
  }
  setTheme(window.matchMedia('(prefers-color-scheme: dark)').matches)
  theme.addEventListener('click', () => setTheme(!document.documentElement.classList.contains('dark')))

  // Paste dialog
  const dialog = $('paste-dialog')
  const text = $('paste-text')
  const size = () => {
    $('paste-size').textContent = `${number(text.value.length)} of ${number(HARD_CAPS.pasteBytes)} characters`
  }
  const openPaste = () => {
    text.value = app.pasteText
    size()
    if (typeof dialog.showModal === 'function') dialog.showModal()
    else dialog.setAttribute('open', '')
    text.focus()
  }
  $('paste-open').addEventListener('click', openPaste)
  text.addEventListener('input', size)
  for (const [id, example] of Object.entries(PASTE_EXAMPLES)) {
    const button = el('button', { type: 'button', class: 'button button--small', text: example.label })
    button.addEventListener('click', () => {
      text.value = PASTE_EXAMPLES[id].text
      size()
      text.focus()
    })
    $('paste-examples').append(button)
  }
  const closePaste = () => {
    if (typeof dialog.close === 'function') dialog.close()
    else dialog.removeAttribute('open')
  }
  $('paste-cancel').addEventListener('click', closePaste)
  $('paste-form').addEventListener('submit', (event) => {
    event.preventDefault()
    closePaste()
    load({ kind: 'paste', text: text.value })
  })

  $('stage-card').addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action
    if (action === 'reset') load({ kind: 'scenario', id: DEFAULT_SCENARIO })
    else if (action === 'paste') openPaste()
    else if (action === 'retry') load(app.source)
    else if (action === 'continue') load(app.source, app.initialState)
    else if (action === 'copy-back') bringCopyBack()
  })
}

function setupWorkspaceControls() {
  // Notices, raise buttons, what-if
  document.addEventListener('click', (event) => {
    if (app.phase !== 'ready') return
    const raise = event.target.closest('[data-raise]')
    if (raise) return setLimit(raise.dataset.raise, LIMITS[raise.dataset.raise].hard)
    if (event.target.closest('[data-clear-whatif]')) {
      app.whatIfError = null
      rebuild({ proposed: [] })
      return announce('What-if cleared.')
    }
    const show = event.target.closest('[data-show]')
    if (show) return select(show.dataset.show, 'why')
    if (event.target.closest('[data-copy-back]')) return bringCopyBack()
    if (event.target.closest('#edit-open')) return startCopy()
    if (event.target.closest('[data-edit-node]')) return startCopy('edit-node-title')
    const dismiss = event.target.closest('[data-dismiss]')
    if (dismiss) {
      if (dismiss.dataset.dismiss === 'copy') app.parked = null
      else app.recovered = null
      app.pendingFocus = 'overview-title'
      render()
    }
  })

  // Legend filter
  $('legend').addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]')
    if (!button) return
    const key = button.dataset.filter
    rebuild({ filter: app.view.state.filter === key ? null : key, page: null })
    announce(app.view.list.rangeText)
  })

  let searchTimer = 0
  $('list-search').addEventListener('input', (event) => {
    window.clearTimeout(searchTimer)
    const value = event.target.value
    searchTimer = window.setTimeout(() => {
      rebuild({ query: value, page: null })
      announce(app.view.list.rangeText)
    }, 160)
  })

  // List: click, roving focus, paging
  const list = $('node-list')
  const rowsOf = () => [...list.querySelectorAll('.node-row')]
  const focusRow = (row) => {
    for (const other of rowsOf()) other.tabIndex = other === row ? 0 : -1
    row.focus()
  }
  const gotoPage = (page, where) => {
    if (page < 0 || page >= app.view.list.pages) return
    rebuild({ page })
    const rows = rowsOf()
    const target = where === 'last' ? rows[rows.length - 1] : rows[0]
    if (where && target) focusRow(target)
    announce(`Page ${app.view.list.page + 1} of ${app.view.list.pages}. ${app.view.list.rangeText}`)
  }
  list.addEventListener('click', (event) => {
    const row = event.target.closest('.node-row')
    if (!row) return
    focusRow(row)
    select(row.dataset.id, 'list')
  })
  list.addEventListener('keydown', (event) => {
    const row = event.target.closest('.node-row')
    if (!row) return
    const rows = rowsOf()
    const at = rows.indexOf(row)
    const page = app.view.list.page
    switch (event.key) {
      case 'ArrowDown':
        if (at + 1 < rows.length) focusRow(rows[at + 1])
        else gotoPage(page + 1, 'first')
        break
      case 'ArrowUp':
        if (at > 0) focusRow(rows[at - 1])
        else gotoPage(page - 1, 'last')
        break
      case 'Home':
        focusRow(rows[0])
        break
      case 'End':
        focusRow(rows[rows.length - 1])
        break
      case 'PageDown':
        gotoPage(page + 1, 'first')
        break
      case 'PageUp':
        gotoPage(page - 1, 'first')
        break
      case 'Enter':
      case ' ':
        select(row.dataset.id, 'list')
        break
      default:
        return
    }
    event.preventDefault()
  })
  $('page-prev').addEventListener('click', () => gotoPage(app.view.list.page - 1, null))
  $('page-next').addEventListener('click', () => gotoPage(app.view.list.page + 1, null))

  // Limits
  $('limits-form').addEventListener('change', (event) => {
    const key = event.target.dataset?.limit
    if (!key) return
    const value = Number(event.target.value)
    setLimit(key, Number.isInteger(value) ? value : LIMITS[key].default)
  })
  $('limits-form').addEventListener('submit', (event) => event.preventDefault())
  $('limits-form').addEventListener('click', (event) => {
    if (event.target.id !== 'limits-reset') return
    rebuild({ limits: {} })
    announce('Limits reset to their defaults.')
  })

  // History
  $('rev-prev').addEventListener('click', () => setRevision(app.view.state.revision - 1))
  $('rev-next').addEventListener('click', () => setRevision(app.view.state.revision + 1))
  $('rev-range').addEventListener('input', (event) => setRevision(Number(event.target.value)))
  $('revision-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-revision]')
    if (button) setRevision(Number(button.dataset.revision))
  })
  $('mode').addEventListener('change', (event) => {
    if (event.target.name !== 'mode') return
    app.whatIfError = null
    rebuild({ mode: event.target.value, proposed: [], compare: undefined })
    announce(`${app.view.history.modeText} ${reviewText()}`)
  })
  const compare = () => {
    rebuild({ compareFrom: Number($('compare-from').value), compareTo: Number($('compare-to').value), compare: true })
    const { text, sections } = app.view.history.compare
    announce(`${text} ${sections.map((part) => `${part.label}: ${number(part.count)}`).join(', ')}`)
  }
  $('compare-from').addEventListener('change', compare)
  $('compare-to').addEventListener('change', compare)
  $('compare-run').addEventListener('click', () => {
    compare()
    // The button is gone once there is a result.
    $('compare-result').focus({ preventScroll: true })
  })
  $('verify-run').addEventListener('click', () => {
    const result = $('verify-result')
    result.textContent = 'Replaying every revision from the baseline…'
    window.setTimeout(() => {
      try {
        app.verify = verifyLedger(app.session)
      } catch (error) {
        app.verify = { ok: false, text: `The library could not verify this ledger: ${describeFailure(error).message}.` }
      }
      result.textContent = app.verify.text
    }, 30)
  })

  // Graph: click and arrow-key navigation along edges and within a layer
  const scroll = $('graph-scroll')
  scroll.addEventListener('click', (event) => {
    const node = event.target.closest('.gnode')
    if (node) select(node.dataset.id, 'graph')
  })
  scroll.addEventListener('keydown', (event) => {
    const current = event.target.closest('.gnode')
    if (!current) return
    const model = app.view.graph.nodes.find((node) => node.id === current.dataset.id)
    if (!model) return
    const direction = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[event.key]
    if (direction) {
      const nextId = model.nav[direction]
      const next = nextId === null ? null : scroll.querySelector(`[data-fk="${CSS.escape(`gnode:${nextId}`)}"]`)
      if (next) {
        current.setAttribute('tabindex', '-1')
        next.setAttribute('tabindex', '0')
        next.focus()
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      select(model.id, 'graph')
    } else {
      return
    }
    event.preventDefault()
  })

  // Why panel
  $('why-close').addEventListener('click', closeWhy)
  $('why-body').addEventListener('click', (event) => {
    const pick = event.target.closest('[data-select]')
    if (pick) return select(pick.dataset.select, 'why')
    const proposal = event.target.closest('[data-proposal]')
    if (proposal) {
      const action = app.view.explanation.actions.find((item) => item.key === proposal.dataset.proposal)
      if (action) propose(action.change)
    }
  })

  // Escape closes the explanation (a modal dialog handles its own Escape).
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    // Closing the explanation would also close the form that the person is in.
    if (editPanel.contains(event.target)) return
    if ($('paste-dialog').open || app.phase !== 'ready' || app.view.state.select === null) return
    event.preventDefault()
    closeWhy()
  })

  // Undo and redo by keyboard. Inside a text field the browser's own undo stays.
  document.addEventListener('keydown', (event) => {
    if (app.copy === null || app.phase !== 'ready' || !(event.metaKey || event.ctrlKey) || event.altKey) return
    if ($('paste-dialog').open || event.target.matches('textarea, input:not([type=checkbox], [type=radio], [type=range])')) return
    const key = event.key.toLowerCase()
    if (key === 'z') moveInEdits(event.shiftKey ? redoEdit : undoEdit, event.shiftKey ? 'Done again' : 'Undone')
    else if (key === 'y' && !event.shiftKey) moveInEdits(redoEdit, 'Done again')
    else return
    event.preventDefault()
  })
  // Edits live in this page only, so ask before the page goes away with them.
  window.addEventListener('beforeunload', (event) => {
    if (app.copy !== null && (editPanel.waiting() || hasEdits(app.copy))) event.preventDefault()
  })

  // Re-flow the graph when its container changes width.
  let frame = 0
  const reflow = () => {
    window.cancelAnimationFrame(frame)
    frame = window.requestAnimationFrame(() => {
      if (app.phase !== 'ready') return
      const columns = measureColumns()
      if (columns !== app.view.state.columns) rebuild({ columns })
    })
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(reflow).observe(scroll)
  else window.addEventListener('resize', reflow)
}

// ── Start ────────────────────────────────────────────────────────────────────

setupStaticControls()
setupWorkspaceControls()
const initial = parseParams(window.location.search)
load(initial.source, initial.state, { preview: initial.preview, immediate: true })
