#!/usr/bin/env node
// Drive the explorer in real browsers: axe, keyboard, focus, announcements,
// words for uncertainty, recovery, narrow screens, and the editable preview.
// Checkout tooling, not packed.
//
//   node scripts/browser-check.mjs --playwright <folder with playwright and axe-core>
//     [--browsers chromium,firefox,webkit] [--shots folder] [--out file.json]
//     [--serve path/to/another/checkout/demo/serve.mjs]
//
// Exit code 1 when a check fails, 2 on wrong usage.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ENGINES = ['chromium', 'firefox', 'webkit']
function usage(problem) {
  console.error(`${problem}\nusage: node scripts/browser-check.mjs --playwright <folder> [--browsers ${ENGINES}] [--shots folder] [--out file.json] [--serve file]`)
  process.exit(2)
}
let options
try {
  options = parseArgs({
    options: {
      playwright: { type: 'string' },
      browsers: { type: 'string', default: ENGINES.join() },
      shots: { type: 'string' },
      out: { type: 'string' },
      serve: { type: 'string', default: fileURLToPath(new URL('../demo/serve.mjs', import.meta.url)) },
    },
  }).values
} catch (error) {
  usage(error.message)
}
if (!options.playwright) usage('--playwright is missing')
const names = options.browsers.split(',')
if (names.some((name) => !ENGINES.includes(name))) usage(`unknown browser in ${options.browsers}`)
let playwright, axeSource, versions
try {
  const tools = createRequire(join(resolve(options.playwright), 'package.json'))
  playwright = tools('playwright')
  axeSource = readFileSync(tools.resolve('axe-core/axe.min.js'), 'utf8')
  versions = Object.fromEntries(['playwright', 'axe-core'].map((name) => [name, tools(`${name}/package.json`).version]))
} catch (error) {
  usage(`playwright and axe-core were not found: ${error.message.split('\n')[0]}`)
}
if (options.shots) mkdirSync(options.shots, { recursive: true })

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa', 'best-practice']
const MIXED = JSON.stringify({
  scope: 'demo',
  complete: false,
  nodes: [
    { scope: 'demo', id: 'retired', state: 'deleted', evidence: 'confirmedAbsent' },
    { scope: 'demo', id: 'dark', version: null, evidence: 'unobserved', groups: [] },
    { scope: 'demo', id: 'mirror', version: '1', evidence: 'observed', groups: [] },
    { scope: 'demo', id: 'dash', version: '1', evidence: 'observed', groups: [{ mode: 'any-of', inputs: [{ id: 'retired', consumedVersion: '1' }, { id: 'mirror', consumedVersion: '1' }] }] },
    { scope: 'demo', id: 'back', version: '2', generation: 1, restoration: 'reappear', lineage: 'unresolved', groups: [] },
  ],
})
const LONG = 'a-very-long-identifier-without-any-space-'.repeat(4)
const LONG_IDS = JSON.stringify({
  scope: 'demo',
  complete: false,
  nodes: [
    { scope: 'demo', id: `${LONG}1`, version: LONG, evidence: 'observed', groups: [] },
    { scope: 'demo', id: `${LONG}2`, version: '1', groups: [{ mode: 'all-of', inputs: [{ id: `${LONG}1`, consumedVersion: LONG }] }] },
  ],
})

const server = spawn(process.execPath, [options.serve, '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
const origin = await new Promise((done, fail) => {
  server.stdout.on('data', (data) => done(String(data).match(/http:\/\/[\d.:]+/)[0]))
  server.on('exit', (code) => fail(new Error(`server exited with ${code}`)))
})
const report = { versions, browsers: {}, checks: [], axe: [], tabStops: {} }

/** Runs in the page before its own scripts: record what live regions say. */
function listen() {
  addEventListener('DOMContentLoaded', () => {
    window.heard = []
    const attach = (region) =>
      new MutationObserver(() => {
        const text = region.textContent.trim().replace(/\s+/g, ' ')
        if (text !== '') window.heard.push(text)
      }).observe(region, { childList: true, subtree: true, characterData: true })
    const selector = '[aria-live=polite], [aria-live=assertive], [role=status], [role=alert]'
    document.querySelectorAll(selector).forEach(attach)
    // A region that is added with its text inside is spoken by most screen readers too.
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          for (const region of [node, ...node.querySelectorAll('*')]) if (region.matches(selector)) window.heard.push(region.textContent.trim().replace(/\s+/g, ' '))
        }
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
}

async function run(name) {
  const browser = await playwright[name].launch({ timeout: 180000 })
  report.browsers[name] = browser.version()
  // Playwright's WebKit on macOS, like Safari there, reaches buttons with Option+Tab
  // unless full keyboard access is on.
  const TAB = name === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
  const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
  const problems = []
  const outside = new Set()
  let quiet = false // WebKit reports the style that Playwright adds for a screenshot
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, colorScheme: 'light', acceptDownloads: true })
  context.setDefaultTimeout(30000)
  await context.addInitScript(listen)
  context.on('request', (request) => {
    if (!request.url().startsWith(`${origin}/`) && !/^(data|blob|about):/.test(request.url())) outside.add(request.url())
  })
  const page = await context.newPage()
  page.on('console', (message) => {
    if (message.type() === 'error' && !(quiet && /stylesheet|style-src/i.test(message.text()))) problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('dialog', (dialog) => dialog.accept())

  // ── Helpers ────────────────────────────────────────────────────────────────
  /** Wait inside the page: its timers run in order, so this also holds on a loaded machine. */
  const settle = (time = 120) => page.evaluate((ms) => new Promise((done) => setTimeout(done, ms)), time)
  /** Poll with evaluate: Playwright's own waitForFunction needs eval, which the page's CSP refuses. */
  const until = async (predicate, argument) => {
    for (const end = Date.now() + 30000; Date.now() < end; await settle(25)) if (await page.evaluate(predicate, argument)) return
    throw new Error(`timed out: ${predicate}`)
  }
  const ready = () => until(() => !document.getElementById('workspace').hidden)
  const go = async (query, wait = true) => {
    await page.goto(`${origin}/demo/${query}`)
    if (wait) await ready()
    await settle()
  }
  const focus = () =>
    page.evaluate(() => {
      const active = document.activeElement
      return active.getAttribute('data-fk') ?? (active.id || active.tagName)
    })
  const focusOn = async (selector) => page.locator(selector).first().focus()
  const press = async (key, time) => {
    await page.keyboard.press(key)
    await settle(time)
  }
  const tabTo = async (key, limit = 120) => {
    const seen = []
    for (let i = 0; i < limit; i++) {
      seen.push(await focus())
      if (seen.at(-1) === key) return seen
      await page.keyboard.press(TAB)
    }
    throw new Error(`${key} was not reached by keyboard: ${[...new Set(seen)].join(' > ')}`)
  }
  const text = (selector) => page.evaluate((query) => document.querySelector(query)?.innerText.trim().replace(/\s+/g, ' ') ?? null, selector)
  const row = (id) => text(`.node-row[data-id="${id}"]`)
  const heard = async (action) => {
    await settle(200)
    await page.evaluate(() => { window.heard = [] })
    await action()
    await settle(500)
    return page.evaluate(() => window.heard)
  }
  const once = (list, pattern) => {
    assert.equal(list.length, 1, `said ${list.length} times: ${JSON.stringify(list)}`)
    assert.match(list[0], pattern)
  }
  const paste = async (value) => {
    await page.click('#paste-open')
    await page.fill('#paste-text', value)
    await page.click('#paste-load')
    await settle(300)
  }
  const typeIn = async (selector, value) => {
    await focusOn(selector)
    await page.keyboard.press(`${MOD}+a`)
    if (value === '') await page.keyboard.press('Backspace')
    else await page.keyboard.type(value)
    await settle(550)
  }
  const audit = async (state) => {
    // Colors are judged at rest. WebKit can leave a transition unfinished, so the wait has an end.
    await page.evaluate(() =>
      Promise.race([
        Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))),
        new Promise((done) => setTimeout(done, 1500)),
      ]),
    )
    await page.evaluate(axeSource) // runs as text, so the page's CSP stays as served
    const { violations, incomplete } = await page.evaluate((tags) => window.axe.run(document, { runOnly: tags }), AXE_TAGS)
    report.axe.push({
      browser: name,
      state,
      violations: violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target.join(' ')) })),
      incomplete: incomplete.map((v) => `${v.id} x${v.nodes.length}`),
    })
    if (options.shots) {
      quiet = true
      await page.screenshot({ path: join(options.shots, `${name}-${state}.png`), fullPage: true })
      quiet = false
    }
    const layout = await page.evaluate(() => ({
      sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      shown: [...document.querySelectorAll('[hidden]')].filter((node) => getComputedStyle(node).display !== 'none').map((node) => node.id || node.tagName),
      cut: [...document.querySelectorAll('.node-row__id, .node-row__meta, .node-row__evidence, .field-problem, .field-hint, .notice__text, .tag')]
        .filter((node) => node.offsetParent !== null && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow !== 'visible')
        .map((node) => node.textContent),
      // axe does not judge the edge of a field (WCAG 1.4.11).
      faint: (() => {
        const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        const rgb = (color) => {
          canvas.clearRect(0, 0, 1, 1)
          canvas.fillStyle = color
          canvas.fillRect(0, 0, 1, 1)
          return [...canvas.getImageData(0, 0, 1, 1).data]
        }
        const light = ([r, g, b]) => [r, g, b].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
        const ground = (node) => {
          for (let at = node; at !== null; at = at.parentElement) if (rgb(getComputedStyle(at).backgroundColor)[3] === 255) return rgb(getComputedStyle(at).backgroundColor)
          return [255, 255, 255]
        }
        return [...document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=range]), select, textarea')]
          .filter((node) => node.offsetParent !== null)
          .map((node) => {
            const [a, b] = [light(rgb(getComputedStyle(node).borderTopColor)), light(ground(node.parentElement))].sort((x, y) => y - x)
            return [node.id, (a + 0.05) / (b + 0.05)]
          })
          .filter(([, ratio]) => ratio < 3)
          .map(([id, ratio]) => `${id} ${ratio.toFixed(2)}`)
      })(),
      ids: (() => {
        const all = [...document.querySelectorAll('[id]')].map((node) => node.id)
        return all.filter((id, i) => all.indexOf(id) !== i)
      })(),
    }))
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 4).join(', ')}`), [], `axe: ${state}`)
    assert.ok(layout.sideways <= 0, `${state} scrolls sideways by ${layout.sideways}px`)
    assert.deepEqual(layout.shown, [], `hidden but shown: ${state}`)
    assert.deepEqual(layout.cut, [], `text is cut: ${state}`)
    assert.deepEqual(layout.faint, [], `field edges under 3:1: ${state}`)
    assert.deepEqual(layout.ids, [], `ids used twice: ${state}`)
  }
  const check = async (title, body) => {
    try {
      const note = await body()
      report.checks.push({ browser: name, check: title, passed: true, ...(note ? { note } : {}) })
      console.log(`ok   ${name}: ${title}${note ? ` (${note})` : ''}`)
    } catch (error) {
      report.checks.push({ browser: name, check: title, passed: false, error: error.message })
      console.log(`FAIL ${name}: ${title}\n     ${error.message.split('\n').slice(0, 8).join('\n     ')}`)
    }
  }
  /** Tab through the whole page. Every stop must show that it has the focus. */
  const tabWalk = async (state) => {
    // The skip link is the first stop. Tab goes on from wherever the focus was last.
    await focusOn('.skip-link')
    const stops = []
    for (let i = 0; i < 150; i++) {
      await page.keyboard.press(TAB)
      const look = () => page.evaluate(() => {
        const node = document.activeElement
        if (node === document.body || node === document.documentElement) return null
        const ring = node.querySelector(':scope > .gnode__ring')
        const box = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        return {
          key: node.getAttribute('data-fk') ?? (node.id || node.textContent.trim().slice(0, 30)),
          visible: ring === null ? style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2 : getComputedStyle(ring).stroke !== 'none' && parseFloat(getComputedStyle(ring).strokeWidth) >= 3,
          onScreen: box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth,
          last: node.matches('footer a'),
        }
      })
      let stop = await look()
      // WebKit on Linux scrolls to the new stop a moment after the key. One that never arrives still fails.
      for (const end = Date.now() + 1000; stop !== null && !stop.onScreen && Date.now() < end; stop = await look()) await settle(25)
      if (stop === null) break
      stops.push(stop)
      if (stop.last) break
    }
    report.tabStops[`${name} ${state}`] = stops.map((stop) => stop.key)
    assert.ok(stops.at(-1)?.last, `the walk ends at the footer link, not at ${stops.at(-1)?.key}`)
    assert.deepEqual(stops.filter((stop) => !stop.visible).map((stop) => stop.key), [], 'stops without a visible focus ring')
    assert.deepEqual(stops.filter((stop) => !stop.onScreen).map((stop) => stop.key), [], 'stops that are off screen')
    return `${stops.length} stops`
  }

  // ── The explorer ───────────────────────────────────────────────────────────

  await check('every state passes axe, fits the page and cuts no text', async () => {
    const wrong = []
    const states = [
      ['empty', '?scenario=none', false], ['loading', '?scenario=restore&preview=loading', false], ['failure', '?paste=unresolved-edge', false],
      ...['pipeline', 'restore', 'cycle', 'incomplete', 'correction', 'evidence', 'lineage', 'stress-chain'].map((id) => [id, `?scenario=${id}`, true]),
      ['filtered', '?scenario=pipeline&filter=invalid&select=', true],
    ]
    for (const [state, query, wait] of states) {
      await go(query, wait)
      await audit(state).catch((error) => wrong.push(error.message.split('\n')[0] + (error.actual ? ` ${JSON.stringify(error.actual).slice(0, 200)}` : '')))
    }
    assert.deepEqual(wrong, [])
    return `${states.length} states`
  })
  await check('dark theme, the paste dialog, long ids, 760 px and 320 px', async () => {
    const wrong = []
    const collect = (state) => audit(state).catch((error) => wrong.push(error.message.split('\n')[0] + (error.actual ? ` ${JSON.stringify(error.actual).slice(0, 200)}` : '')))
    await go('?scenario=evidence')
    await page.click('#theme-toggle')
    await collect('evidence-dark')
    await page.click('#paste-open')
    await collect('dialog-dark')
    await page.keyboard.press('Escape')
    await go('')
    await paste(LONG_IDS)
    await collect('long-ids')
    for (const width of [760, 320]) {
      await page.setViewportSize({ width, height: 800 })
      for (const id of ['evidence', 'incomplete', 'correction']) {
        await go(`?scenario=${id}`)
        await collect(`${id}-${width}`)
      }
    }
    await go('')
    await paste(LONG_IDS)
    await collect('long-ids-320')
    await page.setViewportSize({ width: 1440, height: 950 })
    assert.deepEqual(wrong, [])
  })
  await check('every tab stop shows the focus and is on screen', async () => {
    await go('?scenario=evidence')
    return tabWalk('evidence')
  })
  await check('list and graph: arrow keys, select, and Escape gives the focus back', async () => {
    await go('?scenario=pipeline&select=')
    await tabTo('row:primary-feed')
    await press('ArrowDown')
    await press('Enter')
    assert.equal(await focus(), 'row:mirror-feed')
    assert.match(await text('#why-body'), /^mirror-feed Fresh/)
    await press('Escape')
    assert.equal(await focus(), 'row:mirror-feed')
    await press('End')
    assert.equal(await focus(), 'row:compliance-pack')
    await focusOn('.gnode[tabindex="0"]')
    const from = await focus()
    await press('ArrowRight')
    const to = await focus()
    assert.notEqual(to, from)
    await press('Enter')
    assert.equal(await focus(), to)
    await press('Escape')
    assert.equal(await focus(), to)
  })
  await check('the focus never falls back to the page', async () => {
    const lost = []
    const expect = async (what, ...keys) => {
      const key = await focus()
      if (!keys.includes(key)) lost.push(`${what}: ${key}`)
    }
    await go('?scenario=none', false)
    await focusOn('[data-action=reset]')
    await press('Enter', 400)
    await expect('load from the empty state', 'overview-title')
    await go('?scenario=none', false)
    await focusOn('[data-action=paste]')
    await press('Enter')
    await page.fill('#paste-text', MIXED)
    await focusOn('#paste-load')
    await press('Enter', 400)
    await expect('paste from the empty state', 'overview-title')
    await go('?paste=unresolved-edge', false)
    await focusOn('[data-action=paste]')
    await press('Enter')
    await press('Escape')
    assert.notEqual(await focus(), 'BODY')
    await go('')
    await focusOn('#rev-prev')
    for (let i = 0; i < 4; i++) await press('Enter')
    await expect('Earlier at the first revision', 'rev-prev')
    await focusOn('#rev-next')
    for (let i = 0; i < 4; i++) await press('Enter')
    await expect('Later at the last revision', 'rev-next')
    await focusOn('#clear')
    await press('Enter')
    await expect('Clear', 'clear')
    await go('?scenario=stress-chain&rows=100')
    await page.fill('#list-search', 'step-0001')
    await settle(800)
    await page.fill('#list-search', 'step-000')
    await settle(800)
    await go('?scenario=stress-fanout&q=mesh-0&rows=100&select=')
    await focusOn('#page-prev')
    await press('Enter')
    await expect('Previous on the first page', 'page-prev')
    await focusOn('#compare-run')
    await press('Enter', 2500)
    await expect('Compare on a large snapshot', 'compare-result')
    await focusOn('#graph-truncation [data-raise]')
    await press('Enter', 2500)
    await expect('Raise the drawing limit', 'graph-title')
    await go('?scenario=pipeline&rev=1&select=mirror-feed')
    await focusOn('[data-proposal=delete]')
    await press('Enter')
    await expect('What if', 'why-title')
    await focusOn('[data-clear-whatif]')
    await press('Enter')
    await expect('Clear what-if', 'overview-title')
    assert.deepEqual(lost, [])
  })
  await check('each action is announced once', async () => {
    await go('')
    once(await heard(() => page.selectOption('#compare-from', '0')), /^Revision 0 compared with revision 3: .*Nodes deleted: 2/)
    once(await heard(() => page.click('#rev-prev')), /^Revision 2 of 3: FX rates refreshed\. .*5 nodes need review\.$|^Revision 2 of 3: /)
    once(await heard(() => page.click('.node-row[data-id=mirror-feed]')), /^Selected mirror-feed: Fresh\./)
    const verify = await heard(async () => {
      await page.click('#verify-run')
      await settle(300)
    })
    assert.match(verify.at(-1), /^Verified: /)
    await go('?scenario=incomplete&rev=0&select=calibration')
    once(await heard(() => page.click('[data-proposal=delete]')), /^The library rejected this change: unconfirmed deletion\.$/)
    await go('?paste=not-json', false)
    const recovered = await heard(async () => {
      await page.click('[data-action=reset]')
      await settle(400)
    })
    assert.equal(recovered.filter((line) => /Recovered/.test(line)).length, 1, JSON.stringify(recovered))
  })
  await check('the skip link leads to something on every screen', async () => {
    for (const [query, wait, target] of [['', true, 'node-list'], ['?scenario=none', false, 'stage-title'], ['?paste=not-json', false, 'stage-title']]) {
      await go(query, wait)
      await page.evaluate(() => { document.activeElement.blur(); window.scrollTo(0, 0) })
      await focusOn('.skip-link')
      await press('Enter')
      const at = await page.evaluate(() => ({ hash: location.hash, shown: document.querySelector(location.hash)?.getClientRects().length > 0 }))
      assert.deepEqual(at, { hash: `#${target}`, shown: true }, query)
    }
  })
  await check('evidence and unresolved lineage are said in words, with the next step', async () => {
    await go('')
    await paste(MIXED)
    assert.match(await row('retired'), /Removal confirmed$/)
    assert.match(await row('dark'), /Not observed$/)
    assert.match(await row('mirror'), /Observed$/)
    assert.match(await row('back'), /dependencies not known No evidence stated$/)
    await page.click('.node-row[data-id=back]')
    assert.match(await text('#why-body'), /Evidence and next step .*Dependencies not known\. .*Find out what this node was built from and declare those dependencies\./)
    const names = await page.evaluate(() => [...document.querySelectorAll('.gnode')].map((node) => node.getAttribute('aria-label')))
    assert.ok(names.includes('back: Unknown, dependencies not known, evidence: no evidence stated'), names.join(' | '))
    assert.match(await text('#graph-marks'), /not observed/)
    await page.click('.node-row[data-id=dark]')
    await focusOn('[data-show]')
    await press('Enter')
    assert.match(await text('#why-body'), /^back /)
  })
  await check('recovery: a refused snapshot is explained, corrected and loaded', async () => {
    await go('?paste=unresolved-edge', false)
    assert.equal(await text('#failure-message'), 'unresolved edge')
    await focusOn('[data-action=paste]')
    await press('Enter')
    const wrong = JSON.parse(await page.inputValue('#paste-text'))
    assert.equal(wrong.nodes[0].id, 'report', 'the refused text is still there to correct')
    wrong.nodes[0].groups = []
    await page.fill('#paste-text', JSON.stringify(wrong))
    await focusOn('#paste-load')
    await press('Enter')
    await ready()
    assert.match(await text('#app-state'), /^Recovered/)
    assert.match(await text('#notices'), /The earlier input failed with “unresolved edge”/)
  })

  // ── The editable preview ───────────────────────────────────────────────────

  await check('preview: keyboard only, live result while typing, undo and redo', async () => {
    await go('?scenario=pipeline&rev=1&select=mirror-feed')
    const link = page.url()
    await tabTo('edit-open')
    once(await heard(() => page.keyboard.press('Enter')), /^Edited copy open\. Edits change this copy only and are not recorded\.$/)
    assert.equal(await focus(), 'edit-title')
    assert.match(await page.title(), /^Edited copy · /)
    assert.equal(await page.isVisible('#history'), false)
    assert.match(await text('#notices'), /Preview of an edited copy .*Nothing here is recorded/)
    await audit('preview-start')
    await tabTo('edit-version')
    // A field that is reached with Tab has its text selected.
    await page.keyboard.press('ArrowRight')
    const said = await heard(() => page.keyboard.type('.5', { delay: 30 }))
    once(said, /^Copy updated: mirror-feed set to version v1\.5\. 5 nodes need review\./)
    // The result changed while the field still has the focus and the caret.
    assert.equal(await focus(), 'edit-version')
    assert.deepEqual(await page.evaluate(() => [document.activeElement.value, document.activeElement.selectionStart]), ['1.5', 3])
    assert.match(await row('clean-orders'), /Possible impact|Proven invalid|Unknown/)
    assert.match(await text('#edit-effects'), /clean-orders Preserved by alternative → /)
    await page.keyboard.type('.1')
    await settle(500)
    assert.equal(await page.inputValue('#edit-version'), '1.5.1')
    await audit('preview-edited')
    assert.deepEqual(await heard(() => focusOn('#edit-undo')), [], 'leaving the field says nothing new')
    once(await heard(() => page.keyboard.press('Enter')), /^Undone: mirror-feed set to version v1\.5\.1\. 0 nodes need review\./)
    assert.equal(await page.inputValue('#edit-version'), '1')
    assert.equal(await focus(), 'edit-undo', 'the focus stays on Undo when there is nothing left to undo')
    assert.equal(await page.getAttribute('#edit-undo', 'aria-disabled'), 'true')
    await press(`${MOD}+Shift+z`)
    assert.equal(await page.inputValue('#edit-version'), '1.5.1')
    await press(`${MOD}+z`)
    assert.equal(await page.inputValue('#edit-version'), '1')
    assert.equal(page.url(), link, 'the link stays the link of the recorded view')
  })
  await check('preview: an invalid value is explained at its field and the last valid result stays', async () => {
    await go('?scenario=pipeline&rev=1&select=mirror-feed')
    await page.click('#edit-open')
    await typeIn('#edit-version', '2')
    const result = await text('#node-list')
    const said = await heard(() => typeIn('#edit-version', ''))
    once(said, /^Not applied\. A complete manifest needs a version for every live node\. .*The result shows the last valid copy\.$/)
    const field = await page.evaluate(() => {
      const input = document.getElementById('edit-version')
      return { value: input.value, invalid: input.getAttribute('aria-invalid'), told: input.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id).innerText.trim()).join(' ') }
    })
    assert.equal(field.value, '')
    assert.equal(field.invalid, 'true')
    assert.match(field.told, /^A complete manifest needs a version/)
    assert.equal(await text('#node-list'), result)
    assert.match(await text('#edit-problems'), /1 value has a problem and is not applied/)
    await audit('preview-invalid')
    // From the form of another node there is a way back to the problem.
    await page.click('.node-row[data-id=fx-rates]')
    await focusOn('#edit-problems [data-select=mirror-feed]')
    await press('Enter')
    assert.equal(await focus(), 'edit-node-title')
    assert.equal(await page.getAttribute('#edit-version', 'aria-invalid'), 'true')
    await typeIn('#edit-version', '3')
    assert.equal(await page.getAttribute('#edit-version', 'aria-invalid'), null)
    assert.equal(await page.isVisible('#edit-problems'), false)
    // The manifest cannot be called complete while a version is unknown.
    await page.click('#edit-complete')
    await settle()
    await typeIn('#edit-version', '')
    await page.click('#edit-complete')
    await settle()
    assert.deepEqual(await page.evaluate(() => { const box = document.getElementById('edit-complete'); return [box.checked, box.getAttribute('aria-invalid'), document.getElementById(box.getAttribute('aria-describedby')).innerText.trim()] }), [true, 'true', '1 node has no version: mirror-feed. Enter it first.'])
    assert.match(await text('#app-state'), /^Partial/)
    await audit('preview-incomplete')
    // Typing and then a click on the checkbox at once: both edits arrive.
    await page.click('#edit-complete')
    await page.click('#edit-version')
    await page.keyboard.type('8')
    await page.click('#edit-complete')
    await settle(300)
    assert.deepEqual([await page.inputValue('#edit-version'), await page.isChecked('#edit-complete'), await page.isVisible('#edit-problems')], ['8', true, false])
    // EG-R1-05: typing or clearing version on a complete manifest and immediately
    // unchecking #edit-complete (within debounce) must flush and keep both edits.
    await page.click('#edit-version')
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.type('99')
    await page.click('#edit-complete')
    await settle(300)
    assert.deepEqual([await page.inputValue('#edit-version'), await page.isChecked('#edit-complete')], ['99', false])
    await page.click('#edit-complete')
    await settle(150)
    await page.click('#edit-version')
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.press('Backspace')
    await page.click('#edit-complete')
    await settle(300)
    assert.deepEqual([await page.inputValue('#edit-version'), await page.isChecked('#edit-complete')], ['', false])
  })
  await check('preview: dependencies by keyboard, and where the focus goes', async () => {
    await go('?scenario=pipeline&rev=0&select=revenue-model')
    await page.click('#edit-open')
    await focusOn('#edit-add-0')
    await page.keyboard.type('nope')
    once(await heard(() => page.keyboard.press('Enter')), /^Not applied\. No node has this id\./)
    assert.equal(await focus(), 'edit-add-0')
    assert.equal(await page.getAttribute('#edit-add-0', 'aria-invalid'), 'true')
    await page.keyboard.type('x')
    await settle()
    assert.equal(await page.getAttribute('#edit-add-0', 'aria-invalid'), null, 'typing clears the message')
    await page.keyboard.press(`${MOD}+a`)
    await page.keyboard.type('legacy-export')
    await press('Enter')
    assert.equal(await focus(), 'edit-add-0')
    assert.equal(await page.inputValue('#edit-add-0'), '')
    assert.match(await row('revenue-model'), /unknown input version/)
    await focusOn('[data-fk="edit-approve-0-2"]')
    await press('Enter')
    assert.equal(await focus(), 'edit-approve-0-2')
    assert.match(await row('revenue-model'), /^revenue-model v1 Fresh/)
    for (const [from, to] of [['edit-remove-0-1', 'edit-remove-0-1'], ['edit-remove-0-1', 'edit-remove-0-0'], ['edit-remove-0-0', 'edit-group-input']]) {
      await focusOn(`[data-fk="${from}"]`)
      await press('Enter')
      assert.equal(await focus(), to, `after ${from}`)
    }
    assert.match(await text('#edit-note'), /It has no dependencies now, so it counts as a source\./)
    await page.selectOption('#edit-group-rule', 'any-of')
    await focusOn('#edit-group-input')
    await page.keyboard.type('clean-orders')
    await press('Enter')
    assert.equal(await focus(), 'edit-add-0')
    assert.equal(await page.inputValue('#edit-rule-0'), 'any-of')
    await audit('preview-dependencies')
  })
  await check('preview: delete, bring back, declare lineage, add a node', async () => {
    await go('?scenario=lineage&rev=0&select=plot')
    await page.click('#edit-open')
    await focusOn('[data-fk=edit-delete]')
    await press('Enter')
    assert.equal(await focus(), 'edit-node-title')
    assert.match(await text('#edit-node'), /^Deleted: plot/)
    await audit('preview-deleted')
    await focusOn('[data-fk=edit-reappear]')
    await press('Enter')
    assert.equal(await focus(), 'edit-node-title')
    assert.match(await text('#edit-node'), /Dependencies not known/)
    assert.match(await row('plot'), /dependencies not known/)
    await audit('preview-lineage')
    await focusOn('[data-fk=edit-source]')
    await press('Enter')
    assert.equal(await focus(), 'edit-group-input')
    await focusOn('#edit-new-id')
    await press('Enter')
    assert.equal(await focus(), 'edit-new-id')
    await page.keyboard.type('extra')
    await press('Enter')
    assert.equal(await focus(), 'edit-new-version', 'the field that is wrong')
    assert.equal(await page.getAttribute('#edit-new-id', 'aria-invalid'), null)
    await page.keyboard.type('1')
    await press('Enter')
    assert.equal(await focus(), 'edit-node-title')
    assert.match(await text('#edit-node'), /^Edit extra/)
    // On an incomplete manifest a deletion needs its own confirmation.
    await page.click('#edit-complete')
    await settle()
    await focusOn('[data-fk=edit-delete]')
    await press('Enter')
    assert.equal(await focus(), 'edit-confirmed')
    assert.equal(await page.getAttribute('#edit-confirmed', 'aria-invalid'), 'true')
    await audit('preview-confirm')
    await press('Space')
    await focusOn('[data-fk=edit-delete]')
    await press('Enter')
    assert.match(await row('extra'), /Removal confirmed/)
  })
  await check('preview: every tab stop shows the focus, and Escape in a field keeps the form', async () => {
    await go('?scenario=evidence')
    await page.click('#edit-open')
    const note = await tabWalk('preview')
    await focusOn('#edit-version')
    await press('Escape')
    assert.equal(await focus(), 'edit-version')
    return note
  })
  await check('preview: a click right after typing is not lost', async () => {
    await go('?scenario=pipeline&rev=1&select=mirror-feed')
    await page.click('#edit-open')
    await page.click('#edit-version')
    await page.keyboard.type('9')
    await page.click('.node-row[data-id=fx-rates]')
    await settle()
    assert.match(await text('#edit-node'), /^Edit fx-rates/)
    assert.match(await row('mirror-feed'), /v19|v91/)
    await page.click('#edit-version')
    await page.keyboard.type('9')
    await page.click('#edit-undo')
    await settle()
    assert.match(await row('fx-rates'), /v3 Fresh/, 'Undo takes back the value that was just typed')
    assert.match(await row('mirror-feed'), /v19|v91/)
  })
  await check('preview: discard, bring back, and switching away keep the edits recoverable', async () => {
    await go('?scenario=pipeline&rev=1&select=mirror-feed')
    const recorded = await text('#node-list')
    await page.click('#edit-open')
    await typeIn('#edit-version', '2')
    const edited = await text('#node-list')
    assert.notEqual(edited, recorded)
    await focusOn('#edit-discard')
    once(await heard(() => page.keyboard.press('Enter')), /^Back to the recorded view\. The edited copy was discarded\. You can bring it back until you reload the page\.$/)
    assert.equal(await focus(), 'edit-open')
    assert.equal(await text('#node-list'), recorded)
    assert.equal(await page.isVisible('#edit'), false)
    await audit('preview-discarded')
    await focusOn('[data-copy-back]')
    await press('Enter')
    assert.equal(await focus(), 'edit-title')
    assert.equal(await text('#node-list'), edited)
    // Another scenario closes the copy, and an empty page still offers it.
    await page.selectOption('#scenario', 'cycle')
    await settle(400)
    assert.match(await text('#notices'), /Edited copy discarded/)
    await page.click('#clear')
    await settle()
    await focusOn('[data-action=copy-back]')
    await press('Enter')
    assert.equal(await text('#node-list'), edited)
    assert.equal(await page.inputValue('#scenario'), 'pipeline')
    await page.click('#edit-discard')
    await focusOn('[data-dismiss=copy]')
    await press('Enter')
    assert.equal(await focus(), 'overview-title')
    assert.equal(await page.isVisible('[data-copy-back]'), false)
    // A copy without edits closes without a trace.
    await page.click('#edit-open')
    await page.click('#edit-discard')
    await settle()
    assert.equal(await page.isVisible('[data-copy-back]'), false)
  })
  await check('preview: nothing is stored or sent, and only Export makes a file', async () => {
    await go('?scenario=evidence')
    let downloads = 0
    const count = () => { downloads += 1 }
    page.on('download', count)
    await page.click('#edit-open')
    await typeIn('#edit-version', '2')
    await page.click('#edit-complete')
    await settle(300)
    const kept = await page.evaluate(async () => ({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie, databases: (await indexedDB.databases?.())?.length ?? 0 }))
    assert.deepEqual(kept, { local: 0, session: 0, cookie: '', databases: 0 })
    assert.equal(downloads, 0)
    await focusOn('#edit-export')
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')])
    page.off('download', count)
    assert.equal(download.suggestedFilename(), 'edited-preview-copy.json')
    const file = readFileSync(await download.path(), 'utf8')
    assert.match(JSON.parse(file).note, /^Edited preview copy\./)
    assert.equal(await focus(), 'edit-export')
    const edited = await text('#node-list')
    await page.click('#edit-discard')
    await paste(file)
    assert.equal(await text('#overview-title'), 'Pasted copy from an edited preview')
    assert.equal((await text('#node-list')).replaceAll(' · selected', ''), edited.replaceAll(' · selected', ''))
  })
  await check('preview: leaving the page with edits asks first', async () => {
    // Close the tab as a person does. A scripted reload did not ask in Firefox 139.
    const leave = async (typed, wait) => {
      const tab = await context.newPage()
      const questions = []
      tab.on('dialog', (dialog) => {
        questions.push(dialog.type())
        return dialog.accept()
      })
      await tab.goto(`${origin}/demo/`)
      await tab.click('#edit-open')
      await tab.click('#edit-version')
      await tab.keyboard.type(typed)
      await tab.waitForTimeout(wait)
      const closed = tab.waitForEvent('close')
      await tab.close({ runBeforeUnload: true })
      await closed
      return questions
    }
    assert.deepEqual(await leave('', 0), [], 'no question without edits')
    assert.deepEqual(await leave('9', 0), ['beforeunload'], 'typed a moment ago, not in the copy yet')
    assert.deepEqual(await leave('9', 700), ['beforeunload'], 'in the copy')
  })
  await check('preview: dark theme and 320 px', async () => {
    await page.setViewportSize({ width: 320, height: 800 })
    await go('?scenario=pipeline&select=revenue-model')
    await page.click('#edit-open')
    await typeIn('#edit-version', '')
    await audit('preview-320')
    await page.click('.node-row[data-id=mirror-feed]')
    await settle()
    assert.equal(await focus(), 'edit-node-title', 'on a narrow screen a selection leads to the form')
    await page.setViewportSize({ width: 1440, height: 950 })
    await page.click('#theme-toggle')
    await audit('preview-dark')
  })
  await check('no script error and no request that leaves this computer', () => {
    assert.deepEqual(problems, [])
    assert.deepEqual([...outside], [])
  })
  await browser.close()
}

try {
  for (const name of names) {
    try {
      await run(name)
    } catch (error) {
      report.checks.push({ browser: name, check: 'browser run', passed: false, error: error.message.slice(0, 600) })
      console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`)
    }
  }
} finally {
  server.kill()
}
const failed = report.checks.filter((check) => !check.passed).length
if (options.out) writeFileSync(options.out, `${JSON.stringify(report, null, 1)}\n`)
console.log(`${report.checks.length - failed} passed, ${failed} failed; axe states ${report.axe.length}, violations ${report.axe.reduce((sum, state) => sum + state.violations.length, 0)}`)
process.exitCode = failed ? 1 : 0
