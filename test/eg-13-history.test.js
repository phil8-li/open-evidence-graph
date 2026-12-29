// EG-13: Append-only history ledger, as-of reconstruction, comparison and
// correction replay. Every reconstruction is compared, as serialized JSON, with
// a from-scratch replay written here from the public snapshot helpers only.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendHistory,
  applyChanges,
  compareHistoryPoints,
  createHistoryLedger,
  evaluateAlternatives,
  reconstructAsOf,
  replayCorrections,
  reverifyInputs,
  validateSnapshot,
  verifyHistoryLedger,
} from '../index.js'

const S = 'demo'
const group = (mode, ...inputs) => ({
  mode,
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
const alt = (id, ...groups) => ({ scope: S, id, version: '1', groups })
const ver = (id, ...inputs) => ({
  scope: S,
  id,
  version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
const std = (id, ...inputs) => ({ scope: S, id, version: '1', inputs })
const graphOf = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const change = (...changes) => ({ type: 'change', changes })
const upd = (id, from, to) => ({ scope: S, id, from, to })
const del = (id, from = '1') => ({ scope: S, id, kind: 'delete', from })
const restore = (id, to = '1') => ({ scope: S, id, kind: 'restore', to })
const messageOf = (fn) => {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  return null
}

function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

const pipeline = () =>
  graphOf([
    alt('primary'),
    alt('mirror'),
    alt('dashboard', group('any-of', 'primary', 'mirror')),
    alt('strict', group('all-of', 'primary')),
    alt('summary', group('all-of', 'strict', 'dashboard')),
  ])

// --- From-scratch recomputation, independent of src/history.js ---------------
// It folds the ledger's own event list with the public helpers and plain object
// edits. It keeps no checkpoints and shares nothing with the ledger module.

function effectiveEvents(ledger, revision, knownAt) {
  const overlay = new Map()
  const corrections = []
  for (const e of ledger.events) {
    if (e.revision > knownAt) break
    if (e.type === 'correction') {
      overlay.set(e.corrects, { event: e.replacement, sourceKnownAt: e.revision })
      corrections.push(e)
    }
  }
  const out = []
  for (const e of ledger.events) {
    if (e.revision > revision) break
    if (e.type === 'correction') continue
    const entry = overlay.has(e.revision) ? overlay.get(e.revision) : { event: e, sourceKnownAt: e.revision }
    const afterCorrection = corrections.some(
      (c) => c.revision > entry.sourceKnownAt && c.revision <= knownAt && c.corrects < e.revision,
    )
    out.push({ rev: e.revision, event: entry.event, sourceKnownAt: entry.sourceKnownAt, afterCorrection })
  }
  return out
}

function fromScratch(ledger, revision, knownAt = revision) {
  let g = JSON.parse(JSON.stringify(ledger.baseline))
  for (const { rev, event: e, sourceKnownAt, afterCorrection } of effectiveEvents(ledger, revision, knownAt)) {
    if (e === null) continue
    if (e.type === 'change') {
      g = applyChanges(g, e.changes)
    } else if (e.type === 'reverify') {
      let approved = e.approved
      if (approved === undefined && afterCorrection) {
        const recSnap = fromScratch(ledger, rev - 1, sourceKnownAt)
        const updated = reverifyInputs(recSnap, e.inputs === undefined ? { id: e.id } : { id: e.id, inputs: e.inputs })
        const node = updated.nodes.find((n) => n.id === e.id)
        const edges = node.groups !== undefined ? node.groups.flatMap((gr) => gr.inputs) : node.inputs
        const filter = e.inputs === undefined ? null : new Set(e.inputs)
        const seen = new Set()
        approved = []
        for (const edge of edges) {
          if (seen.has(edge.id) || (filter !== null && !filter.has(edge.id))) continue
          const target = recSnap.nodes.find((n) => n.id === edge.id)
          if (target === undefined || target.state === 'deleted' || target.version === null) continue
          seen.add(edge.id)
          approved.push({
            id: edge.id,
            consumedVersion: edge.consumedVersion,
            consumedGeneration: edge.consumedGeneration ?? 0,
          })
        }
      }
      if (approved !== undefined) {
        const byInput = new Map(approved.map((a) => [a.id, a]))
        const updateEdge = (edge) => {
          const rec = byInput.get(edge.id)
          if (rec === undefined) return edge
          const out = { id: edge.id, consumedVersion: rec.consumedVersion }
          if (rec.consumedGeneration > 0) out.consumedGeneration = rec.consumedGeneration
          return out
        }
        g = applyChanges(
          {
            ...g,
            nodes: g.nodes.map((n) => {
              if (n.id !== e.id) return n
              if (n.groups !== undefined) {
                return { ...n, groups: n.groups.map((gr) => ({ ...gr, inputs: gr.inputs.map(updateEdge) })) }
              }
              return { ...n, inputs: n.inputs.map(updateEdge) }
            }),
          },
          [],
        )
      } else {
        g = reverifyInputs(g, e.inputs === undefined ? { id: e.id } : { id: e.id, inputs: e.inputs })
      }
    } else if (e.type === 'declare') {
      g = applyChanges({ ...g, nodes: [...g.nodes, ...e.nodes] }, [])
    } else if (e.type === 'rewire') {
      const key = e.groups !== undefined ? 'groups' : 'inputs'
      g = applyChanges(
        {
          ...g,
          // Declaring the dependencies again also resolves an unresolved lineage (EG-14b).
          nodes: g.nodes.map((n) => {
            if (n.id !== e.id) return n
            const { lineage, ...rest } = n
            return { ...rest, [key]: e[key] }
          }),
        },
        [],
      )
    } else if (e.type === 'coverage') {
      g = applyChanges({ ...g, complete: e.complete }, [])
    }
  }
  return g
}

function assertBitForBit(ledger, label) {
  const head = ledger.events.length
  for (let r = 0; r <= head; r++) {
    for (const knownAt of [r, head]) {
      const point = reconstructAsOf(ledger, r, { knownAt })
      const scratch = fromScratch(ledger, r, knownAt)
      assert.equal(JSON.stringify(point.snapshot), JSON.stringify(scratch), `${label}: r=${r} k=${knownAt}`)
    }
  }
}

// ---------------------------------------------------------------------------

test('EG-13: a ledger reconstructs the snapshot and impact as of any revision', () => {
  let ledger = createHistoryLedger(pipeline())
  assert.equal(ledger.format, 'open-evidence-graph/history@2')
  assert.equal(ledger.shape, 'alternatives')
  assert.deepEqual(ledger.events, [])
  ledger = appendHistory(ledger, [
    { ...change(del('primary')), label: 'primary feed retired' },
    change(restore('primary')),
    { type: 'reverify', id: 'strict' },
    change(upd('mirror', '1', '2')),
  ])
  assert.deepEqual(
    ledger.events.map((e) => [e.revision, e.type, e.label ?? null]),
    [
      [1, 'change', 'primary feed retired'],
      [2, 'change', null],
      [3, 'reverify', null],
      [4, 'change', null],
    ],
  )

  const impactAt = (r) => reconstructAsOf(ledger, r).impact
  assert.deepEqual(impactAt(0), {
    shape: 'alternatives',
    complete: true,
    affected: [],
    possibleImpact: [],
    provenInvalid: [],
    fresh: ['primary', 'mirror', 'dashboard', 'strict', 'summary'],
    tombstones: [],
    approvalInvalidated: [],
  })
  // r1: primary deleted. dashboard survives through mirror; strict and summary cannot.
  assert.deepEqual(impactAt(1), {
    shape: 'alternatives',
    complete: true,
    affected: ['primary', 'strict', 'summary'],
    possibleImpact: [],
    provenInvalid: ['primary', 'strict', 'summary'],
    fresh: ['mirror', 'dashboard'],
    tombstones: ['primary'],
    approvalInvalidated: [],
  })
  // r2: restored at the same version. No longer proven invalid, but not approved either.
  assert.deepEqual(impactAt(2), {
    shape: 'alternatives',
    complete: true,
    affected: ['strict', 'summary'],
    possibleImpact: ['strict', 'summary'],
    provenInvalid: [],
    fresh: ['primary', 'mirror', 'dashboard'],
    tombstones: [],
    approvalInvalidated: ['strict'],
  })
  // r3: strict re-verified against the restored lineage.
  assert.deepEqual(impactAt(3).affected, [])
  // r4: mirror moves. dashboard never re-verified the restored primary, so
  // neither alternative carries it now.
  assert.deepEqual(impactAt(4).affected, ['dashboard', 'summary'])
  assert.deepEqual(impactAt(4).approvalInvalidated, ['dashboard'])

  const point = reconstructAsOf(ledger, 2)
  assert.deepEqual([point.revision, point.knownAt, point.head], [2, 2, 4])
  assert.deepEqual(point.appliedCorrections, [])
  // The reconstructed snapshot is an ordinary snapshot: the evaluators accept it.
  assert.deepEqual(evaluateAlternatives(point.snapshot).fresh, point.impact.fresh)
  // The result is a private copy.
  point.snapshot.nodes[0].version = 'tampered'
  assert.equal(reconstructAsOf(ledger, 2).snapshot.nodes[0].version, '1')

  assertBitForBit(ledger, 'pipeline')
  assert.deepEqual(verifyHistoryLedger(ledger), { ok: true, checked: 9, mismatches: [] })
})

test('EG-13: history is append-only; an old ledger and old answers never change', () => {
  const v0 = createHistoryLedger(pipeline())
  const v1 = appendHistory(v0, [change(del('primary'))])
  const v2 = appendHistory(v1, [change(restore('primary'))])
  assert.notEqual(v1, v0)
  assert.equal(v0.events.length, 0)
  assert.equal(v1.events.length, 1)
  assert.equal(v2.events.length, 2)
  // Ledgers are deeply frozen plain JSON.
  assert.ok(Object.isFrozen(v2) && Object.isFrozen(v2.events) && Object.isFrozen(v2.events[0].changes[0]))
  assert.ok(Object.isFrozen(v2.baseline.nodes[2].groups[0].inputs[0]))
  assert.throws(() => v2.events.push({}), TypeError)
  // Appending nothing returns the same ledger.
  assert.equal(appendHistory(v2, []), v2)

  // Every answer an older ledger gave is still the answer in every later ledger.
  const before = [0, 1].map((r) => JSON.stringify(reconstructAsOf(v1, r)))
  const corrected = replayCorrections(v2, [
    { corrects: 2, replacement: null },
    { corrects: 1, replacement: change(upd('primary', '1', '9')) },
  ]).ledger
  for (const r of [0, 1]) {
    const now = reconstructAsOf(corrected, r)
    assert.equal(JSON.stringify({ ...now, head: 1 }), before[r])
  }

  // A stored event is a private copy of what the caller passed.
  const mutable = [del('mirror')]
  const v3 = appendHistory(v2, [{ type: 'change', changes: mutable }])
  mutable[0].id = 'strict'
  assert.equal(v3.events[2].changes[0].id, 'mirror')

  // Two ledgers appended from the same parent stay independent.
  const left = appendHistory(v1, [change(restore('primary', '7'))])
  const right = appendHistory(v1, [change(del('mirror'))])
  assert.equal(reconstructAsOf(left, 2).snapshot.nodes[0].version, '7')
  assert.deepEqual(reconstructAsOf(right, 2).impact.tombstones, ['primary', 'mirror'])
  assertBitForBit(left, 'left fork')
  assertBitForBit(right, 'right fork')
})

test('EG-13 regression: ledgers forked from one parent never read each other\'s checkpoints', () => {
  // Found by fault injection: with a checkpoint at every revision, a cache
  // shared between two forks served one fork's state to the other.
  const parent = appendHistory(createHistoryLedger(pipeline(), { checkpointInterval: 1 }), [change(del('primary'))])
  reconstructAsOf(parent, 1)
  const left = appendHistory(parent, [change(restore('primary', '7')), change(upd('mirror', '1', '2'))])
  const right = appendHistory(parent, [change(del('mirror')), change(del('strict'))])
  // Warm the left fork's checkpoints first, then read the right fork.
  for (const r of [2, 3]) reconstructAsOf(left, r)
  assert.deepEqual(reconstructAsOf(right, 2).impact.tombstones, ['primary', 'mirror'])
  assert.deepEqual(reconstructAsOf(right, 3).impact.tombstones, ['primary', 'mirror', 'strict'])
  assert.deepEqual(reconstructAsOf(left, 3).impact.tombstones, [])
  assert.equal(reconstructAsOf(left, 3).snapshot.nodes[0].version, '7')
  for (const l of [left, right]) {
    assertBitForBit(l, 'fork')
    assert.equal(verifyHistoryLedger(l).ok, true)
  }
})

test('EG-13: a correction is appended, never applied retroactively to what was recorded', () => {
  let ledger = createHistoryLedger(pipeline())
  ledger = appendHistory(ledger, [
    change(del('primary')), // r1: recorded by mistake, it was the mirror that was retired
    change(upd('strict', '1', '2')), // r2
  ])
  const recordedAt1 = JSON.stringify(reconstructAsOf(ledger, 1).snapshot)
  const recordedAt2 = JSON.stringify(reconstructAsOf(ledger, 2).snapshot)

  const replay = replayCorrections(ledger, [
    { corrects: 1, replacement: change(del('mirror')), reason: 'wrong feed recorded' },
  ])
  const corrected = replay.ledger
  assert.notEqual(corrected, ledger)
  assert.equal(ledger.events.length, 2)
  assert.deepEqual(replay.appended, [3])
  assert.equal(replay.firstCorrectedRevision, 1)
  // The original event is still there, unedited.
  assert.deepEqual(corrected.events[0], ledger.events[0])
  assert.deepEqual(corrected.events[2], {
    revision: 3,
    type: 'correction',
    corrects: 1,
    replacement: { type: 'change', changes: [del('mirror')] },
    reason: 'wrong feed recorded',
  })

  // As recorded: unchanged, forever.
  assert.equal(JSON.stringify(reconstructAsOf(corrected, 1).snapshot), recordedAt1)
  assert.equal(JSON.stringify(reconstructAsOf(corrected, 2).snapshot), recordedAt2)
  assert.deepEqual(reconstructAsOf(corrected, 1).impact.tombstones, ['primary'])
  assert.deepEqual(reconstructAsOf(corrected, 1).appliedCorrections, [])

  // As corrected: the same revisions read through today's knowledge.
  const fixed = reconstructAsOf(corrected, 1, { knownAt: 3 })
  assert.deepEqual(fixed.impact.tombstones, ['mirror'])
  assert.deepEqual(fixed.impact.fresh, ['primary', 'dashboard', 'strict', 'summary'])
  assert.deepEqual(fixed.appliedCorrections, [{ revision: 3, corrects: 1, voided: false }])
  // From the correction onward the corrected timeline is the recorded one.
  assert.deepEqual(reconstructAsOf(corrected, 3).impact.tombstones, ['mirror'])

  assert.deepEqual(
    replay.revisions.map((r) => [r.revision, r.changed, r.asRecorded.tombstones, r.asCorrected.tombstones]),
    [
      [1, true, ['primary'], ['mirror']],
      [2, true, ['primary'], ['mirror']],
    ],
  )

  // Voiding, and a later correction of the same revision winning.
  const voided = replayCorrections(corrected, [{ corrects: 1, replacement: null }]).ledger
  assert.deepEqual(reconstructAsOf(voided, 2, { knownAt: 4 }).impact.tombstones, [])
  assert.deepEqual(reconstructAsOf(voided, 2, { knownAt: 3 }).impact.tombstones, ['mirror'])
  assert.deepEqual(reconstructAsOf(voided, 2, { knownAt: 4 }).appliedCorrections, [
    { revision: 4, corrects: 1, voided: true },
  ])
  // Events after a correction build on the corrected state.
  const onward = appendHistory(voided, [change(del('primary'))])
  assert.deepEqual(reconstructAsOf(onward, 5).impact.tombstones, ['primary'])

  for (const l of [corrected, voided, onward]) {
    assertBitForBit(l, 'corrected')
    assert.equal(verifyHistoryLedger(l).ok, true)
  }
  // An empty replay changes nothing.
  assert.deepEqual(replayCorrections(ledger, []), {
    ledger,
    appended: [],
    firstCorrectedRevision: null,
    revisions: [],
  })
})

test('EG-13: a correction that would break later history is refused as a whole', () => {
  let ledger = createHistoryLedger(pipeline())
  ledger = appendHistory(ledger, [change(del('primary')), change(restore('primary'))])
  // Voiding the deletion alone leaves the restoration with nothing to restore.
  assert.equal(messageOf(() => replayCorrections(ledger, [{ corrects: 1, replacement: null }])), 'invalid correction')
  // Correcting both in one call is atomic and valid.
  const both = replayCorrections(ledger, [
    { corrects: 2, replacement: null },
    { corrects: 1, replacement: null },
  ]).ledger
  assert.deepEqual(reconstructAsOf(both, 2, { knownAt: 4 }).impact.affected, [])
  // Each correction gets its own revision, so each must leave a consistent
  // history behind it: correct the dependent event first.
  assert.equal(
    messageOf(() =>
      replayCorrections(ledger, [
        { corrects: 1, replacement: null },
        { corrects: 2, replacement: null },
      ]),
    ),
    'invalid correction',
  )
  for (const bad of [
    [{ corrects: 0, replacement: null }],
    [{ corrects: 3, replacement: null }], // not yet recorded
    [{ corrects: 1 }], // replacement must be an event or null
    [{ corrects: 1, replacement: { type: 'correction', corrects: 1, replacement: null } }],
    [{ corrects: 1, replacement: { type: 'unknown' } }],
    [{ corrects: 1, replacement: change(del('nope')) }],
    [{ corrects: 1.5, replacement: null }],
    [{ corrects: 1, replacement: null, extra: 1 }],
    [{ corrects: 1, replacement: null, reason: '' }],
    [null],
    'x',
  ]) {
    assert.equal(messageOf(() => replayCorrections(ledger, bad)), 'invalid correction')
  }
  // A correction cannot itself be corrected; correct the original event again.
  assert.equal(messageOf(() => replayCorrections(both, [{ corrects: 3, replacement: null }])), 'invalid correction')
  assert.equal(ledger.events.length, 2)
})

test('EG-13: comparing two points reports node and impact differences', () => {
  let ledger = createHistoryLedger(pipeline())
  ledger = appendHistory(ledger, [
    change(del('primary'), upd('mirror', '1', '2')),
    { type: 'declare', nodes: [alt('appendix', group('all-of', 'summary'))] },
    change(restore('primary')),
    { type: 'rewire', id: 'strict', groups: [group('all-of', 'mirror')] },
  ])
  assert.deepEqual(compareHistoryPoints(ledger, 0, 1), {
    from: { revision: 0, knownAt: 0 },
    to: { revision: 1, knownAt: 1 },
    nodes: {
      added: [],
      deleted: ['primary'],
      restored: [],
      versionChanged: [{ id: 'mirror', from: '1', to: '2' }],
      dependenciesChanged: [],
    },
    impact: {
      newlyAffected: ['primary', 'dashboard', 'strict', 'summary'],
      resolved: [],
      stillAffected: [],
      newlyProvenInvalid: ['primary', 'strict', 'summary'],
      noLongerProvenInvalid: [],
      approvalNewlyInvalidated: [],
      approvalReverified: [],
      approvalEvidenceRemoved: [],
    },
  })
  const later = compareHistoryPoints(ledger, 1, 4)
  assert.deepEqual(later.nodes, {
    added: ['appendix'],
    deleted: [],
    restored: ['primary'],
    versionChanged: [],
    dependenciesChanged: ['strict'],
  })
  assert.deepEqual(later.impact.noLongerProvenInvalid, ['primary', 'strict', 'summary'])
  assert.deepEqual(later.impact.approvalNewlyInvalidated, ['dashboard'])
  // Comparing backwards and across views is allowed.
  assert.deepEqual(compareHistoryPoints(ledger, 4, 0).nodes.deleted, [])
  assert.deepEqual(compareHistoryPoints(ledger, { revision: 2 }, { revision: 2, knownAt: 4 }).impact.newlyAffected, [])
  assert.deepEqual(compareHistoryPoints(ledger, 3, 3).nodes, {
    added: [],
    deleted: [],
    restored: [],
    versionChanged: [],
    dependenciesChanged: [],
  })
})

test('EG-13: every event type applies, in all three snapshot shapes', () => {
  // versioned
  let v = createHistoryLedger(graphOf([ver('data'), ver('plot', 'data')]))
  assert.equal(v.shape, 'versioned')
  v = appendHistory(v, [
    { type: 'coverage', complete: false },
    change({ scope: S, id: 'data', kind: 'loseVisibility', from: '1' }),
    change({ scope: S, id: 'data', kind: 'regainVisibility', to: '1' }),
    { type: 'coverage', complete: true },
    { type: 'declare', nodes: [ver('report', 'plot')] },
    change(del('data')),
    change(restore('data')),
    { type: 'reverify', id: 'plot', inputs: ['data'] },
    { type: 'rewire', id: 'report', inputs: [{ id: 'data', consumedVersion: '1', consumedGeneration: 1 }] },
  ])
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((r) => reconstructAsOf(v, r).impact.affected),
    [[], [], ['plot'], [], [], [], ['data', 'plot', 'report'], ['plot', 'report'], [], []],
  )
  assert.equal(reconstructAsOf(v, 2).impact.complete, false)
  assert.equal(reconstructAsOf(v, 7).impact.fresh, null)
  assert.deepEqual(reconstructAsOf(v, 7).impact.approvalInvalidated, ['plot'])
  assertBitForBit(v, 'versioned')

  // standard: no consumed versions, so only deletions reach anything.
  let s = createHistoryLedger(graphOf([std('data'), std('plot', 'data')]))
  assert.equal(s.shape, 'standard')
  s = appendHistory(s, [change(upd('data', '1', '2')), change(del('data', '2')), change(restore('data', '2'))])
  assert.deepEqual(
    [0, 1, 2, 3].map((r) => reconstructAsOf(s, r).impact.affected),
    [[], [], ['data', 'plot'], []],
  )
  assert.equal(messageOf(() => appendHistory(s, [{ type: 'reverify', id: 'plot' }])), 'invalid options')
  assertBitForBit(s, 'standard')

  // A baseline with no edges needs a shape only when it is not `versioned`.
  const empty = graphOf([{ scope: S, id: 'a', version: '1', inputs: [] }])
  assert.equal(createHistoryLedger(empty).shape, 'versioned')
  assert.equal(createHistoryLedger(empty, { shape: 'standard' }).shape, 'standard')
  assert.equal(messageOf(() => createHistoryLedger(pipeline(), { shape: 'standard' })), 'invalid node')
})

test('EG-13: invalid events are refused and a failed batch appends nothing', () => {
  const ledger = appendHistory(createHistoryLedger(pipeline()), [change(del('primary'))])
  const cases = [
    [[null], 'invalid event'],
    [[{ type: 'bogus' }], 'invalid event'],
    [[{ type: 'constructor' }], 'invalid event'],
    [[{ type: 'change' }], 'invalid event'],
    [[{ type: 'change', changes: [], extra: 1 }], 'invalid event'],
    [[{ type: 'change', changes: [], label: '' }], 'invalid event'],
    [[{ type: 'change', changes: [() => 1] }], 'invalid event'],
    [[{ type: 'coverage', complete: 'yes' }], 'invalid event'],
    [[{ type: 'reverify' }], 'invalid event'],
    [[change(del('primary'))], 'invalid change'], // already deleted
    [[change(upd('mirror', '9', '10'))], 'invalid change'],
    [[{ type: 'declare', nodes: [alt('primary')] }], 'invalid node'], // id in use
    [[{ type: 'declare', nodes: [] }], 'invalid node'],
    [[{ type: 'declare', nodes: [alt('x', group('all-of', 'nowhere'))] }], 'unresolved edge'],
    [[{ type: 'declare', nodes: [std('x', 'mirror')] }], 'invalid node'], // wrong shape
    [[{ type: 'rewire', id: 'primary', groups: [] }], 'invalid node'], // a tombstone has no dependencies
    [[{ type: 'rewire', id: 'strict', inputs: [] }], 'invalid node'],
    [[{ type: 'rewire', id: 'strict', groups: [group('all-of', 'nowhere')] }], 'unresolved edge'],
    [[{ type: 'reverify', id: 'strict', inputs: ['primary'] }], 'invalid options'],
    [[{ type: 'coverage', complete: false }, change(del('mirror'))], 'unconfirmed deletion'],
    [[{ type: 'correction', corrects: 5, replacement: null }], 'invalid correction'],
    ['nope', 'invalid event'],
  ]
  for (const [events, message] of cases) {
    assert.equal(messageOf(() => appendHistory(ledger, events)), message, JSON.stringify(events))
  }
  // A valid event followed by an invalid one: nothing is appended.
  assert.equal(messageOf(() => appendHistory(ledger, [change(del('mirror')), change(del('mirror'))])), 'invalid change')
  assert.equal(ledger.events.length, 1)
  assert.deepEqual(reconstructAsOf(ledger, 1).impact.tombstones, ['primary'])
  // A complete manifest cannot be declared while a version is unknown.
  let partial = appendHistory(createHistoryLedger(graphOf([ver('a'), ver('b', 'a')])), [
    { type: 'coverage', complete: false },
    change({ scope: S, id: 'a', kind: 'loseVisibility', from: '1' }),
  ])
  assert.equal(messageOf(() => appendHistory(partial, [{ type: 'coverage', complete: true }])), 'invalid node')
  partial = appendHistory(partial, [change({ scope: S, id: 'a', kind: 'regainVisibility', to: '1' }), { type: 'coverage', complete: true }])
  assert.equal(reconstructAsOf(partial, 4).impact.complete, true)

  for (const [fn, message] of [
    [() => reconstructAsOf(ledger, 2), 'invalid revision'],
    [() => reconstructAsOf(ledger, -1), 'invalid revision'],
    [() => reconstructAsOf(ledger, 0.5), 'invalid revision'],
    [() => reconstructAsOf(ledger, '1'), 'invalid revision'],
    [() => reconstructAsOf(ledger, { revision: 1 }), 'invalid revision'],
    [() => reconstructAsOf(ledger, 1, { knownAt: 0 }), 'invalid revision'], // cannot know less than was recorded
    [() => reconstructAsOf(ledger, 1, { knownAt: 2 }), 'invalid revision'],
    [() => reconstructAsOf(ledger, 1, { asOf: 1 }), 'invalid options'],
    [() => reconstructAsOf(ledger, 1, 'x'), 'invalid options'],
    [() => compareHistoryPoints(ledger, 0, 9), 'invalid revision'],
    [() => compareHistoryPoints(ledger, { revision: 0, extra: 1 }, 1), 'invalid revision'],
    [() => createHistoryLedger(pipeline(), { checkpointInterval: 0 }), 'invalid options'],
    [() => createHistoryLedger(pipeline(), { interval: 2 }), 'invalid options'],
    [() => createHistoryLedger(pipeline(), { shape: 'graph' }), 'invalid options'],
    [() => createHistoryLedger(null), 'invalid graph'],
    [() => createHistoryLedger(graphOf([alt('a', group('all-of', 'nowhere'))])), 'unresolved edge'],
    [() => createHistoryLedger({ ...graphOf([ver('a')]), nodes: [{ ...ver('a'), version: null }] }), 'invalid node'],
    [() => reconstructAsOf(null, 0), 'invalid ledger'],
    [() => reconstructAsOf({ ...ledger, format: 'other' }, 0), 'invalid ledger'],
    [() => appendHistory({}, []), 'invalid ledger'],
    [() => verifyHistoryLedger({ format: ledger.format }), 'invalid ledger'],
  ]) {
    assert.equal(messageOf(fn), message)
  }
})

test('EG-13: a ledger survives a JSON round trip, and malformed or unreplayable ledgers are rejected', () => {
  let ledger = createHistoryLedger(pipeline(), { checkpointInterval: 2 })
  ledger = appendHistory(ledger, [
    change(del('primary')),
    change(restore('primary')),
    { type: 'reverify', id: 'strict' },
    change(upd('mirror', '1', '2')),
    { type: 'correction', corrects: 4, replacement: null },
  ])
  const revived = JSON.parse(JSON.stringify(ledger))
  assert.equal(Object.isFrozen(revived), false)
  for (let r = 0; r <= 5; r++) {
    assert.equal(JSON.stringify(reconstructAsOf(revived, r)), JSON.stringify(reconstructAsOf(ledger, r)))
  }
  assert.equal(verifyHistoryLedger(revived).ok, true)
  const grown = appendHistory(revived, [change(del('mirror'))])
  assert.deepEqual(reconstructAsOf(grown, 6).impact.tombstones, ['mirror'])

  // Edited after the fact: an event that no longer applies, a renumbered event,
  // a correction pointing forward, a baseline that cannot be analysed.
  const edits = [
    (l) => (l.events[1].changes[0].id = 'mirror'),
    (l) => (l.events[0].revision = 7),
    (l) => (l.events[4].corrects = 5),
    (l) => (l.events[4].corrects = 9),
    (l) => (l.baseline.nodes[3].groups[0].inputs[0].id = 'nowhere'),
    (l) => (l.shape = 'standard'),
    (l) => (l.events[2] = null),
  ]
  for (const edit of edits) {
    const tampered = JSON.parse(JSON.stringify(ledger))
    edit(tampered)
    assert.equal(messageOf(() => reconstructAsOf(tampered, 5)), 'invalid ledger')
  }
})

test('EG-13 trust boundary: ledger errors never leak caller values', () => {
  const secret = 'SECRET-node-55aa'
  const ledger = createHistoryLedger(graphOf([alt(secret), alt('user', group('all-of', secret))]))
  const allowed = new Set([
    'invalid event',
    'invalid change',
    'invalid node',
    'invalid options',
    'invalid correction',
    'invalid revision',
    'invalid ledger',
    'unresolved edge',
  ])
  for (const call of [
    () => appendHistory(ledger, [change(del(secret, 'SECRET-version'))]),
    () => appendHistory(ledger, [{ type: 'SECRET-type' }]),
    () => appendHistory(ledger, [{ type: 'change', changes: [], 'SECRET-key': 1 }]),
    () => appendHistory(ledger, [{ type: 'reverify', id: 'SECRET-missing' }]),
    () => appendHistory(ledger, [{ type: 'declare', nodes: [alt('n', group('all-of', 'SECRET-missing'))] }]),
    () => replayCorrections(ledger, [{ corrects: 1, replacement: null, 'SECRET-key': 1 }]),
    () => reconstructAsOf(ledger, 'SECRET-revision'),
    () => reconstructAsOf({ ...ledger, format: 'SECRET-format' }, 0),
  ]) {
    const message = messageOf(call)
    assert.ok(allowed.has(message), `unexpected message: ${message}`)
    assert.equal(message.includes('SECRET'), false)
  }
  // Prototype-key ids are ordinary ids in a ledger too.
  let proto = createHistoryLedger(graphOf([alt('__proto__'), alt('constructor', group('all-of', '__proto__'))]))
  proto = appendHistory(proto, [change(del('__proto__')), change(restore('__proto__')), { type: 'reverify', id: 'constructor' }])
  assert.deepEqual(
    [1, 2, 3].map((r) => reconstructAsOf(proto, r).impact.affected),
    [['__proto__', 'constructor'], ['constructor'], []],
  )
  assert.equal(Object.getPrototypeOf(proto.events[0]), Object.prototype)
})

// --- Seeded random ledgers ---------------------------------------------------

function randomLedger(rng, interval) {
  const names = Array.from({ length: 5 + Math.floor(rng() * 4) }, (_, i) => `n${i}`)
  const pick = (list) => list[Math.floor(rng() * list.length)]
  const nodes = names.map((id, index) => {
    const groups = []
    if (index > 0) {
      for (let g = 0; g < Math.floor(rng() * 3); g++) {
        const inputs = new Set()
        for (let k = 0; k < 1 + Math.floor(rng() * 2); k++) inputs.add(names[Math.floor(rng() * index)])
        groups.push(group(rng() < 0.5 ? 'any-of' : 'all-of', ...inputs))
      }
    }
    return alt(id, ...groups)
  })
  let ledger = createHistoryLedger(graphOf(nodes), { checkpointInterval: interval })
  const allowed = new Set(['invalid change', 'invalid node', 'invalid options', 'invalid correction', 'unconfirmed deletion', 'unresolved edge'])
  let declared = 0
  const steps = 12 + Math.floor(rng() * 14)
  for (let i = 0; i < steps; i++) {
    const head = ledger.events.length
    const state = reconstructAsOf(ledger, head).snapshot
    const live = state.nodes.filter((n) => n.state !== 'deleted')
    const dead = state.nodes.filter((n) => n.state === 'deleted')
    const known = live.filter((n) => n.version !== null)
    const roll = rng()
    let event
    if (roll < 0.2 && known.length) {
      const n = pick(known)
      event = change(upd(n.id, n.version, `${n.version}'`))
    } else if (roll < 0.36 && known.length) {
      const n = pick(known)
      event = change(del(n.id, n.version))
    } else if (roll < 0.5 && dead.length) {
      event = change({ scope: S, id: pick(dead).id, kind: rng() < 0.5 ? 'restore' : 'reappear', to: pick(['1', '2']) })
    } else if (roll < 0.62 && live.length) {
      event = { type: 'reverify', id: pick(live).id }
    } else if (roll < 0.7) {
      event = { type: 'declare', nodes: [alt(`extra${declared++}`, group(pick(['any-of', 'all-of']), pick(state.nodes).id))] }
    } else if (roll < 0.78 && live.length) {
      event = { type: 'rewire', id: pick(live).id, groups: rng() < 0.3 ? [] : [group('any-of', pick(state.nodes).id)] }
    } else if (roll < 0.84) {
      event = { type: 'coverage', complete: !state.complete }
    } else if (roll < 0.9 && known.length && !state.complete) {
      const n = pick(known)
      event = change({ scope: S, id: n.id, kind: 'loseVisibility', from: n.version })
    } else if (roll < 0.94 && live.some((n) => n.version === null)) {
      event = change({ scope: S, id: pick(live.filter((n) => n.version === null)).id, kind: 'regainVisibility', to: '1' })
    } else if (head > 0) {
      const target = pick(ledger.events.filter((e) => e.type !== 'correction'))
      event = {
        type: 'correction',
        corrects: target.revision,
        replacement: rng() < 0.5 ? null : change(upd(pick(names), '1', '5')),
      }
    } else {
      continue
    }
    const before = ledger
    try {
      ledger = appendHistory(ledger, [event])
    } catch (err) {
      // A refused event must leave the ledger exactly as it was.
      assert.ok(allowed.has(err.message), `unexpected error: ${err.message}`)
      assert.equal(ledger, before)
    }
  }
  return ledger
}

test('EG-13 equivalence: checkpointed reconstruction equals from-scratch recomputation bit for bit (120 random ledgers)', () => {
  const rng = makeRng(0x13)
  let revisions = 0
  let corrections = 0
  let restored = 0
  for (let i = 0; i < 120; i++) {
    const interval = [1, 2, 3, 5, 64][i % 5]
    const ledger = randomLedger(rng, interval)
    const head = ledger.events.length
    revisions += head
    corrections += ledger.events.filter((e) => e.type === 'correction').length
    assertBitForBit(ledger, `ledger #${i}`)

    // The impact summary is exactly what the evaluator says about the from-scratch snapshot.
    for (let r = 0; r <= head; r++) {
      const point = reconstructAsOf(ledger, r)
      const res = evaluateAlternatives({ ...fromScratch(ledger, r), lifecycle: true })
      assert.deepEqual(point.impact.fresh, res.fresh)
      // The summary classifies affected nodes; a tombstone nothing references is history.
      const affectedIds = new Set(res.affected.map((x) => x.id))
      assert.deepEqual(
        point.impact.provenInvalid,
        res.provenInvalidNodes.filter((id) => affectedIds.has(id)),
      )
      assert.deepEqual([...point.impact.affected].sort(), res.affected.map((a) => a.id).sort())
      if (point.snapshot.nodes.some((n) => (n.generation ?? 0) > 0)) restored++
    }

    // Reading revisions in a scrambled order, twice, gives the same bytes: the
    // checkpoint cache changes nothing.
    const order = Array.from({ length: head + 1 }, (_, r) => r).sort(() => rng() - 0.5)
    const first = order.map((r) => JSON.stringify(reconstructAsOf(ledger, r, { knownAt: head })))
    const second = order.map((r) => JSON.stringify(reconstructAsOf(JSON.parse(JSON.stringify(ledger)), r, { knownAt: head })))
    assert.deepEqual(first, second)

    const verification = verifyHistoryLedger(ledger)
    assert.deepEqual(verification.mismatches, [])
    assert.equal(verification.checked, 2 * head + 1)
  }
  assert.ok(revisions > 1200, `revisions: ${revisions}`)
  assert.ok(corrections > 30, `corrections: ${corrections}`)
  assert.ok(restored > 150, `restored points: ${restored}`)
})

test('EG-13 equivalence: an as-recorded answer is the same in every later ledger (60 random ledgers)', () => {
  const rng = makeRng(0x1313)
  let compared = 0
  for (let i = 0; i < 60; i++) {
    const ledger = randomLedger(rng, 3)
    // Rebuild the same history one event at a time and keep each prefix's answers.
    let prefix = createHistoryLedger(ledger.baseline, { checkpointInterval: 3 })
    const answers = [JSON.stringify(reconstructAsOf(prefix, 0).snapshot)]
    for (const e of ledger.events) {
      const { revision, ...input } = e
      prefix = appendHistory(prefix, [input])
      answers.push(JSON.stringify(reconstructAsOf(prefix, revision).snapshot))
    }
    assert.equal(JSON.stringify(prefix.events), JSON.stringify(ledger.events))
    for (let r = 0; r < answers.length; r++) {
      assert.equal(JSON.stringify(reconstructAsOf(ledger, r).snapshot), answers[r], `ledger #${i} r=${r}`)
      compared++
    }
  }
  assert.ok(compared > 600, `compared: ${compared}`)
})

test('EG-13: versioned ledgers agree with validateSnapshot at every revision', () => {
  let ledger = createHistoryLedger(graphOf([ver('a'), ver('b', 'a'), ver('c', 'b'), ver('d', 'a', 'c')]), {
    checkpointInterval: 2,
  })
  ledger = appendHistory(ledger, [
    change(upd('a', '1', '2')),
    { type: 'reverify', id: 'b' },
    change(del('b')),
    change(restore('b')),
    { type: 'reverify', id: 'c' },
    { type: 'reverify', id: 'd' },
  ])
  for (let r = 0; r <= 6; r++) {
    const point = reconstructAsOf(ledger, r)
    const res = validateSnapshot({ ...point.snapshot, lifecycle: true })
    assert.deepEqual([...point.impact.affected].sort(), res.affected.map((a) => a.id).sort())
    assert.deepEqual(
      point.impact.provenInvalid,
      point.snapshot.nodes.map((n) => n.id).filter((id) => res.affected.some((a) => a.id === id && a.provenInvalid)),
    )
  }
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map((r) => reconstructAsOf(ledger, r).impact.affected),
    [[], ['b', 'c', 'd'], ['d'], ['b', 'c', 'd'], ['c', 'd'], ['d'], []],
  )
  assertBitForBit(ledger, 'versioned chain')
})

test('EG-13: voiding a change withdraws the lapse without re-verifying a stale approval', () => {
  const b = ver('B', 'A')
  b.inputs[0].consumedVersion = '0'
  const base = createHistoryLedger(graphOf([ver('A'), b]), { strictApprovals: true })
  const ledger = appendHistory(base, [
    change(upd('A', '1', '2')),
    { type: 'correction', corrects: 1, replacement: null },
  ])
  const { impact } = compareHistoryPoints(ledger, 1, { revision: 1, knownAt: 2 })
  assert.deepEqual(impact.stillAffected, ['B'])
  assert.deepEqual(impact.approvalReverified, [])
  assert.deepEqual(impact.approvalEvidenceRemoved, ['B'])
})

test('EG-13: only effective checks newly visible at the destination count, including replacements', () => {
  const check = { type: 'reverify', id: 'B' }
  const base = createHistoryLedger(graphOf([ver('A'), ver('B', 'A')]), { strictApprovals: true })
  const ledger = appendHistory(base, [
    check,
    change(upd('A', '1', '2')),
    { type: 'correction', corrects: 2, replacement: null },
    { type: 'correction', corrects: 2, replacement: check },
    { type: 'correction', corrects: 2, replacement: null },
  ])
  // The first check predates the lapse. Only the second correction records a new check.
  for (const knownAt of [3, 4, 5]) {
    const { impact } = compareHistoryPoints(ledger, 2, { revision: 2, knownAt })
    assert.deepEqual(impact.approvalReverified, knownAt === 4 ? ['B'] : [])
    assert.deepEqual(impact.approvalEvidenceRemoved, knownAt === 4 ? [] : ['B'])
  }
  const rewired = appendHistory(ledger, [check, { type: 'rewire', id: 'B', inputs: ver('B', 'A').inputs }])
  assert.deepEqual(compareHistoryPoints(rewired, 2, 7).impact.approvalReverified, [])

  // An unqualified check skipped A while it was deleted. Voiding both
  // changes cannot make that check cover A, even though the edge now matches.
  for (const event of [check, { ...check, approved: [] }]) {
    const skipped = appendHistory(base, [
      change(upd('A', '1', '2')),
      change(del('A', '2')),
      event,
      { type: 'correction', corrects: 2, replacement: null },
      { type: 'correction', corrects: 1, replacement: null },
    ])
    assert.deepEqual(compareHistoryPoints(skipped, 1, 5).impact.approvalEvidenceRemoved, ['B'])
  }
})

test('EG-13: a real check must still match the input version after correction or loss of visibility', () => {
  for (const strictApprovals of [false, true]) {
    const base = createHistoryLedger(graphOf([ver('A'), ver('B', 'A')], { complete: false }), { strictApprovals })
    const ledger = appendHistory(base, [
      change({ ...del('A'), evidence: 'confirmedAbsent' }),
      change(restore('A')),
      { type: 'reverify', id: 'B' },
      { type: 'correction', corrects: 2, replacement: change(restore('A', '2')) },
      change({ scope: S, id: 'A', kind: 'loseVisibility', from: '2' }),
    ])
    for (const stored of [ledger, JSON.parse(JSON.stringify(ledger))]) {
      assert.deepEqual(compareHistoryPoints(stored, 2, 3).impact.approvalReverified, ['B'])
      for (const to of [4, 5]) {
        const { impact } = compareHistoryPoints(stored, 2, to)
        assert.deepEqual(impact.approvalReverified, [])
        assert.deepEqual(impact.approvalEvidenceRemoved, ['B'])
      }
    }
  }
})

test('EG-13 oracle: every flagged input needs a surviving check of its current version and generation', () => {
  const ids = ['A', 'C']
  const check = (inputs) => ({ type: 'reverify', id: 'B', ...(inputs === undefined ? {} : { inputs }) })
  const choices = [check([]), check(['A']), check(['C']), check()]
  const correct = (corrects, replacement) => ({ type: 'correction', corrects, replacement })
  let verified = 0
  let removed = 0
  for (const strictApprovals of [false, true]) {
    const base = createHistoryLedger(graphOf([ver('A'), ver('C'), ver('B', ...ids)]), { strictApprovals })
    // Both inputs are flagged. Both checks, including any replacement check,
    // see version 2 before the final correction changes the input history.
    const moved = (id, to) => (strictApprovals ? upd(id, '1', to) : restore(id, to))
    const prefix = strictApprovals ? [] : [change(del('A'), del('C'))]
    const from = prefix.length + 1
    const move = change(moved('A', '2'), moved('C', '2'))
    const scenarios = [
      { tail: [], versions: ['2', '2'] },
      { tail: [correct(from, null)], versions: strictApprovals ? ['1', '1'] : [null, null] },
      { tail: [correct(from, change(moved('A', '3'), moved('C', '2')))], versions: ['3', '2'] },
    ]
    for (const first of choices) {
      for (const second of choices) {
        for (const replacement of [null, ...choices]) {
          for (const { tail, versions } of scenarios) {
            const ledger = appendHistory(base, [
              ...prefix,
              move,
              first,
              second,
              correct(from + 2, replacement),
              ...tail,
            ])
            // Brute force each edge separately. The second check was superseded.
            // Voiding the move leaves version 1 in strict mode or a tombstone
            // in the restoration case. Neither carries a remaining lapse.
            const covered = ids.map((id) => [first, replacement].some((e) => e && (e.inputs ?? ids).includes(id)))
            const flagged = versions.some((v, i) => v !== null && v !== '1' && !covered[i])
            const holds = ids.every((_, i) => covered[i] && versions[i] === '2')
            const { impact } = compareHistoryPoints(ledger, from, ledger.events.length)
            assert.deepEqual(impact.approvalReverified, holds ? ['B'] : [])
            assert.deepEqual(impact.approvalEvidenceRemoved, !flagged && !holds ? ['B'] : [])
            verified += holds ? 1 : 0
            removed += !flagged && !holds ? 1 : 0
          }
        }
      }
    }
  }
  assert.ok(verified > 0 && removed > 0)
})

test('EG-13: comparing repeated wide checks fits a 128 MiB heap before and after correction', async () => {
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.execPath, ['--max-old-space-size=128', '--input-type=module'], {
    cwd: new URL('../', import.meta.url),
    input: `
      import assert from 'node:assert/strict'
      import { appendHistory, compareHistoryPoints, createHistoryLedger } from './index.js'

      const nodes = Array.from({ length: 2000 }, (_, i) => ({ scope: 's', id: String(i), version: '1', inputs: [] }))
      const inputs = nodes.map(({ id }) => ({ id, consumedVersion: '1' }))
      inputs[0].lapsed = true
      nodes.push({ scope: 's', id: 'B', version: '1', inputs })
      const base = createHistoryLedger({ scope: 's', complete: true, nodes })
      const ledger = appendHistory(base, Array(1500).fill({ type: 'reverify', id: 'B' }))
      assert.deepEqual(compareHistoryPoints(ledger, 0, 1500).impact.approvalReverified, ['B'])

      // Replay needs the checks after the void. Comparison must not keep a second copy.
      const corrected = appendHistory(ledger, [{ type: 'correction', corrects: 900, replacement: null }])
      assert.deepEqual(compareHistoryPoints(corrected, 0, 1501).impact.approvalReverified, ['B'])
    `,
  })
})
