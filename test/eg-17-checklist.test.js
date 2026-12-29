import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyChanges, planReview, reverifyInputs, validateSnapshot } from '../index.js'

const scope = 'books'
const edge = (id, consumedVersion = '1') => ({ id, consumedVersion })
const node = (id, ...inputs) => ({ scope, id, version: '1', inputs: inputs.map(i => edge(i)) })
const alt = (id, ...groups) => ({ scope, id, version: '1', groups })
const any = (...inputs) => ({ mode: 'any-of', inputs })
const graph = (...nodes) => ({ scope, complete: true, nodes })
const change = (id, from = '1', to = '2') => ({ scope, id, from, to })
const deletion = id => ({ scope, id, kind: 'delete', from: '1' })
const updates = [change('book')]
const diamond = graph(node('book'), node('index', 'book'), node('notes', 'book'), node('guide', 'index', 'notes'))
const chain = graph(node('book'), node('notes', 'book'), node('guide', 'notes'))
const ids = items => items.map(item => item.id)

test('EG-17: a clearance is conditional on the entire frontier, not just one path', () => {
  const plan = planReview(diamond, updates)
  assert.deepEqual(ids(plan.items), ['index', 'notes', 'guide'])
  assert.deepEqual(plan.items.map(i => i.downstreamAffected), [1, 1, 0])
  assert.deepEqual(plan.items.map(i => i.clearsIfUnchanged), [false, false, true])
  assert.equal(plan.totalCount, 3)
  assert.equal(plan.mustCheckFirstCount, 2)
  assert.equal(plan.clearsIfUnchangedCount, 1)
  assert.equal(plan.remainingIfChangedCount, 1)
  assert.deepEqual(plan.items[2].shortestPath, ['book', 'index', 'guide'])
  const partial = reverifyInputs(applyChanges(diamond, updates), { id: 'index' })
  assert.deepEqual(ids(validateSnapshot(partial).affected), ['notes', 'guide'])
  assert.deepEqual(validateSnapshot(reverifyInputs(partial, { id: 'notes' })).affected, [])
})

test('EG-17: standard inputs have no approvals; plans can only prioritize', () => {
  const g = { ...chain, nodes: chain.nodes.map(n => ({ ...n, inputs: ids(n.inputs) })) }
  const p = planReview(g, updates)
  assert.equal(p.shape, 'standard')
  assert.equal(p.clearsIfUnchangedCount, 0)
  assert.equal(p.uncertifiedIfUnchangedCount, 1)
  assert.equal(p.items[1].clearance, 'uncertified')
})

test('EG-17: incomplete coverage requires observation of the entire closure', () => {
  const g = { ...chain, complete: false, nodes: chain.nodes.map(n => ({ ...n, evidence: 'observed' })) }
  g.nodes[0].version = '2'
  assert.equal(planReview(g).clearsIfUnchangedCount, 1)
  delete g.nodes[0].evidence
  assert.equal(planReview(g).uncertifiedIfUnchangedCount, 1)
  g.nodes[0].version = null
  assert.equal(planReview(g).items[0].action, 'recoverVersion')
  assert.equal(planReview(g).blockedCount, 1)
})

test('EG-17: deletion, restoration, unresolved lineage and strict reversions', () => {
  const g = applyChanges(chain, [deletion('book')])
  const p = planReview(g)
  assert.deepEqual(ids(p.items), ['notes', 'guide'])
  assert(p.items.every(i => i.provenInvalid && !i.clearsIfUnchanged))
  assert.equal(p.items[0].action, 'replaceInput')
  const back = { scope, id: 'book', kind: 'restore', to: '1' }
  assert.equal(planReview(g, [back]).clearsIfUnchangedCount, 1)
  const unknown = planReview(g, [{ ...back, kind: 'reappear' }])
  assert.equal(unknown.items[0].action, 'rewire')
  assert.equal(unknown.clearsIfUnchangedCount, 0)
  const strict = applyChanges({ ...chain, strictApprovals: true }, updates)
  assert.equal(planReview(strict, [change('book', '2', '1')]).mustCheckFirstCount, 1)
})

test('EG-17: satisfied groups are not causal, cycles require a grounded escape', () => {
  const cycle = graph(alt('guide', any(edge('notes'))), alt('notes', any(edge('guide'))))
  assert(planReview(cycle).items.every(i => i.action === 'resolveCycle' && i.downstreamAffected === 1))
  const g = graph(alt('book'), alt('notes', any(edge('guide'), edge('book', '0'))),
    alt('guide', any(edge('notes'))), alt('index', any(edge('guide'), edge('book'))))
  const p = planReview(g)
  assert.deepEqual(ids(p.items), ['notes', 'guide'])
  assert.equal(p.items[0].mustCheckFirst, true)
  assert.equal(p.items[1].clearsIfUnchanged, true)
})

test('EG-17: incomplete alternatives promote newly exposed stale edges when unsatisfiedGroups empties', () => {
  const obs = n => ({ ...n, evidence: 'observed' })
  const g = {
    scope, complete: false,
    nodes: [
      { scope, id: 'd', version: '2', groups: [] },
      obs(alt('g')),
      obs({ scope, id: 's', version: '2', groups: [] }),
      obs(alt('m', { mode: 'all-of', inputs: [edge('s')] })),
      alt('n', any(edge('d'), edge('g')), { mode: 'all-of', inputs: [edge('m')] }),
    ],
  }
  const p = planReview(g)
  assert.deepEqual(ids(p.items), ['m', 'n'])
  assert.deepEqual(p.items.map(i => [i.id, i.tier, i.action]), [
    ['m', 'mustCheck', 'reverify'],
    ['n', 'mustCheck', 'reverify'],
  ])
  assert.equal(p.blockedCount, 0)
})

test('EG-17: inferred-only paths are confirmation requests, never proof', () => {
  const g = graph(node('book'), node('notes'), node('guide', 'notes'))
  const opts = { inferredEdges: [{ from: 'book', to: 'notes' }, { from: 'notes', to: 'guide' }] }
  const p = planReview(g, [deletion('book')], opts)
  assert.equal(p.needsConfirmationCount, 2)
  assert.equal(p.items[0].action, 'confirmInput')
  assert.deepEqual(p.items[0].inferredInputs, ['book'])
  assert.deepEqual(p.items[1].inferredInputs, [])
  assert(p.items.every(i => !i.provenInvalid && i.needsConfirmation && !i.clearsIfUnchanged))
  assert.equal(planReview(g, updates, opts).clearsIfUnchangedCount, 0)
  assert.deepEqual(planReview(g, updates).items, [])
})

test('EG-17: path budgets retain both ends; count budget truncates explicitly', () => {
  const nodes = Array.from({ length: 2500 }, (_, i) => i ? node(String(i), String(i - 1)) : node('0'))
  const p = planReview(graph(...nodes), [change('0')], { maxPathNodes: 3, maxDownstreamWork: 0 })
  assert.deepEqual(p.truncated, { paths: true, downstream: true })
  assert.deepEqual(p.items.at(-1).shortestPath, ['0', '2498', '2499'])
  assert.equal(p.items.at(-1).shortestPathLength, 2499)
  assert.equal(p.items[0].downstreamAffected, null)
  const full = planReview(graph(...nodes.slice(0, 70)), [change('0')])
  assert.equal(full.items[0].downstreamAffected, 68)
})

function once(value) {
  if (value === null || typeof value !== 'object') return value
  const copy = Array.isArray(value) ? [] : {}
  for (const [key, v] of Object.entries(value)) {
    const child = once(v)
    let read = false
    Object.defineProperty(copy, key, { enumerable: true, get() {
      assert(!read, `read twice: ${key}`)
      read = true
      return child
    } })
  }
  return Object.freeze(copy)
}

test('EG-17: caller fields read once, prototype keys safe, errors fixed', () => {
  const g = graph(node('__proto__'), node('constructor', '__proto__'), node('toString'))
  const changes = [change('__proto__')]
  const opts = { inferredEdges: [{ from: 'constructor', to: 'toString' }] }
  assert.deepEqual(planReview(once(g), once(changes), once(opts)), planReview(g, changes, opts))
  for (const o of [{ secret: true }, { maxPathNodes: 1 }, { maxDownstreamWork: -1 },
    { inferredEdges: [{ from: 'secret', to: 'constructor' }] }, { inferredEdges: new Array(1) }]) {
    assert.throws(() => planReview(g, changes, o), { message: 'invalid options' })
  }
  assert.throws(() => planReview(g, [change('secret')]), { message: 'invalid change' })
})

test('EG-17: CLI text, JSON, and failures do not leak a path', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'checklist-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const file = join(tmp, 'graph.json')
  writeFileSync(file, JSON.stringify({ ...chain, complete: false }))
  const args = ['cli.js', 'checklist', file, '--changed', 'book']
  assert.match(execFileSync(process.execPath, args, { encoding: 'utf8' }), /not certified/)
  const plan = JSON.parse(execFileSync(process.execPath, [...args, '--json']))
  assert.equal(plan.uncertifiedIfUnchangedCount, 1)
  const bad = spawnSync(process.execPath, ['cli.js', 'checklist', file + 'secret'], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert(!bad.stderr.includes('secret'))
})
