// DOM layer of the explorer demo. All data comes from ./model.js; this file only
// turns a view-model into elements and user input into state changes.
// Text is always written with textContent, never as markup.

import {
  APP_STATES,
  DEFAULT_SCENARIO,
  GRAPH_METRICS,
  HARD_CAPS,
  LIMITS,
  PASTE_EXAMPLES,
  SCENARIOS,
  buildView,
  createSession,
  createSessionFromText,
  describeFailure,
  formatParams,
  parseParams,
  tryProposal,
  verifyLedger,
} from './model.js'

// Icons are symbols inlined in index.html (a copy of icons/sprite.svg).
const ICON = '#icon-'
const SVG_NS = 'http://www.w3.org/2000/svg'
const NARROW = '(max-width: 760px)'

const $ = (id) => document.getElementById(id)
const number = (value) => value.toLocaleString('en-US')

// ── Element helpers ──────────────────────────────────────────────────────────

function setAttributes(node, attributes) {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue
    if (name === 'text') node.textContent = value
    else node.setAttribute(name, value === true ? '' : String(value))
  }
}

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag)
  setAttributes(node, attributes)
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(child)
  }
  return node
}

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  setAttributes(node, attributes)
  for (const child of children) if (child) node.append(child)
  return node
}

function icon(name, className = 'icon') {
  return svg('svg', { class: className, 'aria-hidden': 'true', focusable: 'false' }, svg('use', { href: `${ICON}${name}` }))
}

function statusChip(key, label, iconName) {
  return el('span', { class: `status status--${key}` }, icon(iconName), el('span', { text: label }))
}

function replace(node, ...children) {
  node.replaceChildren(...children.filter((child) => child !== null && child !== undefined && child !== false))
}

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
}

const live = $('live')
function announce(text) {
  // Clearing first makes a repeated message audible again.
  live.textContent = ''
  window.setTimeout(() => {
    live.textContent = text
  }, 30)
}

const sourceTitle = (source) => {
  if (source.kind === 'scenario') return SCENARIOS.find((entry) => entry.id === source.id)?.title ?? 'Scenario'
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
    finishLoad(token, source, initialState)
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

function finishLoad(token, source, initialState) {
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
  if (app.source.kind === 'paste') return
  const search = formatParams(app.source, app.phase === 'ready' ? app.view.state : null)
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${search}`)
  } catch {
    // A sandboxed frame may refuse; the page still works without a shareable link.
  }
}

// ── User actions ─────────────────────────────────────────────────────────────

function select(id, origin) {
  if (app.phase !== 'ready') return
  const patch = { select: id }
  if (origin !== 'list') patch.page = null
  app.origin = origin === 'list' ? `row:${id}` : origin === 'graph' ? `gnode:${id}` : app.origin
  if (origin === 'why') app.pendingFocus = 'why-title'
  app.whatIfError = null
  rebuild(patch)
  const explanation = app.view?.explanation
  if (!explanation) return
  announce(`Selected ${explanation.id}: ${explanation.statusLabel}. ${explanation.headline}`)
  if (window.matchMedia(NARROW).matches && origin !== 'why') {
    const title = $('why-title')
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
  if (back === null || !document.querySelector(`[data-fk="${CSS.escape(back)}"]`)) focusListCursor()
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
  announce(`Revision ${next} of ${head}${row.label ? `: ${row.label}` : ''}. ${app.view.history.modeText} ${number(app.view.counts.affected)} nodes need review.`)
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
  announce(`What-if applied. ${number(app.view.counts.affected)} nodes need review.`)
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
  $('clear').disabled = app.phase === 'empty'
}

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
      ),
    )
  }
}

// ── Rendering: overview, notices, legend, list ───────────────────────────────

function raiseButton(key) {
  const spec = LIMITS[key]
  return el(
    'button',
    { type: 'button', class: 'button button--small', 'data-raise': key, 'data-fk': `raise:${key}` },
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
        { class: 'notice', 'data-tone': 'recovered', role: 'status' },
        icon('refresh-cw'),
        el(
          'div',
          {},
          el('p', { class: 'notice__title', text: 'Recovered' }),
          el('p', { class: 'notice__text', text: `The earlier input failed with “${app.recovered.failure}”. “${app.recovered.title}” is now loaded.` }),
        ),
        el('div', { class: 'notice__actions' }, el('button', { type: 'button', class: 'button button--small', 'data-dismiss': 'recovered', text: 'Dismiss' })),
      ),
    )
  }
  for (const notice of view.notices) {
    const actions = []
    if (notice.raise) actions.push(raiseButton(notice.raise))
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
  $('list-count').textContent = `${number(list.total)} in this revision`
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
    ),
  )
  const box = $('node-list')
  if (rows.length === 0) replace(box, el('li', { class: 'node-list__empty', role: 'presentation', text: list.rangeText }))
  else replace(box, ...rows)
  $('list-range').textContent = list.rangeText
  $('page-label').textContent = `Page ${number(list.page + 1)} of ${number(list.pages)}`
  $('page-prev').disabled = list.page === 0
  $('page-next').disabled = list.page + 1 >= list.pages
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
  $('rev-prev').disabled = history.revision === 0
  $('rev-next').disabled = history.revision === history.head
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

function renderGraph(view) {
  const graph = view.graph
  $('graph-count').textContent = graph.empty ? '' : `${number(graph.drawn)} of ${number(graph.total)} nodes drawn`
  const note = $('graph-truncation')
  note.hidden = !graph.truncated
  if (graph.truncated) replace(note, el('span', { text: `${graph.truncationText} ` }), graph.canRaise && raiseButton('drawNodes'))

  const scroll = $('graph-scroll')
  if (graph.empty) {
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
    const hiddenText = hidden === 0 ? '' : `, ${number(node.hiddenInputs)} inputs and ${number(node.hiddenConsumers)} consumers not drawn`
    nodes.append(
      svg(
        'g',
        {
          class: `gnode gnode--${node.status}`,
          role: 'button',
          tabindex: node.id === tabStop ? '0' : '-1',
          'aria-pressed': node.selected ? 'true' : 'false',
          'aria-label': `${node.id}: ${node.statusLabel}${hiddenText}`,
          'data-id': node.id,
          'data-fk': `gnode:${node.id}`,
          transform: `translate(${node.x} ${node.y})`,
        },
        svg('title', { text: `${node.id}: ${node.statusLabel}${hiddenText}` }),
        svg('rect', { class: 'gnode__ring', x: -5, y: -5, width: node.width + 10, height: node.height + 10, rx: 13 }),
        svg('rect', { class: 'gnode__box', width: node.width, height: node.height, rx: 9 }),
        svg('use', { class: 'gnode__icon', href: `${ICON}${node.icon}`, x: 8, y: 6, width: 16, height: 16 }),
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
        el('p', { text: `${number(view.counts.affected)} of ${number(view.counts.total)} nodes need review at revision ${view.state.revision}.` }),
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

  if (app.whatIfError) {
    parts.push(
      el(
        'div',
        { class: 'notice', 'data-tone': 'error', role: 'alert' },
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
        chain.truncationText && el('p', { class: 'inline-notice' }, el('span', { text: `${chain.truncationText} ` }), chain.raise && raiseButton(chain.raise)),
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
      witnesses.truncated && el('p', { class: 'inline-notice' }, el('span', { text: `${witnesses.truncationText} ` }), witnesses.raise && raiseButton(witnesses.raise)),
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

function render() {
  const active = document.activeElement
  const focusKey = app.pendingFocus ?? active?.getAttribute?.('data-fk') ?? null
  app.pendingFocus = null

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

  if (focusKey === 'why-title') {
    $('why-title').focus({ preventScroll: true })
  } else if (focusKey !== null) {
    const target = document.querySelector(`[data-fk="${CSS.escape(focusKey)}"]`)
    if (target) target.focus({ preventScroll: focusKey.startsWith('gnode:') })
    else if (focusKey.startsWith('row:')) focusListCursor()
    else if (focusKey.startsWith('raise:') || focusKey === 'clear-whatif' || focusKey.startsWith('proposal:')) $('why-title').focus({ preventScroll: true })
  }
}

// ── Events ───────────────────────────────────────────────────────────────────

function setupStaticControls() {
  const picker = $('scenario')
  const groups = new Map()
  for (const scenario of SCENARIOS) {
    if (!groups.has(scenario.group)) groups.set(scenario.group, el('optgroup', { label: scenario.group }))
    groups.get(scenario.group).append(el('option', { value: scenario.id, text: scenario.title }))
  }
  picker.append(...groups.values(), el('option', { value: '__custom', hidden: true, text: 'Pasted snapshot' }))
  picker.addEventListener('change', () => {
    if (picker.value !== '__custom') load({ kind: 'scenario', id: picker.value })
  })

  $('clear').addEventListener('click', () => load({ kind: 'none' }))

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
    if (event.target.closest('[data-dismiss]')) {
      app.recovered = null
      render()
      $('overview-title').focus?.()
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
    announce(`${app.view.history.modeText} ${number(app.view.counts.affected)} nodes need review.`)
  })
  const compare = () => {
    rebuild({ compareFrom: Number($('compare-from').value), compareTo: Number($('compare-to').value), compare: true })
    announce(app.view.history.compare.text)
  }
  $('compare-from').addEventListener('change', compare)
  $('compare-to').addEventListener('change', compare)
  $('compare-run').addEventListener('click', compare)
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
    if ($('paste-dialog').open || app.phase !== 'ready' || app.view.state.select === null) return
    event.preventDefault()
    closeWhy()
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
