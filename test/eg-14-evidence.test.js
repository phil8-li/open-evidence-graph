// EG-14: evidence about single nodes, next to `complete` for the whole manifest.
// One incomplete snapshot can hold a removal that was confirmed independently, a
// part that nobody could read, and an alternative that still stands.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendHistory,
  applyChanges,
  applyDeletion,
  createHistoryLedger,
  evaluateAlternatives,
  explainImpact,
  impact,
  migrateToTombstoneSnapshot,
  reconstructAsOf,
  reverifyInputs,
  rewireInputs,
  validateSnapshot,
  verifyHistoryLedger,
} from '../index.js'
import { buildView, createSessionFromText } from '../demo/model.js'

const S = 'lab'
const edge = (id, consumedVersion = '1') => ({ id, consumedVersion })
const allOf = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((i) => edge(i)) })
const anyOf = (...inputs) => ({ mode: 'any-of', inputs: inputs.map((i) => edge(i)) })
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const ver = (id, ...inputs) => ({ scope: S, id, version: '1', inputs: inputs.map((i) => edge(i)) })
const std = (id, ...inputs) => ({ scope: S, id, version: '1', inputs })
const seen = (node) => ({ ...node, evidence: 'observed' })
const dark = (node) => ({ ...node, version: null, evidence: 'unobserved' })
const tomb = (id, extra) => ({ scope: S, id, state: 'deleted', deletedFromVersion: '1', ...extra })
const gone = (id) => tomb(id, { evidence: 'confirmedAbsent' })
const partial = (nodes, extra = {}) => ({ scope: S, complete: false, nodes, ...extra })
const whole = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const del = (id, extra) => ({ scope: S, id, kind: 'delete', from: '1', ...extra })
const confirmedDel = (id, extra) => del(id, { evidence: 'confirmedAbsent', ...extra })
const upd = (id, from = '1', to = '2') => ({ scope: S, id, from, to })
const lose = (id) => ({ scope: S, id, kind: 'loseVisibility', from: '1' })
const regain = (id, to = '1') => ({ scope: S, id, kind: 'regainVisibility', to })
const nodeOf = (graph, id) => graph.nodes.find((n) => n.id === id)
const json = (value) => JSON.parse(JSON.stringify(value))
const ids = (list) => list.map((x) => x.id)
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}

const mixed = () =>
  partial([
    gone('retired'),
    dark(alt('dark')),
    seen(alt('mirror')),
    seen(alt('strict', allOf('retired'))),
    seen(alt('dash', anyOf('retired', 'mirror'))),
    seen(alt('blind', allOf('dark'))),
    alt('footnote', allOf('mirror')),
    seen(alt('sum', allOf('strict', 'dash'))),
  ])

// ---------------------------------------------------------------------------
// Acceptance
// ---------------------------------------------------------------------------

test('EG-14 acceptance: a confirmed removal, an unseen part and a grounded alternative coexist in one snapshot', () => {
  const g = mixed()
  const res = evaluateAlternatives(g)
  assert.equal(res.complete, false)
  assert.deepEqual(res.tombstones, [{ id: 'retired', deletedFromVersion: '1', tombstoneAt: null, confirmed: true }])
  assert.deepEqual(res.provenInvalidNodes, ['retired', 'strict', 'sum'])
  assert.deepEqual(res.fresh, ['mirror', 'dash'])
  assert.deepEqual(res.preserved, [
    { id: 'dash', disturbedInputs: ['retired'], preservedBy: [{ groupIndex: 0, mode: 'any-of', freshInputs: ['mirror'] }] },
  ])
  assert.deepEqual(res.possibleImpactNodes, ['blind'])
  assert.deepEqual(res.uncertifiedNodes, ['dark', 'footnote'])
  assert.deepEqual(res.grounding, [
    { id: 'mirror', via: null, groupIndex: null, depth: 0 },
    { id: 'dash', via: 'mirror', groupIndex: 0, depth: 1 },
  ])
  assert.deepEqual(res.affected.map((a) => [a.id, a.via, a.assessment, a.reasons]), [
    ['retired', null, 'provenInvalid', ['deletedNode']],
    ['strict', 'retired', 'provenInvalid', ['deletedInput', 'unsatisfiedGroup']],
    ['sum', 'strict', 'provenInvalid', ['deletedUpstream', 'unsatisfiedGroup']],
    ['blind', null, 'possibleImpact', ['unknownVersionEdge', 'unsatisfiedGroup']],
  ])

  // Take the evidence away and it is the 0.2 answer: nothing certified, nothing proven.
  const { evidence, ...bare } = g.nodes[0]
  const without = evaluateAlternatives({ ...g, nodes: [bare, ...g.nodes.slice(1).map(({ evidence: e, ...n }) => n)] })
  assert.deepEqual([without.fresh, without.provenInvalidNodes, without.preserved, without.tombstones[0].confirmed], [[], [], [], false])
})

test('EG-14 acceptance: the same evidence reads the same in every API', () => {
  const v = partial([
    gone('retired'),
    dark(ver('dark')),
    seen(ver('strict', 'retired')),
    seen(ver('sum', 'strict')),
    ver('unlisted', 'retired'),
    seen(ver('behind', 'unlisted')),
    seen(ver('both', 'dark', 'retired')),
  ])
  const res = validateSnapshot(v)
  assert.deepEqual(res.tombstones.map((t) => t.confirmed), [true])
  assert.ok(res.deletedInputEdges.every((e) => e.confirmed))
  // `unlisted` declares the edge, but nobody saw its full dependency list. So it
  // and what stands on it are possible impact, not proof. `both` lost a
  // mandatory input, whatever the unseen one turns out to be.
  assert.deepEqual(res.affected.filter((a) => a.provenInvalid).map((a) => a.id), ['retired', 'strict', 'both', 'sum'])
  assert.deepEqual(res.affected.filter((a) => !a.provenInvalid).map((a) => a.id), ['unlisted', 'behind'])

  const s = partial([gone('retired'), tomb('rumour'), seen(std('strict', 'retired')), std('other', 'rumour')])
  assert.deepEqual(impact(s, []).deletions.map((d) => [d.id, d.confirmed]), [['retired', true], ['rumour', false]])
  assert.deepEqual(explainImpact(s, []).deletedRoots, ['retired', 'rumour'])
  const removal = impact(partial([std('data'), std('plot', 'data')]), [confirmedDel('data', { tombstoneAt: 'r1' })])
  assert.deepEqual(removal.deletions, [{ id: 'data', source: 'change', deletedFromVersion: '1', tombstoneAt: 'r1', confirmed: true }])
  assert.deepEqual(removal.affected.map((a) => a.cause), ['deletedNode', 'deletedInput'])
  assert.deepEqual(explainImpact(partial([std('data'), std('plot', 'data')]), [confirmedDel('data')]).paths.map((p) => p.cause), ['deletedNode', 'deletedInput'])
})

// ---------------------------------------------------------------------------
// What is needed for a certificate
// ---------------------------------------------------------------------------

test('EG-14: one unobserved node on the way is enough to withhold a certificate or a proof', () => {
  const fresh = (...nodes) => evaluateAlternatives(partial(nodes)).fresh
  const chain = [seen(alt('a')), seen(alt('b', allOf('a'))), seen(alt('c', allOf('b')))]
  assert.deepEqual(fresh(...chain), ['a', 'b', 'c'])
  assert.deepEqual(fresh(alt('a'), chain[1], chain[2]), [])
  assert.deepEqual(fresh(chain[0], alt('b', allOf('a')), chain[2]), ['a'])
  assert.deepEqual(fresh(dark(alt('a')), chain[1], chain[2]), [])
  // An alternative that nobody saw does not help, and does not hurt.
  assert.deepEqual(fresh(chain[0], dark(alt('x')), seen(alt('c', anyOf('x', 'a')))), ['a', 'c'])
  assert.deepEqual(fresh(alt('a'), dark(alt('x')), seen(alt('c', anyOf('x', 'a')))), [])
  // Observed is not approved: stale, unknown and unresolved still count.
  assert.deepEqual(fresh({ ...chain[0], version: '2' }, chain[1], chain[2]), ['a'])
  assert.deepEqual(fresh(chain[0], seen({ ...alt('b'), groups: [{ mode: 'all-of', inputs: [edge('a', null)] }] })), ['a'])
  assert.deepEqual(fresh({ ...alt('a'), lineage: 'unresolved' }, chain[1]), [])
  // Two observed nodes that only support each other.
  const cycle = evaluateAlternatives(partial([seen(alt('p', allOf('q'))), seen(alt('q', allOf('p')))]))
  assert.deepEqual([cycle.fresh, cycle.unresolvedCycleNodes, cycle.provenInvalidNodes], [[], ['p', 'q'], []])

  const proven = (...nodes) => evaluateAlternatives(partial(nodes, { danglingReferences: 'report' })).provenInvalidNodes
  assert.deepEqual(proven(gone('g'), seen(alt('b', allOf('g'))), seen(alt('c', allOf('b')))), ['g', 'b', 'c'])
  assert.deepEqual(proven(gone('g'), alt('b', allOf('g')), seen(alt('c', allOf('b')))), ['g'])
  assert.deepEqual(proven(tomb('g'), seen(alt('b', allOf('g')))), [])
  // An alternative that was not seen, or not even declared, may still be there.
  assert.deepEqual(proven(gone('g'), dark(alt('x')), seen(alt('b', anyOf('g', 'x')))), ['g'])
  assert.deepEqual(proven(gone('g'), seen(alt('b', anyOf('g', 'nowhere')))), ['g'])
  assert.deepEqual(proven(seen(alt('b', allOf('nowhere')))), [])
  assert.deepEqual(proven(gone('g'), gone('h'), seen(alt('b', anyOf('g', 'h')))), ['g', 'h', 'b'])
})

test('EG-14: a certified node does not pass on what happened to its other alternative', () => {
  const g = partial([gone('g'), seen(alt('src')), seen(alt('dash', anyOf('g', 'src'))), alt('note', allOf('dash')), seen(alt('sum', allOf('dash')))])
  const res = evaluateAlternatives(g)
  assert.deepEqual(res.fresh, ['src', 'dash', 'sum'])
  // `note` is not observed: nothing disturbed it, and nothing certifies it.
  assert.deepEqual(res.uncertifiedNodes, ['note'])
  assert.deepEqual(res.affected, [])
  // A proposed change ends what was observed about the node that it changes.
  const changed = evaluateAlternatives(g, [upd('src')])
  assert.deepEqual([changed.fresh, changed.provenInvalidNodes], [[], ['g']])
  assert.deepEqual(changed.affected.map((a) => a.id), ['g', 'dash', 'note', 'sum', 'src'])
  const strict = partial([gone('g'), seen(alt('strict', allOf('g')))])
  assert.deepEqual(evaluateAlternatives(strict).provenInvalidNodes, ['g', 'strict'])
  assert.deepEqual(evaluateAlternatives(strict, [upd('strict')]).provenInvalidNodes, ['g'])
  const asVer = partial([gone('g'), seen(ver('strict', 'g'))])
  assert.deepEqual(validateSnapshot(asVer, [upd('strict')]).affected.map((a) => [a.id, a.provenInvalid]), [['g', true], ['strict', false]])
})

// ---------------------------------------------------------------------------
// Contradictions
// ---------------------------------------------------------------------------

test('EG-14: contradictory evidence is rejected with a fixed error in every API', () => {
  const cases = [
    ['observed without a version', false, { ...alt('a'), version: null, evidence: 'observed' }],
    ['observed with an unknown dependency list', false, { ...alt('a'), lineage: 'unresolved', evidence: 'observed' }],
    ['confirmed absent and live', false, { ...alt('a'), evidence: 'confirmedAbsent' }],
    ['confirmed absent, live, no version', false, { ...alt('a'), version: null, evidence: 'confirmedAbsent' }],
    ['unobserved with a version', false, { ...alt('a'), evidence: 'unobserved' }],
    ['unobserved on a complete manifest', true, { ...alt('a'), version: null, evidence: 'unobserved' }],
    ['a tombstone called observed', false, tomb('a', { evidence: 'observed' })],
    ['a tombstone called unobserved', false, tomb('a', { evidence: 'unobserved' })],
    ['no such statement', false, { ...alt('a'), evidence: 'SECRET' }],
    ['null is not a statement', false, { ...alt('a'), evidence: null }],
    ['true is not a statement', false, tomb('a', { evidence: true })],
  ]
  for (const [label, complete, node] of cases) {
    const graph = (n) => ({ scope: S, complete, nodes: [n] })
    const { groups, ...rest } = node
    const other = node.state === 'deleted' ? node : { ...rest, inputs: [] }
    assert.equal(messageOf(() => evaluateAlternatives(graph(node))), 'invalid node', label)
    assert.equal(messageOf(() => validateSnapshot(graph(other))), 'invalid node', label)
    assert.equal(messageOf(() => impact(graph(other), [])), 'invalid node', label)
    assert.equal(messageOf(() => explainImpact(graph(other), [])), 'invalid node', label)
    assert.equal(messageOf(() => applyChanges(graph(node), [])), 'invalid node', label)
    assert.equal(messageOf(() => createHistoryLedger(graph(node))), 'invalid node', label)
  }
  // On a complete manifest the other two statements are redundant, not wrong,
  // and change no answer.
  const plain = whole([tomb('g'), alt('src'), alt('dash', anyOf('g', 'src')), alt('strict', allOf('g'))])
  const stated = { ...plain, nodes: [gone('g'), ...plain.nodes.slice(1).map(seen)] }
  assert.deepEqual(evaluateAlternatives(stated), evaluateAlternatives(plain))
})

// ---------------------------------------------------------------------------
// What never becomes a removal
// ---------------------------------------------------------------------------

test('EG-14: an incomplete manifest accepts a removal only with its own evidence', () => {
  const g = partial([seen(alt('data')), seen(alt('plot', allOf('data')))])
  for (const fn of [applyChanges, applyDeletion, evaluateAlternatives]) {
    assert.equal(messageOf(() => fn(g, [del('data')])), 'unconfirmed deletion')
  }
  // One unconfirmed removal refuses the whole batch.
  assert.equal(messageOf(() => applyChanges(g, [confirmedDel('plot'), del('data')])), 'unconfirmed deletion')
  // What a comparison of two partial bundles can say is not evidence of absence.
  for (const evidence of ['unknownAfter', 'partitionIncomplete', 'possibleMove', 'missing', 'unobserved', 'observed', true, null, '']) {
    assert.equal(messageOf(() => applyChanges(g, [del('data', { evidence })])), 'invalid change', String(evidence))
  }
  for (const kind of ['unknownAfter', 'partitionIncomplete', 'possibleMove', 'move']) {
    assert.equal(messageOf(() => applyChanges(g, [{ scope: S, id: 'data', kind, from: '1' }])), 'invalid change', kind)
  }
  // No other change carries evidence.
  for (const c of [upd('data'), lose('data'), { ...upd('data'), kind: 'update' }]) {
    assert.equal(messageOf(() => applyChanges(g, [{ ...c, evidence: 'confirmedAbsent' }])), 'invalid change')
  }
  assert.equal(messageOf(() => migrateToTombstoneSnapshot(g, { deleted: [{ id: 'data' }] })), 'unconfirmed deletion')

  const after = json(applyChanges(g, [confirmedDel('data', { tombstoneAt: 'r7' })]))
  assert.deepEqual(after.nodes[0], {
    scope: S,
    id: 'data',
    state: 'deleted',
    deletedFromVersion: '1',
    tombstoneAt: 'r7',
    evidence: 'confirmedAbsent',
    groups: [],
    formerGroups: [],
  })
  assert.deepEqual(evaluateAlternatives(after).provenInvalidNodes, ['data', 'plot'])
  // The proposal already says so, and echoes the evidence.
  assert.deepEqual(evaluateAlternatives(g, [confirmedDel('data')]).provenInvalidNodes, ['data', 'plot'])
  const v = partial([seen(ver('data')), seen(ver('plot', 'data'))])
  assert.deepEqual(validateSnapshot(v, [confirmedDel('data')]).proposedChanges, [
    { scope: S, id: 'data', kind: 'delete', from: '1', tombstoneAt: null, evidence: 'confirmedAbsent' },
  ])
  assert.ok(validateSnapshot(v, [confirmedDel('data')]).affected.every((a) => a.provenInvalid))
})

test('EG-14: lost access, a dangling reference and an unconfirmed tombstone stay unknown', () => {
  const g = partial([seen(alt('data')), seen(alt('plot', allOf('data')))])
  const lost = json(applyChanges(g, [lose('data')]))
  assert.deepEqual(lost.nodes[0], { scope: S, id: 'data', version: null, evidence: 'unobserved', groups: [] })
  const res = evaluateAlternatives(lost)
  assert.deepEqual([res.fresh, res.provenInvalidNodes, res.possibleImpactNodes, res.uncertifiedNodes, res.tombstones], [[], [], ['plot'], ['data'], []])
  // Seen again: the version is known, but nobody said that the list was seen.
  const again = json(applyChanges(lost, [regain('data')]))
  assert.equal('evidence' in again.nodes[0], false)
  assert.deepEqual(evaluateAlternatives(again).fresh, [])
  assert.deepEqual(evaluateAlternatives({ ...again, nodes: [seen(again.nodes[0]), again.nodes[1]] }).fresh, ['data', 'plot'])
  // Without evidence on the node, the change writes what 0.2 wrote.
  assert.deepEqual(applyChanges(partial([alt('data')]), [lose('data')]).nodes[0], { scope: S, id: 'data', version: null, groups: [] })

  const dangling = evaluateAlternatives(partial([seen(alt('plot', allOf('nowhere')))], { danglingReferences: 'report' }))
  assert.deepEqual([dangling.danglingReferences[0].resolution, dangling.provenInvalidNodes, dangling.fresh], ['unobserved', [], []])
  const rumour = evaluateAlternatives(partial([tomb('data'), seen(alt('plot', allOf('data')))]))
  assert.deepEqual([rumour.tombstones[0].confirmed, rumour.provenInvalidNodes, rumour.possibleImpactNodes], [false, [], ['data', 'plot']])

  // A node that went out of sight and was then confirmed removed. Its version at
  // that moment is not known, and nobody has to invent one.
  assert.equal(messageOf(() => applyChanges(lost, [del('data', { from: null })])), 'invalid change')
  assert.equal(messageOf(() => applyChanges(lost, [confirmedDel('data')])), 'invalid change')
  assert.equal(messageOf(() => applyChanges(g, [confirmedDel('data', { from: null })])), 'invalid change') // it is known here
  assert.equal(messageOf(() => applyChanges(lost, [confirmedDel('data', { from: undefined })])), 'invalid change')
  const removed = json(applyChanges(lost, [confirmedDel('data', { from: null })]))
  assert.equal(removed.nodes[0].deletedFromVersion, null)
  assert.deepEqual(evaluateAlternatives(removed).provenInvalidNodes, ['data', 'plot'])
  // Nothing says which version came back, so its dependencies are not known either.
  const back = applyChanges(removed, [{ scope: S, id: 'data', kind: 'restore', to: '1' }])
  assert.equal(back.nodes[0].lineage, 'unresolved')
})

test('EG-14: a change to a node ends what was observed about it', () => {
  const g = partial([gone('old'), seen(alt('data')), seen(alt('plot', allOf('data')))])
  const evidenceAfter = (graph, id) => nodeOf(graph, id).evidence
  assert.equal(evidenceAfter(applyChanges(g, [upd('data')]), 'data'), undefined)
  assert.equal(evidenceAfter(applyChanges(g, [upd('data', '1', '1')]), 'data'), 'observed') // a no-op
  assert.equal(evidenceAfter(applyChanges(g, [upd('data')]), 'plot'), 'observed')
  assert.equal(evidenceAfter(rewireInputs(g, { id: 'plot', groups: [] }), 'plot'), undefined)
  // Approving an input changes no fact about the node.
  assert.equal(evidenceAfter(reverifyInputs(g, { id: 'plot' }), 'plot'), 'observed')
  for (const kind of ['restore', 'reappear']) {
    assert.equal(evidenceAfter(applyChanges(g, [{ scope: S, id: 'old', kind, to: '1' }]), 'old'), undefined)
  }
  // A removal recorded on a complete manifest carries no evidence of its own, so
  // it is not confirmed any more once the manifest is declared incomplete.
  const complete = applyChanges(whole([alt('data'), seen(alt('plot', allOf('data')))]), [del('data')])
  assert.deepEqual(evaluateAlternatives(complete).provenInvalidNodes, ['data', 'plot'])
  assert.deepEqual(evaluateAlternatives({ ...complete, complete: false }).provenInvalidNodes, [])
  const kept = applyChanges(whole([alt('data'), seen(alt('plot', allOf('data')))]), [confirmedDel('data')])
  assert.deepEqual(evaluateAlternatives({ ...kept, complete: false }).provenInvalidNodes, ['data', 'plot'])
})

// ---------------------------------------------------------------------------
// History, explorer, scale
// ---------------------------------------------------------------------------

test('EG-14: a ledger records evidence with coverage events and keeps it through JSON', () => {
  const cover = (complete, ...evidence) => ({ type: 'coverage', complete, evidence: evidence.map(([id, value]) => ({ id, evidence: value })) })
  let ledger = createHistoryLedger(whole([alt('feed'), alt('data'), alt('plot', allOf('data')), alt('dash', anyOf('feed', 'data'))]), { checkpointInterval: 2 })
  ledger = appendHistory(ledger, [
    { type: 'coverage', complete: false }, // r1
    cover(false, ['data', 'observed'], ['plot', 'observed'], ['dash', 'observed']), // r2
    { type: 'change', changes: [lose('feed')] }, // r3
    { type: 'change', changes: [confirmedDel('feed', { from: null })] }, // r4
    { type: 'change', changes: [confirmedDel('data')] }, // r5
    { type: 'change', changes: [{ scope: S, id: 'data', kind: 'restore', to: '1' }] }, // r6
    { type: 'reverify', id: 'plot' }, // r7
    cover(false, ['data', 'observed'], ['dash', null]), // r8
  ])
  const at = (r) => {
    const { fresh, provenInvalid } = reconstructAsOf(ledger, r).impact
    return [fresh, provenInvalid]
  }
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(at), [
    [['feed', 'data', 'plot', 'dash'], []],
    [[], []],
    [['data', 'plot', 'dash'], []],
    [['data', 'plot', 'dash'], []],
    [['data', 'plot', 'dash'], []], // `feed` is gone, and nobody proven invalid stands on it alone
    [[], ['feed', 'data', 'plot', 'dash']],
    [[], ['feed']], // `dash` needs review again, and `feed` is part of the reason
    [[], ['feed']],
    [['data', 'plot'], ['feed']],
  ])
  const revived = json(ledger)
  for (let r = 0; r <= 8; r++) assert.deepEqual(reconstructAsOf(revived, r), reconstructAsOf(ledger, r))
  assert.equal(verifyHistoryLedger(ledger).ok, true)

  for (const [event, message] of [
    [{ type: 'change', changes: [del('plot')] }, 'unconfirmed deletion'],
    [cover(false, ['nope', 'observed']), 'invalid node'],
    [cover(false, ['data', 'observed'], ['data', null]), 'invalid node'],
    [cover(false, ['data', 'unobserved']), 'invalid node'], // use loseVisibility
    [cover(false, ['data', 'confirmedAbsent']), 'invalid node'], // use a removal
    [cover(false, ['feed', 'observed']), 'invalid node'],
    [{ type: 'coverage', complete: false, evidence: [{ id: 'data' }] }, 'invalid node'],
    [{ type: 'coverage', complete: false, evidence: [null] }, 'invalid node'],
    [{ type: 'coverage', complete: false, evidence: 'data' }, 'invalid event'],
  ]) {
    assert.equal(messageOf(() => appendHistory(ledger, [event])), message, JSON.stringify(event))
  }
  // Nothing can be out of sight on a complete manifest.
  const lost = appendHistory(ledger, [{ type: 'change', changes: [lose('dash')] }])
  assert.equal(messageOf(() => appendHistory(lost, [{ type: 'coverage', complete: true }])), 'invalid node')
  // An unconfirmed tombstone can be confirmed later, one by one.
  let late = createHistoryLedger(partial([tomb('x'), seen(alt('y', allOf('x')))]))
  late = appendHistory(late, [cover(false, ['x', 'confirmedAbsent'])])
  assert.deepEqual([0, 1].map((r) => reconstructAsOf(late, r).impact.provenInvalid), [[], ['x', 'y']])
})

test('EG-14: the explorer shows evidence and says why a removal is confirmed', () => {
  const session = createSessionFromText(JSON.stringify(mixed()))
  const view = (select) => buildView(session, { select }).explanation
  assert.deepEqual(['retired', 'dark', 'mirror', 'strict', 'dash', 'blind', 'footnote'].map((id) => view(id).status), [
    'deleted', 'unknown', 'fresh', 'invalid', 'preserved', 'unknown', 'unknown',
  ])
  const fact = (id) => view(id).facts.find((f) => f.label === 'Evidence')?.value
  assert.deepEqual([fact('retired'), fact('dark'), fact('mirror'), fact('footnote')], ['removal confirmed independently', 'not observed', 'observed', undefined])
  assert.ok(view('strict').tombstones[0].text.includes('Confirmed independently'))
  assert.ok(buildView(session, {}).notices.find((n) => n.id === 'incomplete').text.includes('their own evidence'))
  const plain = createSessionFromText(JSON.stringify(partial([alt('a')])))
  assert.ok(buildView(plain, {}).notices.find((n) => n.id === 'incomplete').text.includes('certifies nothing'))
})

test('EG-14: a 20,000-node observed chain on an incomplete manifest is certified and refuted without recursion', () => {
  const N = 20000
  const nodes = Array.from({ length: N }, (_, i) => seen(alt(`n${i}`, ...(i === 0 ? [] : [allOf(`n${i - 1}`)]))))
  const g = partial([...nodes, dark(alt('dark'))])
  const res = evaluateAlternatives(g)
  assert.equal(res.fresh.length, N)
  assert.equal(res.grounding[N - 1].depth, N - 1)
  assert.equal(evaluateAlternatives(g, [confirmedDel('n0')]).provenInvalidNodes.length, N)
  const v = partial([...nodes.map((n) => ({ ...ver(n.id, ...n.groups.flatMap((x) => ids(x.inputs))), evidence: 'observed' })), dark(ver('dark'))])
  assert.equal(validateSnapshot(v, [confirmedDel('n0')]).affected.filter((a) => a.provenInvalid).length, N)
})

// ---------------------------------------------------------------------------
// Independent oracle: every completion of what was not seen
// ---------------------------------------------------------------------------

// The oracle shares nothing with `src/`. It builds every world that agrees with
// the snapshot, and judges each world as fully known. In a world:
//   - an observed node is exactly as declared, and a confirmed removal is gone;
//   - any other live node may be gone, at any version, and built from what it
//     declares, from nothing, or from something that does not exist;
//   - an unconfirmed tombstone or an undeclared reference may be there after all.
// A certificate must hold in every world, and so must a proof. The test also
// demands the opposite: whatever holds in every world is reported. So a library
// that refuses to say anything fails too.
const BROKEN = [{ mode: 'all-of', inputs: [{ id: '\u0000nothing', consumedVersion: '1' }] }]

function worldsOf(graph) {
  const names = new Set(graph.nodes.map((n) => n.id))
  for (const n of graph.nodes) for (const g of n.groups ?? []) for (const e of g.inputs) names.add(e.id)
  const options = []
  for (const id of names) {
    const n = graph.nodes.find((x) => x.id === id)
    const present = (lists) => ['1', '2'].flatMap((version) => lists.map((groups) => ({ id, version, groups })))
    if (n === undefined || (n.state === 'deleted' && n.evidence === undefined)) options.push([{ id, gone: true }, ...present([[], BROKEN])])
    else if (n.state === 'deleted') options.push([{ id, gone: true }])
    else if (n.evidence === 'observed') options.push([{ id, version: n.version, groups: n.groups }])
    else options.push([{ id, gone: true }, ...present([n.groups, [], BROKEN])])
  }
  let worlds = [[]]
  for (const choices of options) worlds = worlds.flatMap((w) => choices.map((c) => [...w, c]))
  return worlds
}

function judge(world) {
  const byId = new Map(world.map((n) => [n.id, n]))
  const settle = (rule) => {
    let set = new Set()
    for (;;) {
      const next = new Set(world.filter((n) => rule(n, set)).map((n) => n.id))
      if (next.size === set.size) return next
      set = next
    }
  }
  const missing = (e) => !byId.has(e.id) || byId.get(e.id).gone === true
  return {
    fresh: settle((n, set) => {
      if (n.gone) return false
      const ok = (e) => !missing(e) && byId.get(e.id).version === e.consumedVersion && set.has(e.id)
      return n.groups.every((g) => (g.mode === 'all-of' ? g.inputs.every(ok) : g.inputs.some(ok)))
    }),
    invalid: settle((n, set) => {
      if (n.gone) return true
      const bad = (e) => missing(e) || set.has(e.id)
      return n.groups.some((g) => (g.mode === 'all-of' ? g.inputs.some(bad) : g.inputs.every(bad)))
    }),
  }
}

function inEveryWorld(graph) {
  let fresh = null
  let invalid = null
  const worlds = worldsOf(graph)
  for (const world of worlds) {
    const v = judge(world)
    fresh = fresh === null ? v.fresh : new Set([...fresh].filter((id) => v.fresh.has(id)))
    invalid = invalid === null ? v.invalid : new Set([...invalid].filter((id) => v.invalid.has(id)))
  }
  const declared = (set) => graph.nodes.map((n) => n.id).filter((id) => set.has(id))
  return { fresh: declared(fresh), invalid: declared(invalid), worlds: worlds.length }
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function randomPartial(rng, { evidence = true, ghosts = true, size = 5 } = {}) {
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const n = 2 + Math.floor(rng() * (size - 1))
  const names = Array.from({ length: n }, (_, i) => `n${i}`)
  // At most three unseen things, so that every completion can be enumerated.
  let unseen = 0
  const plan = names.map((id) => {
    const roll = rng()
    if (roll < 0.2) return { id, kind: 'confirmed' }
    if (unseen < 2 && roll < 0.42) {
      unseen++
      return { id, kind: pick(['dark', 'unstated', 'rumour']) }
    }
    return { id, kind: 'observed', version: rng() < 0.85 ? '1' : '2' }
  })
  const ghost = ghosts && rng() < 0.25
  const nodes = plan.map(({ id, kind, version }, index) => {
    if (kind === 'confirmed') return { ...(evidence ? gone(id) : tomb(id)), groups: [] }
    if (kind === 'rumour') return { ...tomb(id), groups: [] }
    const consumed = new Map()
    const groups = Array.from({ length: Math.floor(rng() * 3) }, () => {
      const members = new Set()
      for (let k = 0; k < 1 + Math.floor(rng() * 3); k++) {
        members.add(ghost && rng() < 0.2 ? 'ghost' : rng() < 0.75 && index > 0 ? names[Math.floor(rng() * index)] : pick(names))
      }
      return {
        mode: rng() < 0.6 ? 'any-of' : 'all-of',
        inputs: [...members].map((m) => {
          if (!consumed.has(m)) consumed.set(m, rng() < 0.85 ? (plan.find((p) => p.id === m)?.version ?? '1') : '2')
          return edge(m, consumed.get(m))
        }),
      }
    })
    const node = { scope: S, id, version: kind === 'dark' ? null : (version ?? '1'), groups }
    if (evidence && kind === 'observed') node.evidence = 'observed'
    if (evidence && kind === 'dark' && rng() < 0.5) node.evidence = 'unobserved'
    return node
  })
  return partial(nodes, { danglingReferences: 'report' })
}

const asVersioned = (graph) => ({
  ...graph,
  nodes: graph.nodes.map((n) => {
    const { groups, ...rest } = n
    if (n.state === 'deleted') return rest
    const seenIds = new Set()
    return { ...rest, inputs: groups.flatMap((g) => g.inputs).filter((e) => !seenIds.has(e.id) && seenIds.add(e.id)) }
  }),
})
const mandatory = (graph) => ({
  ...graph,
  nodes: asVersioned(graph).nodes.map((n) => {
    if (n.state === 'deleted') return n
    const { inputs, ...rest } = n
    return { ...rest, groups: inputs.length === 0 ? [] : [{ mode: 'all-of', inputs }] }
  }),
})

test('EG-14 oracle: a certificate or a proof is given exactly when it holds in every completion (1,500 graphs)', () => {
  const rng = makeRng(0x0e14)
  const count = { worlds: 0, fresh: 0, preserved: 0, proven: 0, neither: 0 }
  for (let i = 0; i < 1500; i++) {
    const g = randomPartial(rng)
    const label = `#${i}: ${JSON.stringify(g)}`
    const truth = inEveryWorld(g)
    count.worlds += truth.worlds
    const res = evaluateAlternatives(g)
    assert.deepEqual(res.fresh, truth.fresh, label)
    assert.deepEqual(res.provenInvalidNodes, truth.invalid, label)
    // The four classes still hold every node once, and the lists agree.
    const classes = [...res.fresh, ...res.provenInvalidNodes, ...res.possibleImpactNodes, ...res.uncertifiedNodes]
    assert.deepEqual([...classes].sort(), ids(g.nodes).sort(), label)
    for (const a of res.affected) {
      assert.equal(a.provenInvalid, truth.invalid.includes(a.id), label)
      assert.equal(res.fresh.includes(a.id), false, label)
    }
    for (const p of res.preserved) {
      assert.ok(res.fresh.includes(p.id), label)
      for (const w of p.preservedBy) for (const f of w.freshInputs) assert.ok(res.fresh.includes(f), label)
    }
    for (const step of res.grounding) assert.ok(step.via === null || res.fresh.includes(step.via), label)

    // `validateSnapshot`, where every input is mandatory.
    const strictTruth = inEveryWorld(mandatory(g))
    const v = validateSnapshot(asVersioned(g))
    const live = g.nodes.filter((n) => n.state !== 'deleted').map((n) => n.id)
    assert.deepEqual(
      live.filter((id) => v.affected.some((a) => a.id === id && a.provenInvalid)),
      live.filter((id) => strictTruth.invalid.includes(id)),
      label,
    )
    count.fresh += res.fresh.length
    count.preserved += res.preserved.length
    count.proven += live.filter((id) => truth.invalid.includes(id)).length
    count.neither += res.possibleImpactNodes.length + res.uncertifiedNodes.length
  }
  assert.ok(count.worlds > 20000, `worlds: ${count.worlds}`)
  assert.ok(count.fresh > 800, `fresh: ${count.fresh}`)
  assert.ok(count.preserved > 80, `preserved: ${count.preserved}`)
  assert.ok(count.proven > 400, `proven: ${count.proven}`)
  assert.ok(count.neither > 1500, `neither: ${count.neither}`)
})

test('EG-14 oracle: without evidence an incomplete manifest still says nothing; with all of it, it agrees with a complete one (800 graphs)', () => {
  const rng = makeRng(0x1414)
  let agreed = 0
  for (let i = 0; i < 400; i++) {
    const bare = evaluateAlternatives(randomPartial(rng, { evidence: false }))
    assert.deepEqual([bare.fresh, bare.preserved, bare.provenInvalidNodes], [[], [], []])
    assert.ok(bare.tombstones.every((t) => !t.confirmed))
  }
  for (let i = 0; i < 400; i++) {
    const g = randomPartial(rng, { ghosts: false })
    // Fill in everything that was not seen.
    const nodes = g.nodes.map((n) => (n.state === 'deleted' ? gone(n.id) : seen({ ...n, version: n.version ?? '1' })))
    const all = evaluateAlternatives({ ...g, nodes })
    const complete = evaluateAlternatives({ ...g, nodes, complete: true })
    const { complete: c1, ...a } = all
    const { complete: c2, ...b } = complete
    // Affected entries may be found in another order; the entries are the same.
    const byId = (r) => ({ ...r, affected: ids(r.affected).sort(), grounding: r.grounding })
    assert.deepEqual(byId(a), byId(b), JSON.stringify(g))
    agreed += a.fresh.length + a.provenInvalidNodes.length
    const { complete: c3, ...va } = validateSnapshot(asVersioned({ ...g, nodes }))
    const { complete: c4, ...vb } = validateSnapshot(asVersioned({ ...g, nodes, complete: true }))
    assert.deepEqual(va, vb)
  }
  assert.ok(agreed > 800, `agreed: ${agreed}`)
})

test('EG-14 oracle: proposing changes certifies and proves what applying them does (1,000 graphs)', () => {
  const rng = makeRng(0x141414)
  const count = { deletes: 0, returns: 0, other: 0, fresh: 0, proven: 0 }
  for (let i = 0; i < 1000; i++) {
    const g = randomPartial(rng)
    const changes = []
    for (const n of g.nodes) {
      if (rng() > 0.35) continue
      const roll = rng()
      if (n.state === 'deleted') changes.push({ scope: S, id: n.id, kind: roll < 0.5 ? 'restore' : 'reappear', to: '1' })
      else if (roll < 0.5) changes.push(confirmedDel(n.id, { from: n.version }))
      else if (n.version === null) changes.push(regain(n.id))
      else if (roll < 0.75) changes.push(upd(n.id, n.version, '3'))
      else changes.push({ ...lose(n.id), from: n.version })
    }
    const label = `#${i}: ${JSON.stringify([g, changes])}`
    const before = JSON.stringify(g)
    const proposed = evaluateAlternatives(g, changes)
    const applied = evaluateAlternatives(json(applyChanges(g, changes)))
    assert.equal(JSON.stringify(g), before)
    assert.deepEqual(proposed.fresh, applied.fresh, label)
    assert.deepEqual(proposed.provenInvalidNodes, applied.provenInvalidNodes, label)
    const live = (r) => r.affected.filter((a) => a.provenInvalid).map((a) => a.id).filter((id) => !changes.some((c) => c.id === id)).sort()
    assert.deepEqual(live(validateSnapshot(asVersioned(g), changes)).filter((id) => nodeOf(g, id).state !== 'deleted'), live(validateSnapshot(applyChanges(asVersioned(g), changes))).filter((id) => nodeOf(g, id).state !== 'deleted'), label)
    for (const c of changes) c.kind === 'delete' ? count.deletes++ : c.kind === 'restore' || c.kind === 'reappear' ? count.returns++ : count.other++
    count.fresh += proposed.fresh.length
    count.proven += proposed.provenInvalidNodes.length
  }
  assert.ok(count.deletes > 200 && count.returns > 100 && count.other > 200, JSON.stringify(count))
  assert.ok(count.fresh > 300 && count.proven > 600, JSON.stringify(count))
})
