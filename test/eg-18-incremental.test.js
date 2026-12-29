import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyChanges, createIncrementalGraph, evaluateAlternatives, impact,
  reverifyInputs, rewireInputs, validateSnapshot,
} from '../index.js'

const scope = 'weather'
const change = (id, from = '1', to = '2') => ({ scope, id, from, to })
const edge = id => ({ id, consumedVersion: '1' })
const any = (...ids) => ({ mode: 'any-of', inputs: ids.map(edge) })
const all = (...ids) => ({ mode: 'all-of', inputs: ids.map(edge) })
const alt = (id, ...groups) => ({ scope, id, version: '1', groups })
const graph = (...nodes) => ({ scope, nodes, complete: true, lifecycle: true })
const cycle = graph(alt('forecast', any('model')), alt('model', any('forecast', 'station')),
  alt('station'), alt('bulletin', all('forecast', 'model')))

function check(handle, current, changes = [], evaluate = evaluateAlternatives) {
  const baseline = evaluate(current, changes)
  const actual = handle.evaluate(changes)
  assert.deepEqual(actual, baseline)
  assert.equal(JSON.stringify(actual), JSON.stringify(baseline))
}

test('EG-18: a cyclic any-of loses and regains its only grounded escape', () => {
  const h = createIncrementalGraph(cycle)
  const changes = [change('station')]
  check(h, cycle, changes)
  assert.deepEqual(h.evaluate(changes).unresolvedCycleNodes, ['forecast', 'model', 'bulletin'])
  check(h, cycle)
  h.applyChanges(changes)
  const stale = applyChanges(cycle, changes)
  check(h, stale)
  h.reverifyInputs({ id: 'model' })
  check(h, reverifyInputs(stale, { id: 'model' }))
  h.rewireInputs({ id: 'model', groups: [any('forecast')] })
  check(h, rewireInputs(stale, { id: 'model', groups: [any('forecast')] }))
})

test('EG-18: competing escapes change grounding depth and downstream FIFO tie-breaks', () => {
  const g = graph(alt('other'), alt('station'), alt('b', all('station')), alt('a', all('other')),
    alt('mirror', any('a')), alt('model', any('b', 'mirror', 'forecast')),
    alt('forecast', all('model'), any('model', 'b')), alt('report', all('forecast', 'mirror')))
  const h = createIncrementalGraph(g)
  for (const c of [[], [change('station')], [change('a')], [change('a'), change('b')]]) check(h, g, c)
  assert.equal(h.evaluate([change('station')]).grounding.find(n => n.id === 'model').depth, 3)
})

test('EG-18: cyclic and any-of differential stress across edits and speculative changes', () => {
  let seed = 17
  const pick = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  for (let t = 0; t < 40; t++) {
    const ids = Array.from({ length: 7 }, (_, i) => `n${i}`)
    let g = graph(...ids.map((id, i) => {
      if (!i) return alt(id)
      const members = new Set([ids[1 + i % 6], ids[pick(7)]])
      return alt(id, any(...members), ...(pick(4) === 0 ? [all(ids[pick(7)])] : []))
    }))
    g.strictApprovals = !!(t % 2)
    if (t % 3 === 0) {
      g.complete = false
      for (const n of g.nodes) if (pick(5)) n.evidence = 'observed'
    }
    if (t % 4 === 0) g.nodes.reverse()
    const h = createIncrementalGraph(g)
    for (let step = 0; step < 8; step++) {
      const n = g.nodes[pick(7)]
      const c = [change(n.id, n.version, n.version === '1' ? '2' : '1')]
      check(h, g, c)
      if (pick(3)) {
        h.applyChanges(c)
        g = applyChanges(g, c)
      } else {
        h.reverifyInputs({ id: n.id })
        g = reverifyInputs(g, { id: n.id })
      }
      check(h, g)
      assert.deepEqual(h.snapshot(), g)
    }
  }
})

test('EG-18: all shapes preserve lifecycle opt-in, witness order and committed snapshot', () => {
  for (const [shape, evaluate] of [['standard', impact], ['versioned', validateSnapshot], ['alternatives', evaluateAlternatives]]) {
    const nodes = ['__proto__', 'constructor', 'forecast', 'station'].map((id, i) => {
      const deps = i === 2 ? ['constructor', '__proto__'] : i === 1 ? ['station'] : []
      if (shape === 'alternatives') return alt(id, ...(deps.length ? [any(...deps)] : []))
      return { id, scope, version: '1', inputs: shape === 'standard' ? deps : deps.map(edge) }
    })
    let g = { scope, nodes, complete: true }
    const legacy = createIncrementalGraph(g, { shape })
    check(legacy, g, [change('station')], evaluate)
    nodes[0].generation = 0
    const h = createIncrementalGraph(g, { shape })
    check(h, g, [change('station')], evaluate)
    for (const changes of [[], [{ scope, id: 'station', kind: 'delete', from: '1' }],
      [{ scope, id: 'station', kind: 'restore', to: '1' }]]) {
      check(h, g, changes, evaluate)
      h.applyChanges(changes)
      g = applyChanges(g, changes)
      assert.deepEqual(h.snapshot(), g)
      check(h, g, [], evaluate)
    }
  }
})

test('EG-18: invalid operations are atomic, options are closed, and no caller data is retained', () => {
  const input = structuredClone(cycle)
  const h = createIncrementalGraph(input)
  input.nodes[0].groups[0].inputs[0].id = 'other'
  for (const f of [() => h.applyChanges([change('station'), change('secret')]),
    () => h.reverifyInputs({ id: 'model', inputs: ['station', 'secret'] }),
    () => h.rewireInputs({ id: 'station', groups: [any('secret')] }),
    () => h.evaluate([change('secret')])]) {
    assert.throws(f, e => !e.message.includes('secret'))
    check(h, cycle)
  }
  assert.throws(() => createIncrementalGraph(input, { secret: 1 }), { message: 'invalid options' })
  h.snapshot().nodes.splice(0)
  h.evaluate().fresh.splice(0)
  check(h, cycle)
})

test('EG-18: a small tail of a connected graph does not revisit the long prefix', () => {
  const nodes = Array.from({ length: 5000 }, (_, i) => i ? alt(String(i), all(String(i - 1))) : alt('0'))
  nodes[4998].groups = [any('4997', '4993')]
  const g = graph(...nodes)
  const h = createIncrementalGraph(g)
  check(h, g, [change('4993')])
  assert.equal(h.stats().mode, 'incremental')
  assert(h.stats().visitedNodes < 20)
})

test('EG-18: GFP candidate pruning does not double-decrement competing cycle members', () => {
  // Regression for a two-node cycle (n2 <-> n6) regaining GFP membership when a
  // sibling candidate (n5) fails during initial pruning.
  const g = {
    scope: 's',
    complete: true,
    nodes: [
      { scope: 's', id: 'n0', version: 'v2', groups: [] },
      { scope: 's', id: 'n1', version: 'v3', groups: [{ mode: 'any-of', inputs: [{ id: 'n0', consumedVersion: 'v2' }] }] },
      {
        scope: 's', id: 'n2', version: 'v1',
        groups: [
          { mode: 'any-of', inputs: [{ id: 'n1', consumedVersion: 'v3' }, { id: 'n6', consumedVersion: 'v3' }] },
          { mode: 'any-of', inputs: [{ id: 'n6', consumedVersion: 'v3' }, { id: 'n4', consumedVersion: 'v3' }, { id: 'n1', consumedVersion: 'v3' }] },
          { mode: 'any-of', inputs: [{ id: 'n0', consumedVersion: 'v2' }, { id: 'n1', consumedVersion: 'v3' }] },
        ],
      },
      { scope: 's', id: 'n3', version: 'v1', groups: [{ mode: 'all-of', inputs: [{ id: 'n2', consumedVersion: 'v1' }, { id: 'n5', consumedVersion: 'v2' }] }] },
      { scope: 's', id: 'n4', version: 'v3', groups: [{ mode: 'any-of', inputs: [{ id: 'n3', consumedVersion: 'v1' }] }] },
      {
        scope: 's', id: 'n5', version: 'v2',
        groups: [
          { mode: 'any-of', inputs: [{ id: 'n3', consumedVersion: 'v1' }, { id: 'n4', consumedVersion: 'v3' }, { id: 'n0', consumedVersion: 'v2' }] },
          { mode: 'any-of', inputs: [{ id: 'n1', consumedVersion: 'v3' }, { id: 'n0', consumedVersion: 'v2' }] },
          { mode: 'all-of', inputs: [{ id: 'n3', consumedVersion: 'v1' }, { id: 'n2', consumedVersion: 'v1' }] },
        ],
      },
      { scope: 's', id: 'n6', version: 'v3', groups: [{ mode: 'any-of', inputs: [{ id: 'n5', consumedVersion: 'v2' }, { id: 'n2', consumedVersion: 'v1' }] }] },
    ],
  }
  const h = createIncrementalGraph(g, { shape: 'alternatives' })
  let cur = g
  const c0 = [{ scope: 's', id: 'n0', from: 'v2', to: 'v1' }]
  h.applyChanges(c0)
  cur = applyChanges(cur, c0)
  check(h, cur)
  h.reverifyInputs({ id: 'n2' })
  cur = reverifyInputs(cur, { id: 'n2' })
  check(h, cur)
  assert.deepEqual(h.evaluate().unresolvedCycleNodes, ['n2', 'n6'])
})

test('EG-18: strictApprovals tombstone former-edge lapse and explicit generation:0 lifecycle flag', () => {
  const g = {
    scope,
    complete: true,
    strictApprovals: true,
    nodes: [
      { scope, id: 'source', version: '1', generation: 0, inputs: [] },
      { scope, id: 'mid', version: '1', inputs: [{ id: 'source', consumedVersion: '1', consumedGeneration: 0 }] },
      { scope, id: 'leaf', version: '1', inputs: [{ id: 'mid', consumedVersion: '1' }] },
    ],
  }
  const h = createIncrementalGraph(g, { shape: 'versioned' })
  let cur = g
  check(h, cur, [], validateSnapshot)
  const steps = [
    [{ scope, id: 'mid', kind: 'delete', from: '1' }],
    [change('source', '1', '2')],
    [change('source', '2', '1')],
    [{ scope, id: 'mid', kind: 'restore', to: '1' }],
  ]
  for (const ch of steps) {
    check(h, cur, ch, validateSnapshot)
    h.applyChanges(ch)
    cur = applyChanges(cur, ch)
    assert.deepEqual(h.snapshot(), cur)
    check(h, cur, [], validateSnapshot)
  }
  // Explicit generation: 0 drops after a no-op committed applyChanges([]), matching writeSnapshot.
  const zeroGen = {
    scope,
    complete: true,
    nodes: [
      { scope, id: 'a', version: '1', generation: 0, inputs: [] },
      { scope, id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1', consumedGeneration: 0 }] },
    ],
  }
  const hz = createIncrementalGraph(zeroGen, { shape: 'versioned' })
  check(hz, zeroGen, [], validateSnapshot)
  hz.applyChanges([])
  const afterNoOp = applyChanges(zeroGen, [])
  check(hz, afterNoOp, [], validateSnapshot)
})

function once(value) {
  if (value === null || typeof value !== 'object') return value
  const copy = Array.isArray(value) ? [] : {}
  for (const [k, v] of Object.entries(value)) {
    const child = once(v)
    let read = false
    Object.defineProperty(copy, k, {
      enumerable: true,
      get() {
        assert(!read, `property read twice: ${k}`)
        read = true
        return child
      },
    })
  }
  return Object.freeze(copy)
}

test('EG-18: caller inputs are read once across incremental and full-fallback paths', () => {
  const h = createIncrementalGraph(once(cycle), once({ shape: 'alternatives' }))
  check(h, cycle, [])
  const c1 = [change('station')]
  const r1 = h.evaluate(once(c1))
  assert.deepEqual(r1, evaluateAlternatives(cycle, c1))
  h.applyChanges(once(c1))
  let cur = applyChanges(cycle, c1)
  h.reverifyInputs(once({ id: 'model', inputs: ['station'] }))
  cur = reverifyInputs(cur, { id: 'model', inputs: ['station'] })
  h.rewireInputs(once({ id: 'bulletin', groups: [any('forecast', 'station')] }))
  cur = rewireInputs(cur, { id: 'bulletin', groups: [any('forecast', 'station')] })
  check(h, cur)

  // Budget overflow triggers full fallback while still reading changes once.
  const n = 9000
  const chainNodes = Array.from({ length: n }, (_, i) => ({
    scope,
    id: `n${i}`,
    version: '1',
    inputs: i === 0 ? [] : [`n${i - 1}`],
  }))
  const big = { scope, complete: true, nodes: chainNodes }
  const hb = createIncrementalGraph(big, { shape: 'standard' })
  const fullChanges = [change('n0')]
  const fb = hb.evaluate(once(fullChanges))
  assert.equal(hb.stats().mode, 'full')
  assert.deepEqual(fb, impact(big, fullChanges))
})

test('EG-18: incomplete manifests with observed evidence and confirmedAbsent match full evaluator', () => {
  const obs = (id, ...groups) => ({ scope, id, version: '1', evidence: 'observed', groups })
  const g = {
    scope,
    complete: false,
    nodes: [
      obs('s1'),
      obs('s2'),
      { scope, id: 'dark', version: null, evidence: 'unobserved', groups: [] },
      obs('m', any('s1', 's2')),
      { scope, id: 'unobs', version: '1', groups: [all('m')] },
      obs('out', all('m')),
    ],
  }
  const h = createIncrementalGraph(g, { shape: 'alternatives' })
  let cur = g
  for (const ch of [
    [],
    [{ scope, id: 's1', kind: 'delete', from: '1', evidence: 'confirmedAbsent' }],
    [{ scope, id: 's2', kind: 'loseVisibility', from: '1' }],
    [change('s1')],
  ]) {
    check(h, cur, ch)
  }
  const del1 = [{ scope, id: 's1', kind: 'delete', from: '1', evidence: 'confirmedAbsent' }]
  h.applyChanges(del1)
  cur = applyChanges(cur, del1)
  check(h, cur)
  const del2 = [{ scope, id: 's2', kind: 'delete', from: '1', evidence: 'confirmedAbsent' }]
  check(h, cur, del2)
  h.applyChanges(del2)
  cur = applyChanges(cur, del2)
  check(h, cur)
  assert.deepEqual(h.evaluate().provenInvalidNodes, ['s1', 's2', 'm', 'out'])
})

test('EG-18: reaching MAX_SAFE_INTEGER generation rejects subsequent mutators and evaluate across all shapes', () => {
  const maxGen = Number.MAX_SAFE_INTEGER - 1
  for (const [shape, nodes] of [
    [
      'standard',
      [
        { scope, id: 'a', state: 'deleted', deletedFromVersion: '1', generation: maxGen, inputs: [] },
        { scope, id: 'b', version: '1', inputs: ['a'] },
      ],
    ],
    [
      'versioned',
      [
        { scope, id: 'a', state: 'deleted', deletedFromVersion: '1', generation: maxGen, inputs: [] },
        { scope, id: 'b', version: '1', inputs: [{ id: 'a', consumedVersion: '1' }] },
      ],
    ],
    [
      'alternatives',
      [
        { scope, id: 'a', state: 'deleted', deletedFromVersion: '1', generation: maxGen, groups: [] },
        { scope, id: 'b', version: '1', groups: [{ mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1' }] }] },
      ],
    ],
  ]) {
    const g = { scope, complete: true, nodes }
    const h = createIncrementalGraph(g, { shape })
    const restore = [{ scope, id: 'a', kind: 'restore', to: '1' }]
    const afterRestore = applyChanges(g, restore)
    h.applyChanges(restore)
    assert.deepEqual(h.snapshot(), afterRestore)
    assert.throws(() => h.evaluate([]), { message: 'invalid node' })
    assert.throws(() => h.applyChanges([change('b')]), { message: 'invalid node' })
    assert.throws(() => h.reverifyInputs({ id: 'b' }), { message: 'invalid node' })
    const rewireReq = shape === 'alternatives' ? { id: 'b', groups: [] } : { id: 'b', inputs: [] }
    assert.throws(() => h.rewireInputs(rewireReq), { message: 'invalid node' })
    assert.deepEqual(h.snapshot(), afterRestore)
  }
})

test('edgeless rewires switch evaluators atomically', () => {
  const h = createIncrementalGraph(graph(...['s', 'b'].map(id => ({ scope, id, version: '1', inputs: [] }))))
  h.rewireInputs({ id: 'b', inputs: ['s'] })
  assert.equal(h.shape, 'standard')
  check(h, h.snapshot(), [change('s')], impact)
  const previous = h.snapshot()
  assert.throws(() => h.rewireInputs({ id: 'b', inputs: [edge('s')] }))
  assert.deepEqual(h.snapshot(), previous)
  h.rewireInputs({ id: 'b', inputs: [] })
  h.rewireInputs({ id: 'b', inputs: [edge('s')] })
  assert.equal(h.shape, 'versioned')
  check(h, h.snapshot(), [change('s')], validateSnapshot)
})

test('benchmark rejects mismatches, slow updates and insufficient speedup', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../bench.mjs', import.meta.url), 'utf8')
  const section = source.slice(source.indexOf('// 13. Incremental'))
  assert.ok(section.includes('assert.deepEqual('))
  assert.ok(section.includes('assert(p95 < 20'))
  assert.ok(section.includes('assert(fullMed / p95 >= 10'))
})

test('full evaluation counts committed edges after shape changes', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 's' + i)
  for (const shape of ['standard', 'versioned']) {
    const h = createIncrementalGraph(graph(...[...ids, 'b'].map(id => ({ scope, id, version: '1', inputs: [] }))), { shape })
    const counts = []
    for (let n = 12; n >= 0; n--) {
      const inputs = ids.slice(0, n).map(id => shape === 'standard' ? edge(id) : id)
      h.rewireInputs({ id: 'b', inputs })
      check(h, h.snapshot(), [], shape === 'standard' ? validateSnapshot : impact)
      assert.equal(h.rewiredShape, shape === 'standard' ? 'versioned' : 'standard')
      counts.push(h.stats().visitedEdges)
    }
    assert.deepEqual(counts, Array.from({ length: 13 }, (_, i) => 12 - i))
  }
})

test('incremental benchmark executes all three guards', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../bench.mjs', import.meta.url), 'utf8')
  // Run the actual loop with tiny blocks and deterministic timings.
  const run = new Function('assert', 'createIncrementalGraph', 'impact', 'validateSnapshot',
    'evaluateAlternatives', 'performance', 'console',
    source.slice(source.indexOf('// 13. Incremental')).replace('100000', '50'))
  function measure(inc, baseline, wrong = false) {
    let now = 0
    const clock = { now: () => now }
    let calls = 0
    const full = () => {
      assert.ok(calls >= 50, 'isolate incremental timing from full graph allocations')
      now += baseline
      return { affected: [] }
    }
    const handle = { evaluate() { calls++; now += inc; return wrong ? {} : { affected: [] } }, stats: () => ({}) }
    run(assert, () => { calls = 0; return handle }, full, full, full, clock, { log() {} })
  }
  for (let i = 1; i <= 12; i++) {
    measure(i, i * 10)
    assert.throws(() => measure(i, i * 10, true), assert.AssertionError)
    assert.throws(() => measure(19 + i, 500), /Incremental p95/)
    assert.throws(() => measure(i, i * 10 - 1), /Speedup/)
  }
})
