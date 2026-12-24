import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendHistory,
  applyChanges,
  compareHistoryPoints,
  computeLedgerDigest,
  createHistoryLedger,
  evaluateAlternatives,
  migrateHistoryLedger,
  reconstructAsOf,
  replayCorrections,
  reverifyInputs,
  rewireInputs,
  validateSnapshot,
  verifyHistoryLedger,
} from '../index.js'
import { createLedgerFile, openLedgerFile } from '../ledger-file.js'
import { createSessionFromText } from '../demo/model.js'
import { applyEdit, createPreview, perform, problemOf } from '../demo/preview.js'

const S = 'lab'
const edge = (id, consumedVersion = '1', extra = {}) => ({ id, consumedVersion, ...extra })
const all = (...inputs) => ({ mode: 'all-of', inputs: inputs.map((x) => (typeof x === 'string' ? edge(x) : x)) })
const any = (...inputs) => ({ mode: 'any-of', inputs: inputs.map((x) => (typeof x === 'string' ? edge(x) : x)) })
const alt = (id, groups = [], extra = {}) => ({ scope: S, id, version: '1', groups, ...extra })
const ver = (id, inputs = [], extra = {}) => ({
  scope: S,
  id,
  version: '1',
  inputs: inputs.map((x) => (typeof x === 'string' ? edge(x) : x)),
  ...extra,
})
const tomb = (id, extra = {}) => ({ scope: S, id, state: 'deleted', deletedFromVersion: '1', ...extra })
const graph = (nodes, extra = {}) => ({ scope: S, complete: true, nodes, ...extra })
const upd = (id, from, to) => ({ scope: S, id, from, to })
const del = (id, from = '1', extra = {}) => ({ scope: S, id, kind: 'delete', from, ...extra })
const restore = (id, to = '1') => ({ scope: S, id, kind: 'restore', to })
const reappear = (id, to = '1') => ({ scope: S, id, kind: 'reappear', to })
const lose = (id, from = '1') => ({ scope: S, id, kind: 'loseVisibility', from })
const regain = (id, to = '1') => ({ scope: S, id, kind: 'regainVisibility', to })
const ch = (...changes) => ({ type: 'change', changes })
const json = (x) => JSON.parse(JSON.stringify(x))

test('EG-R1-07 / EG-OPUS-09: deserialized ledgers are never aliased on no-op calls and unknown top-level keys are refused', () => {
  const base = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
  const grown = appendHistory(base, [ch(upd('page', '1', '2'))])

  // No-op appendHistory, replayCorrections, and migrateHistoryLedger on a
  // deserialized mutable ledger must return a frozen copy that shares no
  // structure with the caller's input.
  for (const [label, fn] of [
    ['appendHistory([], deserialized)', (raw) => appendHistory(raw, [])],
    ['replayCorrections([], deserialized)', (raw) => replayCorrections(raw, []).ledger],
    ['migrateHistoryLedger(deserialized v2)', (raw) => migrateHistoryLedger(raw)],
  ]) {
    const raw = json(grown)
    const out = fn(raw)
    assert.notEqual(out, raw, `${label}: must not return caller object`)
    assert.equal(Object.isFrozen(out), true, `${label}: returned ledger must be frozen`)
    assert.equal(Object.isFrozen(raw), false, `${label}: must not freeze caller input`)
    raw.events[0].changes[0].to = '999'
    assert.equal(out.events[0].changes[0].to, '2', `${label}: mutating caller input must not mutate output`)
  }

  // Unknown top-level keys on a stored ledger must be rejected.
  const withExtra = { ...json(grown), extraKey: true }
  for (const call of [
    () => verifyHistoryLedger(withExtra),
    () => reconstructAsOf(withExtra, 1),
    () => appendHistory(withExtra, []),
    () => migrateHistoryLedger(withExtra),
  ]) {
    assert.throws(call, { message: 'invalid ledger' })
  }
})

test('EG-R1-01 / EG-OPUS-03 / EG-OPUS-06a: satisfied any-of groups never hijack via, origin, deletedUpstream, or tombstone affected', () => {
  // Case C / A1: fact = any-of(old deleted, mirror fresh) + all-of(law updated); Y = all-of(fact)
  const g1 = graph([
    tomb('old', { formerGroups: [] }),
    alt('mirror'),
    alt('law'),
    alt('fact', [any('old', 'mirror'), all('law')]),
    alt('Y', [all('fact')]),
  ])
  const r1 = evaluateAlternatives(g1, [upd('law', '1', '2')])
  const byId1 = new Map(r1.affected.map((a) => [a.id, a]))
  assert.equal(byId1.has('old'), false, 'tombstone in satisfied group must not be pulled into affected')
  assert.equal(byId1.get('fact').via, 'law')
  assert.equal(byId1.get('fact').origin, null)
  assert.deepEqual(byId1.get('fact').unsatisfiedGroups, [1])
  assert.equal(byId1.get('fact').reasons.includes('deletedInput'), false)
  assert.equal(byId1.get('Y').via, 'fact')
  assert.equal(byId1.get('Y').reasons.includes('deletedUpstream'), false)

  // Case C2 (0.1-shaped and lifecycle-aware): c = any-of(s stale, m fresh) + all-of(mid), mid stale on root
  const g2 = graph([
    alt('s', [], { version: '2' }),
    alt('m'),
    alt('root', [], { version: '2' }),
    alt('mid', [all(edge('root', '1'))]),
    alt('c', [any(edge('s', '1'), 'm'), all('mid')]),
  ])
  for (const snap of [g2, { ...g2, lifecycle: true }]) {
    const r2 = evaluateAlternatives(snap)
    const byId2 = new Map(r2.affected.map((a) => [a.id, a]))
    // EG-OPUS-06a: exact stale origin points at upstream 'root', not 'mid' itself.
    assert.deepEqual(byId2.get('mid').origin, { kind: 'staleEdge', from: 'root' })
    assert.equal(byId2.get('c').via, 'mid')
    assert.equal(byId2.get('c').origin, null)
    assert.deepEqual(byId2.get('c').unsatisfiedGroups, [1])
  }
})

test('EG-R1-02: provenInvalid entries trace via only through provenInvalid predecessors', () => {
  // Case A9: complete: true, danglingReferences: 'report', Y = all-of(U updated, X dangling)
  const altA9 = graph(
    [
      alt('U'),
      alt('X', [all('MISSING')]),
      alt('Y', [all('U', 'X')]),
    ],
    { danglingReferences: 'report' },
  )
  const verA9 = graph(
    [
      ver('U'),
      ver('X', ['MISSING']),
      ver('Y', ['U', 'X']),
    ],
    { danglingReferences: 'report' },
  )
  for (const res of [
    evaluateAlternatives(altA9, [upd('U', '1', '2')]),
    validateSnapshot(verA9, [upd('U', '1', '2')]),
  ]) {
    const byId = new Map(res.affected.map((a) => [a.id, a]))
    assert.equal(byId.get('X').provenInvalid, true)
    assert.deepEqual(byId.get('X').origin, { kind: 'danglingReference', from: 'MISSING' })
    assert.equal(byId.get('Y').provenInvalid, true)
    assert.equal(byId.get('Y').via, 'X')
  }

  // Case A10: complete: false, observed X = all-of(dead_confirmed), observed Y = all-of(dead_unconfirmed, X)
  const altA10 = graph(
    [
      tomb('dead_unconfirmed', { formerGroups: [] }),
      tomb('dead_confirmed', { evidence: 'confirmedAbsent', formerGroups: [] }),
      alt('X', [all('dead_confirmed')], { evidence: 'observed' }),
      alt('Y', [all('dead_unconfirmed', 'X')], { evidence: 'observed' }),
    ],
    { complete: false },
  )
  const verA10 = graph(
    [
      tomb('dead_unconfirmed', { formerInputs: [] }),
      tomb('dead_confirmed', { evidence: 'confirmedAbsent', formerInputs: [] }),
      ver('X', ['dead_confirmed'], { evidence: 'observed' }),
      ver('Y', ['dead_unconfirmed', 'X'], { evidence: 'observed' }),
    ],
    { complete: false },
  )
  for (const res of [evaluateAlternatives(altA10), validateSnapshot(verA10)]) {
    const byId = new Map(res.affected.map((a) => [a.id, a]))
    assert.equal(byId.get('Y').provenInvalid, true)
    assert.equal(byId.get('Y').via, 'X')
    assert.equal(byId.get('X').provenInvalid, true)
    assert.equal(byId.get('X').via, 'dead_confirmed')
  }
})

test('EG-R1-03 / EG-OPUS-08: unresolved cycles seed true cycle members before downstream nodes', () => {
  // Incomplete manifest: p0 declared before cycA <-> cycB must not become an orphan root.
  const g1 = graph(
    [
      alt('obs_fresh', [], { evidence: 'observed' }),
      alt('p0', [any('obs_fresh', 'cycA')]),
      alt('p1', [all('cycA')]),
      alt('cycA', [all('cycB')]),
      alt('cycB', [all('cycA')]),
    ],
    { complete: false },
  )
  const r1 = evaluateAlternatives(g1)
  const byId1 = new Map(r1.affected.map((a) => [a.id, a]))
  assert.equal(byId1.get('cycA').via, null)
  assert.deepEqual(byId1.get('cycA').origin, { kind: 'unresolvedCycle', from: 'cycB' })
  assert.equal(byId1.get('p0').via, 'cycA')
  assert.equal(byId1.get('p1').via, 'cycA')
  assert.equal(byId1.get('cycB').via, 'cycA')

  // Complete manifest: reverse topological order leaf -> mid -> cycA <-> cycB.
  const g2 = graph([
    alt('leaf', [all('mid')]),
    alt('mid', [all('cycA')]),
    alt('cycA', [all('cycB')]),
    alt('cycB', [all('cycA')]),
  ])
  const r2 = evaluateAlternatives(g2)
  const byId2 = new Map(r2.affected.map((a) => [a.id, a]))
  assert.equal(byId2.get('cycA').via, null)
  assert.deepEqual(byId2.get('cycA').origin, { kind: 'unresolvedCycle', from: 'cycB' })
  assert.equal(byId2.get('cycB').via, 'cycA')
  assert.equal(byId2.get('mid').via, 'cycA')
  assert.equal(byId2.get('leaf').via, 'mid')

  // Host recipe: walking via then origin on mutually stale nodes stops on a seen node.
  const mutual = graph([
    alt('a', [all(edge('b', '1'))], { version: '2' }),
    alt('b', [all(edge('a', '1'))], { version: '2' }),
  ])
  const rm = evaluateAlternatives(mutual)
  const mapM = new Map(rm.affected.map((x) => [x.id, x]))
  const traceCause = (startId) => {
    const path = []
    const seen = new Set()
    let cur = startId
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur)
      path.push(cur)
      const entry = mapM.get(cur)
      if (entry === undefined) break
      cur = entry.via ?? entry.origin?.from ?? null
    }
    return path
  }
  assert.deepEqual(traceCause('a'), ['a', 'b'])
})

test('EG-R1-01/02/03 witness oracle: 300 seeded multi-group graphs obey causal witness invariants', () => {
  let state = 0x20260401
  const rng = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  let checkedEntries = 0
  for (let i = 0; i < 300; i++) {
    const complete = i % 3 !== 0
    const reportDangling = i % 4 === 0
    const nCount = 5 + Math.floor(rng() * 4)
    const ids = Array.from({ length: nCount }, (_, k) => `n${k}`)
    const nodes = []
    const changes = []
    for (const id of ids) {
      const dead = rng() < 0.18
      if (dead) {
        const ev = !complete && rng() < 0.5 ? { evidence: 'confirmedAbsent' } : {}
        nodes.push(tomb(id, { formerGroups: [], ...ev }))
        continue
      }
      const version = !complete && rng() < 0.15 ? null : pick(['1', '2'])
      const gCount = rng() < 0.25 ? 0 : 1 + Math.floor(rng() * 3)
      const groups = []
      const usedConsumed = new Map()
      for (let g = 0; g < gCount; g++) {
        const mode = rng() < 0.55 ? 'any-of' : 'all-of'
        const size = 1 + Math.floor(rng() * 2)
        const gInputs = []
        const seen = new Set()
        for (let m = 0; m < size; m++) {
          const target = reportDangling && rng() < 0.12 ? 'MISSING' : pick(ids)
          if (seen.has(target)) continue
          seen.add(target)
          const cv = usedConsumed.has(target) ? usedConsumed.get(target) : pick(['1', '2'])
          usedConsumed.set(target, cv)
          gInputs.push(edge(target, cv))
        }
        groups.push({ mode, inputs: gInputs })
      }
      const extra = { version }
      if (!complete && version !== null && rng() < 0.5) extra.evidence = 'observed'
      nodes.push(alt(id, groups, extra))
      if (version !== null && rng() < 0.15) {
        changes.push(upd(id, version, version === '1' ? '2' : '1'))
      }
    }
    const snap = graph(nodes, {
      complete,
      lifecycle: true,
      ...(reportDangling ? { danglingReferences: 'report' } : {}),
    })
    const res = evaluateAlternatives(snap, changes)
    const byId = new Map(res.affected.map((a) => [a.id, a]))
    const nodeById = new Map(nodes.map((n) => [n.id, n]))
    const freshSet = new Set(res.fresh)
    const changedSet = new Set(changes.map((c) => c.id))
    for (const a of res.affected) {
      checkedEntries++
      const n = nodeById.get(a.id)
      // 1. provenInvalid node must trace via only through provenInvalid nodes.
      if (a.provenInvalid && a.via !== null) {
        assert.equal(
          byId.get(a.via).provenInvalid,
          true,
          `graph #${i} ${a.id}: provenInvalid via ${a.via} must also be provenInvalid`,
        )
      }
      // 2. When unsatisfiedGroups is non-empty, via and origin.from must belong to an unsatisfied group.
      if (a.unsatisfiedGroups.length > 0 && (a.via !== null || a.origin !== null)) {
        const unsatInputs = new Set()
        for (const gi of a.unsatisfiedGroups) {
          for (const inp of n.groups[gi].inputs) unsatInputs.add(inp.id)
        }
        if (a.via !== null) {
          assert.ok(
            unsatInputs.has(a.via),
            `graph #${i} ${a.id}: via ${a.via} not in unsatisfiedGroups ${JSON.stringify(a.unsatisfiedGroups)}`,
          )
        }
        if (a.origin !== null) {
          assert.ok(
            unsatInputs.has(a.origin.from),
            `graph #${i} ${a.id}: origin.from ${a.origin.from} not in unsatisfiedGroups`,
          )
          // Origin input must not itself be fresh with a fresh edge.
          if (nodeById.has(a.origin.from)) {
            const up = nodeById.get(a.origin.from)
            const edgeObj = n.groups.flatMap((g) => g.inputs).find((x) => x.id === a.origin.from)
            const locallyFresh = up.state !== 'deleted' && up.version !== null && up.version === edgeObj.consumedVersion
            assert.equal(
              locallyFresh && freshSet.has(a.origin.from),
              false,
              `graph #${i} ${a.id}: origin ${a.origin.from} is satisfied`,
            )
          }
        }
      }
      // 3. No orphan root (via === null && origin === null) unless it is a genuine root.
      if (a.via === null && a.origin === null) {
        const genuine =
          changedSet.has(a.id) ||
          n.state === 'deleted' ||
          n.lineage === 'unresolved'
        assert.ok(genuine, `graph #${i} ${a.id}: orphan root with via=null, origin=null, reasons=${JSON.stringify(a.reasons)}`)
      }
    }
  }
  assert.ok(checkedEntries > 500)
})

test('EG-A1-03: incomplete-manifest node of unknown version with satisfied group still reports disturbed input as origin/reasons', () => {
  // Case P3: p observed @1, q observed @2, fact (version null) = any-of(p@1, q@1), para = all-of(fact).
  const g = graph(
    [
      alt('p', [], { evidence: 'observed' }),
      alt('q', [], { version: '2', evidence: 'observed' }),
      alt('fact', [any('p', 'q')], { version: null }),
      alt('para', [all('fact')]),
    ],
    { complete: false },
  )
  const r = evaluateAlternatives(g)
  const byId = new Map(r.affected.map((a) => [a.id, a]))
  assert.equal(byId.get('fact').via, null)
  assert.deepEqual(byId.get('fact').origin, { kind: 'staleEdge', from: 'q' })
  assert.deepEqual(byId.get('fact').reasons, ['staleEdge'])
  assert.deepEqual(byId.get('fact').unsatisfiedGroups, [])
  assert.deepEqual(byId.get('para').origin, { kind: 'unknownVersionEdge', from: 'fact' })
})

test('EG-OPUS-01: corrections never turn an old reverify or observed coverage into an approval nobody gave', () => {
  // Case B: page 1->2, reverify approval (for v2), then correct r1 to page 1->3.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    l = appendHistory(l, [ch(upd('page', '1', '2')), { type: 'reverify', id: 'approval' }])
    const c = replayCorrections(l, [{ corrects: 1, replacement: ch(upd('page', '1', '3')), reason: 'upload was v3' }])
    // As-recorded r2 is unchanged.
    assert.deepEqual(reconstructAsOf(c.ledger, 2).impact.fresh, ['page', 'approval'])
    // Corrected head keeps the v2 approval, which is stale against v3.
    const head = reconstructAsOf(c.ledger, 3)
    assert.equal(head.snapshot.nodes[0].version, '3')
    assert.equal(head.snapshot.nodes[1].groups[0].inputs[0].consumedVersion, '2')
    assert.deepEqual(head.impact.fresh, ['page'])
    assert.deepEqual(head.impact.possibleImpact, ['approval'])
    assert.deepEqual(c.revisions.at(-1).asCorrected.fresh, ['page'])
    assert.deepEqual(compareHistoryPoints(c.ledger, 2, 3).impact.newlyAffected, ['approval'])
  }

  // Case B2: stale @1 vs page@2, update 2->3, reverify for v3, then void the update.
  {
    let l = createHistoryLedger(graph([alt('page', [], { version: '2' }), alt('approval', [all(edge('page', '1'))])]))
    l = appendHistory(l, [ch(upd('page', '2', '3')), { type: 'reverify', id: 'approval' }])
    const c = replayCorrections(l, [{ corrects: 1, replacement: null }])
    const head = reconstructAsOf(c.ledger, 3)
    assert.equal(head.snapshot.nodes[0].version, '2')
    assert.equal(head.snapshot.nodes[1].groups[0].inputs[0].consumedVersion, '3')
    assert.deepEqual(head.impact.fresh, ['page'])
  }

  // Case B3: corrected rewire adds input extra@0 before an old reverify of approval.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('extra'), alt('approval', [all('page')])]))
    l = appendHistory(l, [
      { type: 'rewire', id: 'approval', groups: [all('page')] },
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval' },
    ])
    const c = replayCorrections(l, [
      { corrects: 1, replacement: { type: 'rewire', id: 'approval', groups: [all('page', edge('extra', '0'))] } },
    ])
    const head = reconstructAsOf(c.ledger, 4)
    const inputs = head.snapshot.nodes[2].groups[0].inputs
    assert.equal(inputs.find((x) => x.id === 'page').consumedVersion, '2')
    assert.equal(inputs.find((x) => x.id === 'extra').consumedVersion, '0')
    assert.deepEqual(head.impact.fresh, ['page', 'extra'])
  }

  // Restore -> reappear at 7 correction before reverify.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    l = appendHistory(l, [ch(del('page')), ch(restore('page', '1')), { type: 'reverify', id: 'approval' }])
    const c = replayCorrections(l, [{ corrects: 2, replacement: ch(reappear('page', '7')) }])
    const head = reconstructAsOf(c.ledger, 4)
    assert.equal(head.snapshot.nodes[1].groups[0].inputs[0].consumedVersion, '1')
    assert.equal(head.snapshot.nodes[1].groups[0].inputs[0].consumedGeneration, 1)
    assert.deepEqual(head.impact.fresh, [])
  }

  // Observed coverage tied to version and dependency list; dropped when corrected.
  {
    let l = createHistoryLedger(
      graph(
        [
          alt('a', [], { evidence: 'observed' }),
          alt('b', [], { evidence: 'observed' }),
          alt('fact', []),
        ],
        { complete: false },
      ),
    )
    l = appendHistory(l, [
      { type: 'rewire', id: 'fact', groups: [all('a')] },
      { type: 'coverage', complete: false, evidence: [{ id: 'fact', evidence: 'observed' }] },
    ])
    const c = replayCorrections(l, [
      { corrects: 1, replacement: { type: 'rewire', id: 'fact', groups: [all('b')] } },
    ])
    // As-recorded r2 still observed fact with [all('a')].
    assert.deepEqual(reconstructAsOf(c.ledger, 2).impact.fresh, ['a', 'b', 'fact'])
    // Corrected head drops observed on fact because its deps changed to [all('b')].
    const head = reconstructAsOf(c.ledger, 3)
    assert.equal(head.snapshot.nodes[2].evidence, undefined)
    assert.deepEqual(head.impact.fresh, ['a', 'b'])
  }

  // Legacy 0.3 stored ledger (reverify without `approved`, coverage without `observed`):
  // reads conservatively when an earlier event is corrected, unchanged without correction.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    l = appendHistory(l, [ch(upd('page', '1', '2')), { type: 'reverify', id: 'approval' }])
    const legacy = json(l)
    delete legacy.events[1].approved
    assert.deepEqual(reconstructAsOf(legacy, 2).impact.fresh, ['page', 'approval'])
    const c = replayCorrections(legacy, [{ corrects: 1, replacement: ch(upd('page', '1', '3')) }])
    assert.deepEqual(reconstructAsOf(c.ledger, 3).impact.fresh, ['page'])
    assert.deepEqual(reconstructAsOf(c.ledger, 3).impact.possibleImpact, ['approval'])
  }

  // Forged or mismatched `approved` / `observed` on input events are rejected.
  {
    const l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    assert.throws(
      () => appendHistory(l, [{ type: 'reverify', id: 'approval', approved: [{ id: 'page', consumedVersion: '99', consumedGeneration: 0 }] }]),
      { message: 'invalid event' },
    )
    assert.throws(
      () => appendHistory(l, [{ type: 'coverage', complete: false, observed: [] }]),
      { message: 'invalid event' },
    )
  }
})

test('EG-A1-02: legacy 0.3 reverify after a correction derives its as-recorded approval (never keeps older approval for false clearance)', () => {
  // 1. Exact legacy-correction reproduction: unrelated correction must not revert approval from @2 back to @1.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('other'), alt('approval', [all('page')])]))
    l = appendHistory(l, [
      ch(upd('other', '1', '2')),
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval' },
      ch(upd('page', '2', '1')),
    ])
    const legacy = json(l)
    delete legacy.events[2].approved
    const corrected = appendHistory(legacy, [{ type: 'correction', corrects: 1, replacement: null }])
    const p4 = reconstructAsOf(corrected, 4)
    assert.deepEqual(p4.impact.fresh, ['page', 'other'])
    const p5 = reconstructAsOf(corrected, 5)
    assert.equal(p5.snapshot.nodes[2].groups[0].inputs[0].consumedVersion, '2')
    assert.deepEqual(p5.impact.fresh, ['page', 'other'])
    assert.deepEqual(p5.impact.possibleImpact, ['approval'])
  }

  // 2. Legacy reverify appended AFTER an earlier correction still approves its own as-recorded state,
  // and a still-later correction leaves it at that as-recorded state.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      { type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) },
      { type: 'reverify', id: 'approval' },
    ])
    const legacy = json(l)
    delete legacy.events[2].approved
    assert.deepEqual(reconstructAsOf(legacy, 3).impact.fresh, ['page', 'approval'])
    assert.equal(reconstructAsOf(legacy, 3).snapshot.nodes[1].groups[0].inputs[0].consumedVersion, '3')
    const c2 = appendHistory(legacy, [{ type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '4')) }])
    const p4 = reconstructAsOf(c2, 4)
    assert.equal(p4.snapshot.nodes[1].groups[0].inputs[0].consumedVersion, '3')
    assert.deepEqual(p4.impact.fresh, ['page'])
    assert.deepEqual(p4.impact.possibleImpact, ['approval'])
  }

  // 3. Legacy replacement reverify inside a correction derives from the correction's timeline.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('other'), alt('approval', [all('page')])]))
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      ch(upd('other', '1', '2')),
      { type: 'correction', corrects: 2, replacement: { type: 'reverify', id: 'approval' } },
    ])
    const legacy = json(l)
    delete legacy.events[2].replacement.approved
    const c = appendHistory(legacy, [{ type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) }])
    const p4 = reconstructAsOf(c, 4)
    assert.equal(p4.snapshot.nodes[2].groups[0].inputs[0].consumedVersion, '2')
    assert.deepEqual(p4.impact.fresh, ['page', 'other'])
    assert.deepEqual(p4.impact.possibleImpact, ['approval'])
  }

  // 4. Fallback: when a legacy reverify's as-recorded timeline cannot be derived,
  // targeted edges are marked lapsed so the older approval can never falsely match.
  {
    const base = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
    const crafted = json(base)
    crafted.events = [
      { revision: 1, type: 'change', changes: [upd('page', '99', '2')] },
      { revision: 2, type: 'reverify', id: 'approval', inputs: ['page'] },
      { revision: 3, type: 'correction', corrects: 1, replacement: null },
    ]
    const p3 = reconstructAsOf(crafted, 3)
    assert.deepEqual(p3.impact.fresh, ['page'])
    assert.deepEqual(p3.impact.possibleImpact, ['approval'])
    assert.equal(p3.snapshot.nodes[1].groups[0].inputs[0].lapsed, true)
  }
})

test('EG-OPUS-02: strictApprovals prevents a lapsed approval from returning when version labels revert', () => {
  // Case A: page 1 -> 2 -> 1 in a ledger with strictApprovals: true.
  {
    const base = graph([
      alt('page'),
      alt('cite', [all('page')]),
      alt('approval', [all('cite', 'page')]),
    ])
    let l = createHistoryLedger(base, { strictApprovals: true })
    l = appendHistory(l, [ch(upd('page', '1', '2'))])
    assert.deepEqual(reconstructAsOf(l, 1).impact.fresh, ['page'])
    l = appendHistory(l, [ch(upd('page', '2', '1'))])
    // Without reverify, cite and approval stay stale / approvalInvalidated.
    const r2 = reconstructAsOf(l, 2)
    assert.deepEqual(r2.impact.fresh, ['page'])
    assert.deepEqual(r2.impact.possibleImpact, ['cite', 'approval'])
    assert.deepEqual(r2.impact.approvalInvalidated, ['cite', 'approval'])
    const ev2 = evaluateAlternatives(r2.snapshot)
    assert.equal(ev2.staleEdges.length, 2)
    assert.equal(ev2.staleEdges[0].lapsed, true)
    // Only reverify reinstates the approvals.
    l = appendHistory(l, [{ type: 'reverify', id: 'cite' }, { type: 'reverify', id: 'approval' }])
    const r4 = reconstructAsOf(l, 4)
    assert.deepEqual(r4.impact.fresh, ['page', 'cite', 'approval'])
    assert.deepEqual(compareHistoryPoints(l, 2, 4).impact.approvalReverified, ['cite', 'approval'])
  }

  // Case A2: update 1->2, loseVisibility, regainVisibility at 1 -> still lapsed!
  {
    const base = graph([alt('page'), alt('approval', [all('page')])], { complete: false, strictApprovals: true })
    let s = applyChanges(base, [upd('page', '1', '2')])
    s = applyChanges(s, [lose('page', '2')])
    s = applyChanges(s, [regain('page', '1')])
    const r = evaluateAlternatives({ ...s, complete: true })
    assert.deepEqual(r.fresh, ['page'])
    assert.deepEqual(r.possibleImpactNodes, ['approval'])
    assert.equal(r.affected[0].approvalInvalidated, true)
    assert.equal(validateSnapshot({ ...graph([ver('page'), ver('approval', [edge('page', '1', { lapsed: true })])], { strictApprovals: true }) }).affected[0].approvalInvalidated, true)
  }

  // Contrast: clean loseVisibility -> regainVisibility at 1 (no version change) stays fresh!
  {
    const base = graph(
      [
        alt('page', [], { evidence: 'observed' }),
        alt('approval', [all('page')], { evidence: 'observed' }),
      ],
      { complete: false, strictApprovals: true },
    )
    let l = createHistoryLedger(base)
    l = appendHistory(l, [
      ch(lose('page', '1')),
      ch(regain('page', '1')),
      { type: 'coverage', complete: true },
    ])
    assert.deepEqual(reconstructAsOf(l, 3).impact.fresh, ['page', 'approval'])
  }

  // Tombstone formerGroups also lapse if input moves 1->2->1 while derived node is deleted.
  {
    const base = graph([alt('page'), alt('cite', [all('page')])], { strictApprovals: true })
    let s = applyChanges(base, [del('cite')])
    s = applyChanges(s, [upd('page', '1', '2')])
    s = applyChanges(s, [upd('page', '2', '1')])
    s = applyChanges(s, [restore('cite', '1')])
    const r = evaluateAlternatives(s)
    assert.deepEqual(r.fresh, ['page'])
    assert.deepEqual(r.possibleImpactNodes, ['cite'])
  }

  // Invalid strictApprovals / lapsed values rejected with fixed errors.
  assert.throws(() => evaluateAlternatives(graph([alt('a')], { strictApprovals: 'yes' })), { message: 'invalid graph' })
  assert.throws(() => evaluateAlternatives(graph([alt('a'), alt('b', [all(edge('a', '1', { lapsed: 'yes' }))])])), {
    message: 'invalid edge',
  })
})

test('EG-A1-01: strictApprovals lapses already-stale edges on loseVisibility (baseline, rewire, corrected reverify, tombstones, both shapes)', () => {
  const cov = (complete) => ({ type: 'coverage', complete })

  // 1. Stale baseline (e.g., workspace upgraded from 0.3), lose at 2, regain at 1.
  // Alternatives shape:
  {
    const base = graph([alt('page', [], { version: '2' }), alt('approval', [all(edge('page', '1'))])])
    let l = createHistoryLedger(base, { strictApprovals: true })
    assert.deepEqual(reconstructAsOf(l, 0).impact.fresh, ['page'])
    l = appendHistory(l, [cov(false), ch(lose('page', '2')), ch(regain('page', '1')), cov(true)])
    const pt = reconstructAsOf(l, 4)
    assert.deepEqual(pt.impact.fresh, ['page'])
    assert.deepEqual(pt.impact.possibleImpact, ['approval'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
    assert.equal(evaluateAlternatives(pt.snapshot).staleEdges[0].lapsed, true)
  }
  // Versioned shape:
  {
    const base = graph([ver('page', [], { version: '2' }), ver('approval', [edge('page', '1')])], { strictApprovals: true })
    let l = createHistoryLedger(base, { strictApprovals: true })
    l = appendHistory(l, [cov(false), ch(lose('page', '2')), ch(regain('page', '1')), cov(true)])
    const pt = reconstructAsOf(l, 4)
    assert.deepEqual(pt.impact.possibleImpact, ['approval'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
    const vs = validateSnapshot(pt.snapshot)
    assert.equal(vs.staleEdges[0].lapsed, true)
    assert.equal(vs.affected[0].approvalInvalidated, true)
  }

  // 2. Stale rewire recording approval @1 while page is @2, then lose and regain @1.
  // Alternatives shape:
  {
    let l = createHistoryLedger(graph([alt('page', [], { version: '2' }), alt('approval')]), {
      strictApprovals: true,
      shape: 'alternatives',
    })
    l = appendHistory(l, [
      { type: 'rewire', id: 'approval', groups: [all(edge('page', '1'))] },
      cov(false),
      ch(lose('page', '2')),
      ch(regain('page', '1')),
      cov(true),
    ])
    const pt = reconstructAsOf(l, 5)
    assert.deepEqual(pt.impact.fresh, ['page'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
  }
  // Versioned shape:
  {
    let l = createHistoryLedger(graph([ver('page', [], { version: '2' }), ver('approval')]), {
      strictApprovals: true,
      shape: 'versioned',
    })
    l = appendHistory(l, [
      { type: 'rewire', id: 'approval', inputs: [edge('page', '1')] },
      cov(false),
      ch(lose('page', '2')),
      ch(regain('page', '1')),
      cov(true),
    ])
    const pt = reconstructAsOf(l, 5)
    assert.deepEqual(pt.impact.possibleImpact, ['approval'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
  }

  // 3. Corrected reverify: reverify @2, correction changes r1 to 1->3, then lose @3 and regain @2.
  // Alternatives shape:
  {
    let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]), { strictApprovals: true })
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval' },
      { type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) },
      cov(false),
      ch(lose('page', '3')),
      ch(regain('page', '2')),
      cov(true),
    ])
    const pt = reconstructAsOf(l, 7)
    assert.deepEqual(pt.impact.fresh, ['page'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
  }
  // Versioned shape:
  {
    let l = createHistoryLedger(graph([ver('page'), ver('approval', ['page'])]), { strictApprovals: true })
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval' },
      { type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) },
      cov(false),
      ch(lose('page', '3')),
      ch(regain('page', '2')),
      cov(true),
    ])
    const pt = reconstructAsOf(l, 7)
    assert.deepEqual(pt.impact.possibleImpact, ['approval'])
    assert.deepEqual(pt.impact.approvalInvalidated, ['approval'])
  }

  // 4. Stale edge remembered on a tombstone lapses on loseVisibility (both shapes).
  {
    const baseAlt = graph(
      [alt('page', [], { version: '2' }), tomb('cite', { formerGroups: [all(edge('page', '1'))] })],
      { complete: false, strictApprovals: true },
    )
    let s = applyChanges(baseAlt, [lose('page', '2')])
    s = applyChanges(s, [regain('page', '1')])
    s = applyChanges(s, [restore('cite', '1')])
    const r = evaluateAlternatives({ ...s, complete: true })
    assert.deepEqual(r.fresh, ['page'])
    assert.equal(r.staleEdges[0].lapsed, true)
    assert.equal(r.affected[0].approvalInvalidated, true)
  }
  {
    const baseVer = graph(
      [ver('page', [], { version: '2' }), tomb('cite', { formerInputs: [edge('page', '1')] })],
      { complete: false, strictApprovals: true },
    )
    let s = applyChanges(baseVer, [lose('page', '2')])
    s = applyChanges(s, [regain('page', '1')])
    s = applyChanges(s, [restore('cite', '1')])
    const r = validateSnapshot({ ...s, complete: true })
    assert.equal(r.staleEdges[0].lapsed, true)
    assert.equal(r.affected[0].approvalInvalidated, true)
  }
})

test('EG-OPUS-04 / EG-R1-06: verifyHistoryLedger with integrity chain or expectedDigest catches every tamper form', async () => {
  const base = graph([alt('page'), alt('other'), alt('approval', [all('page')])])
  const build = (opts) =>
    appendHistory(createHistoryLedger(base, opts), [
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval' },
      ch(upd('other', '1', '2')),
      ch(upd('page', '2', '3')),
    ])

  const tamperCases = (ledger) => [
    [
      'changed event (update 3 -> 9)',
      (l) => {
        l.events[3].changes[0].to = '9'
      },
    ],
    [
      'changed event label',
      (l) => {
        l.events[0].label = 'tampered'
      },
    ],
    [
      'removed last event',
      (l) => {
        l.events.pop()
      },
    ],
    [
      'removed middle event, renumbered',
      (l) => {
        l.events.splice(2, 1)
        l.events.forEach((e, i) => {
          e.revision = i + 1
        })
      },
    ],
    [
      'swapped events 2 and 3, renumbered',
      (l) => {
        const tmp = l.events[1]
        l.events[1] = l.events[2]
        l.events[2] = tmp
        l.events.forEach((e, i) => {
          e.revision = i + 1
        })
      },
    ],
    [
      'changed baseline (injected extra node)',
      (l) => {
        l.baseline.nodes.push(alt('extra'))
      },
    ],
  ]

  // Mode 1: opt-in `{ integrity: true }` catches tampering on deserialized ledgers directly.
  const chained = build({ integrity: true })
  assert.equal(chained.integrity.algorithm, 'sha256')
  assert.match(chained.integrity.headDigest, /^[0-9a-f]{64}$/)
  assert.equal(computeLedgerDigest(chained), chained.integrity.headDigest)
  const cleanCheck = verifyHistoryLedger(json(chained))
  assert.equal(cleanCheck.ok, true)
  assert.equal(cleanCheck.integrityOk, true)
  assert.equal(cleanCheck.digest, chained.integrity.headDigest)
  for (const [label, mutate] of tamperCases(chained)) {
    const bad = json(chained)
    mutate(bad)
    const res = verifyHistoryLedger(bad)
    assert.equal(res.ok, false, `integrity:true must catch ${label}`)
    assert.equal(res.integrityOk, false, `integrityOk must be false for ${label}`)
  }

  // Mode 2: external trusted `{ expectedDigest, expectedHead }` works on ANY ledger
  // (even when an attacker strips/rewrites `integrity` or on a plain ledger).
  const plain = build()
  const trustedDigest = computeLedgerDigest(plain)
  assert.match(trustedDigest, /^[0-9a-f]{64}$/)
  assert.equal(trustedDigest, chained.integrity.headDigest)
  assert.equal(verifyHistoryLedger(json(plain), { expectedDigest: trustedDigest, expectedHead: 4 }).ok, true)
  for (const [label, mutate] of tamperCases(plain)) {
    const bad = json(plain)
    mutate(bad)
    const res = verifyHistoryLedger(bad, { expectedDigest: trustedDigest, expectedHead: 4 })
    assert.equal(res.ok, false, `expectedDigest/expectedHead must catch ${label}`)
    assert.equal(res.integrityOk, false)
  }

  // Also verify pure-JS SHA-256 matches node:crypto on edge-case lengths and UTF-8.
  const { sha256Hex } = await import('../src/digest.js')
  for (const sample of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(128), 'héllo 🚀']) {
    assert.equal(sha256Hex(sample), createHash('sha256').update(sample, 'utf8').digest('hex'))
  }
  // Bad options rejected with fixed error.
  assert.throws(() => verifyHistoryLedger(plain, { unknown: 1 }), { message: 'invalid options' })
  assert.throws(() => verifyHistoryLedger(plain, { expectedDigest: 'not-hex' }), { message: 'invalid options' })
  assert.throws(() => verifyHistoryLedger(plain, { expectedHead: -1 }), { message: 'invalid options' })
})

test('EG-A1-04: computeLedgerDigest never returns an unchecked stored headDigest after adopting or appending to a tampered ledger', () => {
  let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]), { integrity: true })
  l = appendHistory(l, [ch(upd('page', '1', '2')), ch(upd('page', '2', '3'))])
  const trusted = computeLedgerDigest(l)

  // Case P5: tampered event, untouched integrity block, adopted via migrateHistoryLedger / appendHistory([],) / replayCorrections([],).
  const tamperedEvent = json(l)
  tamperedEvent.events[1].changes[0].to = '9'
  const expectedTamperedDigest = computeLedgerDigest(tamperedEvent)
  assert.notEqual(expectedTamperedDigest, trusted)
  for (const [label, adopted] of [
    ['migrateHistoryLedger', migrateHistoryLedger(json(tamperedEvent))],
    ['appendHistory(bad, [])', appendHistory(json(tamperedEvent), [])],
    ['replayCorrections(bad, [])', replayCorrections(json(tamperedEvent), []).ledger],
  ]) {
    assert.equal(computeLedgerDigest(adopted), expectedTamperedDigest, `${label}: must compute real digest`)
    assert.equal(
      computeLedgerDigest(adopted),
      computeLedgerDigest(json(adopted)),
      `${label}: digest must equal digest of its own JSON round trip`,
    )
    assert.notEqual(computeLedgerDigest(adopted), trusted, `${label}: tampered ledger must not match trusted digest`)
    assert.equal(verifyHistoryLedger(adopted).ok, false, `${label}: verifyHistoryLedger still catches tamper`)
  }

  // Case Q4: forged headDigest ('a'.repeat(64)) on no-op append AND non-empty append.
  const forged = json(l)
  forged.integrity.headDigest = 'a'.repeat(64)
  forged.integrity.eventDigests[1] = 'a'.repeat(64)
  const forgedNoop = appendHistory(json(forged), [])
  assert.notEqual(computeLedgerDigest(forgedNoop), 'a'.repeat(64))
  assert.equal(computeLedgerDigest(forgedNoop), computeLedgerDigest(json(forgedNoop)))
  assert.equal(computeLedgerDigest(forgedNoop), trusted)

  const forgedGrown = appendHistory(json(forged), [ch(upd('page', '3', '4'))])
  assert.equal(computeLedgerDigest(forgedGrown), computeLedgerDigest(json(forgedGrown)))
  assert.equal(verifyHistoryLedger(forgedGrown).ok, false)
})

test('EG-A1-06: key-order-independent comparison for observed and approved across replay and re-append', () => {
  const sortKeys = (x) =>
    Array.isArray(x)
      ? x.map(sortKeys)
      : x !== null && typeof x === 'object'
        ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])]))
        : x

  // 1. P2: stored ledger with sorted keys keeps `observed` and certifies ['a', 'b'].
  let l = createHistoryLedger(
    graph([alt('a', [], { evidence: 'observed' }), alt('b', [all('a')])], { complete: false }),
    { integrity: true },
  )
  l = appendHistory(l, [{ type: 'coverage', complete: false, evidence: [{ id: 'b', evidence: 'observed' }] }])
  const sorted = sortKeys(json(l))
  assert.deepEqual(reconstructAsOf(l, 1).impact.fresh, ['a', 'b'])
  assert.deepEqual(reconstructAsOf(sorted, 1).impact.fresh, ['a', 'b'])
  assert.equal(
    verifyHistoryLedger(sorted, { expectedDigest: computeLedgerDigest(l), expectedHead: 1 }).ok,
    true,
  )

  // 2. Stored ledger with explicit sorted-key `observed` (even if future default omits it) keeps `observed`.
  const explicitObserved = sortKeys({
    ...json(l),
    events: [
      {
        revision: 1,
        type: 'coverage',
        complete: false,
        evidence: [{ id: 'b', evidence: 'observed' }],
        observed: [
          {
            id: 'b',
            version: '1',
            generation: 0,
            groups: [{ mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
          },
        ],
      },
    ],
  })
  delete explicitObserved.integrity
  assert.deepEqual(reconstructAsOf(explicitObserved, 1).impact.fresh, ['a', 'b'])

  // 3. Re-appending stored `reverify` (with sorted-key `approved`) and `coverage` (with sorted-key `observed`) succeeds.
  const base2 = createHistoryLedger(
    graph([alt('a', [], { evidence: 'observed' }), alt('b', [all('a')])], { complete: false }),
  )
  const reappendedCov = appendHistory(base2, [
    sortKeys({
      type: 'coverage',
      complete: false,
      evidence: [{ id: 'b', evidence: 'observed' }],
      observed: [
        {
          id: 'b',
          version: '1',
          generation: 0,
          groups: [{ mode: 'all-of', inputs: [{ id: 'a', consumedVersion: '1' }] }],
        },
      ],
    }),
  ])
  assert.deepEqual(reconstructAsOf(reappendedCov, 1).impact.fresh, ['a', 'b'])

  const base3 = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]))
  const reappendedRev = appendHistory(base3, [
    ch(upd('page', '1', '2')),
    sortKeys({
      type: 'reverify',
      id: 'approval',
      approved: [{ id: 'page', consumedVersion: '2', consumedGeneration: 0 }],
    }),
  ])
  assert.deepEqual(reconstructAsOf(reappendedRev, 2).impact.fresh, ['page', 'approval'])
})

test('EG-A1-09: reverify and coverage stay O(1) in event size (no O(V*K) ledger bloat) and strictApprovals lapsing scales with input degree', async () => {
  // 1. 50 reverifies of an approval node over 500 inputs must not duplicate all 500 inputs per event.
  const V = 500
  const K = 50
  const nodes = Array.from({ length: V }, (_, i) => alt(`p${i}`))
  nodes.push(alt('approval', [all(...nodes.map((n) => n.id))]))
  let l = createHistoryLedger(graph(nodes))
  l = appendHistory(
    l,
    Array.from({ length: K }, () => ({ type: 'reverify', id: 'approval' })),
  )
  const reverifyBytes = JSON.stringify(l.events).length
  assert.ok(
    reverifyBytes < 20_000,
    `50 reverifies of 500-input approval took ${reverifyBytes} bytes (expected < 20,000 bytes, not O(V*K))`,
  )

  // 2. coverage marking the 500-input approval as observed must also stay compact.
  let lc = createHistoryLedger(graph(nodes, { complete: false }))
  lc = appendHistory(lc, [{ type: 'coverage', complete: false, evidence: [{ id: 'approval', evidence: 'observed' }] }])
  const covBytes = JSON.stringify(lc.events).length
  assert.ok(
    covBytes < 2_000,
    `coverage observed on 500-input approval took ${covBytes} bytes (expected < 2,000 bytes)`,
  )

  // 3. Correction safety still holds without bloating events: reverify and coverage derive from as-recorded state.
  let cs = createHistoryLedger(graph(nodes, { complete: false }))
  cs = appendHistory(cs, [
    ch(upd('p0', '1', '2')),
    { type: 'reverify', id: 'approval' },
    { type: 'coverage', complete: false, evidence: [{ id: 'p0', evidence: 'observed' }] },
  ])
  const c = replayCorrections(cs, [{ corrects: 1, replacement: ch(upd('p0', '1', '3')) }])
  const head = reconstructAsOf(c.ledger, 4)
  assert.equal(head.snapshot.nodes[V].groups[0].inputs[0].consumedVersion, '2')
  assert.equal(head.snapshot.nodes[0].evidence, undefined)
  assert.deepEqual(head.impact.fresh, [])

  // 4. strictApprovals with an approval node over all 500 nodes: update, revert, rewire, delete+restore, and loseVisibility stay exact,
  // and lapsing indexes edges by input rather than scanning all 500 edges per update.
  const { _lifecycleStats } = await import('../src/lifecycle.js')
  let sl = createHistoryLedger(graph(nodes), { strictApprovals: true })
  const batch50 = []
  for (let i = 1; i <= 50; i++) batch50.push(ch(upd('p0', String(i), String(i + 1))))
  _lifecycleStats.lapseEdgeVisits = 0
  sl = appendHistory(sl, batch50)
  // p0 has only 1 incoming edge (from approval); 50 updates should visit ~50 edges, not 50 * 500 = 25,000.
  assert.ok(
    _lifecycleStats.lapseEdgeVisits <= 100,
    `expected O(degree) lapse edge visits, got ${_lifecycleStats.lapseEdgeVisits}`,
  )
  sl = appendHistory(sl, [ch(upd('p0', '51', '1'))])
  assert.equal(reconstructAsOf(sl, 51).impact.approvalInvalidated.includes('approval'), true)
  sl = appendHistory(sl, [{ type: 'reverify', id: 'approval' }])
  assert.equal(reconstructAsOf(sl, 52).impact.fresh.includes('approval'), true)
})

test('EG-OPUS-05: preserveConfirmedAbsences carries confirmed removals across coverage complete:false', () => {
  const base = graph([
    alt('gone'),
    alt('dark'),
    alt('c', [all('gone')], { evidence: 'observed' }),
  ])
  let l = createHistoryLedger(base)
  l = appendHistory(l, [ch(del('gone'))])
  assert.deepEqual(reconstructAsOf(l, 1).impact.provenInvalid, ['gone', 'c'])

  // Turning coverage incomplete with preserveConfirmedAbsences: true keeps `gone` confirmed.
  const preserved = appendHistory(l, [
    { type: 'coverage', complete: false, preserveConfirmedAbsences: true },
    ch(lose('dark')),
  ])
  const pt = reconstructAsOf(preserved, 3)
  assert.equal(pt.snapshot.nodes[0].evidence, 'confirmedAbsent')
  assert.deepEqual(pt.impact.provenInvalid, ['gone', 'c'])
  assert.equal(evaluateAlternatives(pt.snapshot).tombstones[0].confirmed, true)

  // Explicit withdrawal in the same coverage event overrides preserveConfirmedAbsences.
  const withdrawn = appendHistory(l, [
    {
      type: 'coverage',
      complete: false,
      preserveConfirmedAbsences: true,
      evidence: [{ id: 'gone', evidence: null }],
    },
  ])
  assert.equal(reconstructAsOf(withdrawn, 2).snapshot.nodes[0].evidence, undefined)
  assert.deepEqual(reconstructAsOf(withdrawn, 2).impact.provenInvalid, [])

  // On an already-incomplete manifest, preserveConfirmedAbsences never promotes an unconfirmed tombstone.
  let inc = createHistoryLedger(graph([tomb('unconf', { formerGroups: [] }), alt('d', [all('unconf')], { evidence: 'observed' })], { complete: false }))
  inc = appendHistory(inc, [{ type: 'coverage', complete: false, preserveConfirmedAbsences: true }])
  assert.equal(reconstructAsOf(inc, 1).snapshot.nodes[0].evidence, undefined)
  assert.deepEqual(reconstructAsOf(inc, 1).impact.provenInvalid, [])

  // Host recipe: putting evidence: 'confirmedAbsent' on delete under complete: true also survives plain coverage:false.
  let recipe = createHistoryLedger(base)
  recipe = appendHistory(recipe, [
    ch(del('gone', '1', { evidence: 'confirmedAbsent' })),
    { type: 'coverage', complete: false },
  ])
  assert.deepEqual(reconstructAsOf(recipe, 2).impact.provenInvalid, ['gone', 'c'])

  // Bad preserveConfirmedAbsences rejected.
  assert.throws(
    () => appendHistory(l, [{ type: 'coverage', complete: false, preserveConfirmedAbsences: 'yes' }]),
    { message: 'invalid event' },
  )
})

test('EG-OPUS-06b: coverage evidence:null withdraws observed from a live node and ends freshness', () => {
  const base = graph(
    [
      alt('a', [], { evidence: 'observed' }),
      alt('b', [all('a')], { evidence: 'observed' }),
    ],
    { complete: false },
  )
  let l = createHistoryLedger(base)
  assert.deepEqual(reconstructAsOf(l, 0).impact.fresh, ['a', 'b'])
  l = appendHistory(l, [{ type: 'coverage', complete: false, evidence: [{ id: 'a', evidence: null }] }])
  const pt = reconstructAsOf(l, 1)
  assert.equal(pt.snapshot.nodes[0].evidence, undefined)
  assert.deepEqual(pt.impact.fresh, [])
})

test('EG-R1-04 / EG-OPUS-07: 2,000-node / 5,000-event appends reuse pinned head and verified prefix cache across evicted cache, deserialized ledger, and ledger-file', async () => {
  const { _replayStats } = await import('../src/history.js')
  const countJsonParses = async (fn) => {
    const orig = JSON.parse
    let count = 0
    JSON.parse = function (...args) {
      const parsed = orig.apply(this, args)
      if (parsed !== null && typeof parsed === 'object' && (parsed.kind === 'baseline' || parsed.kind === 'commit')) {
        count++
      }
      return parsed
    }
    try {
      const value = await fn()
      return { count, value }
    } finally {
      JSON.parse = orig
    }
  }

  const N = 2000
  const E = 5000
  const nodes = [alt('p0'), alt('p1')]
  for (let i = 2; i < N; i++) {
    nodes.push(alt(`n${i}`, [all(i % 2 === 0 ? 'p0' : 'p1')]))
  }
  const base = graph(nodes)
  const seedEvents = []
  let v0 = 1
  for (let i = 0; i < E; i++) {
    const nextV = v0 + 1
    seedEvents.push(ch(upd('p0', String(v0), String(nextV))))
    v0 = nextV
  }
  const ledger = appendHistory(createHistoryLedger(base), seedEvents)
  const nextEv = () => {
    const nextV = v0 + 1
    const ev = ch(upd('p0', String(v0), String(nextV)))
    v0 = nextV
    return ev
  }

  // 1. After reading 20 distinct historical revisions (rotating the 16-slot cache),
  // appending to head must reuse the pinned head snapshot (0 prior events replayed).
  for (let r = 100; r <= 2000; r += 100) reconstructAsOf(ledger, r)
  const evAfterEvict = nextEv()
  _replayStats.eventsReplayed = 0
  const afterEvict = appendHistory(ledger, [evAfterEvict])
  assert.equal(afterEvict.events.length, E + 1)
  assert.equal(_replayStats.eventsReplayed, 0, 'pinned head snapshot must avoid replaying prior events after cache eviction')

  // 2. Appending to a deserialized JSON ledger skips writing intermediate checkpoints.
  const serialized = JSON.stringify(afterEvict)
  const parsed = JSON.parse(serialized)
  const evDeser = nextEv()
  _replayStats.checkpointsStored = 0
  const afterDeser = appendHistory(parsed, [evDeser])
  assert.equal(afterDeser.events.length, E + 2)
  assert.equal(_replayStats.checkpointsStored, 0, 'deserialized append must not serialize wasted intermediate checkpoints')

  // 3. ledger-file handle.append on a 2k-node / 5k-event file uses the verified
  // prefix cache (0 records parsed on warm hit, 1 record parsed on external delta),
  // and still catches external bit-flips immediately.
  const dir = mkdtempSync(join(tmpdir(), 'eg-r1-04-'))
  try {
    const filePath = join(dir, 'perf.eglf')
    const h1 = await createLedgerFile(filePath, base)
    await h1.append(seedEvents, { expectedSequence: 0, commitId: 'seed' })
    let seq = 1
    let lfV = E + 1
    for (let k = 0; k < 3; k++) {
      const ev = ch(upd('p0', String(lfV), String(lfV + 1)))
      lfV++
      const { count, value: res } = await countJsonParses(() =>
        h1.append([ev], { expectedSequence: seq, commitId: `c-${k}` }),
      )
      assert.equal(res.committed, true)
      assert.equal(count, 0, `warm ledger-file append #${k} must reuse verified prefix cache (0 records parsed)`)
      seq = res.headSequence
    }

    // External concurrent append via a second handle is seen incrementally by h1 (only 1 new record parsed).
    const h2 = await openLedgerFile(filePath)
    const extEv = ch(upd('p0', String(lfV), String(lfV + 1)))
    lfV++
    await h2.append([extEv], { expectedSequence: seq, commitId: 'ext-1' })
    seq++
    const followEv = ch(upd('p0', String(lfV), String(lfV + 1)))
    lfV++
    const { count: deltaParses, value: resAfterExt } = await countJsonParses(() =>
      h1.append([followEv], { expectedSequence: seq, commitId: 'after-ext' }),
    )
    assert.equal(deltaParses, 1, 'incremental delta scan must parse only the 1 externally appended record')
    assert.equal(resAfterExt.headSequence, seq + 1)
    assert.equal(reconstructAsOf(resAfterExt.ledger, resAfterExt.headRevision).snapshot.nodes[0].version, String(lfV))

    // External bit-flip inside record 0 is still caught immediately by h1.
    const raw = readFileSync(filePath)
    raw[40] ^= 0xff
    writeFileSync(filePath, raw)
    await assert.rejects(
      () => h1.append([ch(upd('p0', String(lfV), String(lfV + 1)))], { expectedSequence: seq + 1 }),
      { message: 'corrupt ledger file' },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('EG-A1-05: integrity block alone detects accidental damage only; tail drop and stripped integrity require expectedDigest and expectedHead', () => {
  let l = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]), { integrity: true })
  l = appendHistory(l, [ch(upd('page', '1', '2')), ch(upd('page', '2', '3'))])
  const trustedDigest = computeLedgerDigest(l)
  const trustedHead = l.events.length

  // Documented limit 1: popping the last event together with its eventDigest and resetting headDigest
  // passes self-consistency without external expectations, and is caught with expectedDigest/expectedHead.
  const truncated = json(l)
  truncated.events.pop()
  truncated.integrity.eventDigests.pop()
  truncated.integrity.headDigest = truncated.integrity.eventDigests.at(-1)
  assert.deepEqual(verifyHistoryLedger(truncated).ok, true)
  assert.deepEqual(verifyHistoryLedger(truncated).integrityOk, true)
  const checkTrunc = verifyHistoryLedger(truncated, { expectedDigest: trustedDigest, expectedHead: trustedHead })
  assert.equal(checkTrunc.ok, false)
  assert.equal(checkTrunc.integrityOk, false)

  // Documented limit 2: popping the last event and deleting the integrity block
  // passes without external expectations, and is caught with expectedDigest/expectedHead.
  const stripped = json(l)
  stripped.events.pop()
  delete stripped.integrity
  assert.equal(verifyHistoryLedger(stripped).ok, true)
  const checkStrip = verifyHistoryLedger(stripped, { expectedDigest: trustedDigest, expectedHead: trustedHead })
  assert.equal(checkStrip.ok, false)
  assert.equal(checkStrip.integrityOk, false)
})

test('EG-A1-07: single-group changed node with satisfied any-of group and stale alternative reports proposedChange without staleEdge in reasons', () => {
  const g = graph([
    alt('n0'),
    alt('n1', [], { version: '2' }),
    alt('n2', [any(edge('n1', '1'), edge('n0', '1'))], { version: '2' }),
  ])
  const res = evaluateAlternatives(g, [upd('n2', '2', '3')])
  assert.equal(res.staleEdges.length, 1)
  assert.equal(res.staleEdges[0].from, 'n1')
  const n2 = res.affected.find((a) => a.id === 'n2')
  assert.deepEqual(n2.reasons, ['proposedChange'])
  assert.deepEqual(n2.unsatisfiedGroups, [])
  assert.equal(n2.via, null)
  assert.equal(n2.origin, null)
})

test('EG-A1-08: direct regression and countable cache tests covering every 0.4 behavior', async () => {
  const { _cacheInfo, _replayStats } = await import('../src/history.js')

  // 1. regainVisibility at another version lapses under strictApprovals (starting from unknown version).
  {
    const base = graph(
      [alt('page', [], { version: null }), alt('approval', [all(edge('page', '1'))])],
      { complete: false, strictApprovals: true },
    )
    const afterRegain = applyChanges(base, [regain('page', '2')])
    assert.equal(afterRegain.nodes[1].groups[0].inputs[0].lapsed, true)
    const ev = evaluateAlternatives({ ...afterRegain, complete: true })
    assert.equal(ev.staleEdges[0].lapsed, true)
    assert.equal(ev.affected[0].approvalInvalidated, true)
  }

  // 2. Versioned shape lapses through applyChanges (update, loseVisibility, regainVisibility).
  {
    let s = graph([ver('page'), ver('approval', ['page'])], { strictApprovals: true })
    s = applyChanges(s, [upd('page', '1', '2')])
    s = applyChanges(s, [upd('page', '2', '1')])
    const res = validateSnapshot(s)
    assert.equal(res.staleEdges[0].lapsed, true)
    assert.equal(res.affected[0].approvalInvalidated, true)

    let s2 = graph([ver('page', [], { version: null }), ver('approval', [edge('page', '1')])], {
      complete: false,
      strictApprovals: true,
    })
    s2 = applyChanges(s2, [regain('page', '2')])
    assert.equal(s2.nodes[1].inputs[0].lapsed, true)
  }

  // 3. Recorded reverify clears `lapsed: true` in applyRecordedReverifyInPlace (both explicit approved and derived after correction).
  {
    let l = createHistoryLedger(graph([alt('page'), alt('other'), alt('approval', [all('page')])]), {
      strictApprovals: true,
    })
    l = appendHistory(l, [
      ch(upd('other', '1', '2')),
      ch(upd('page', '1', '2')),
      { type: 'reverify', id: 'approval', approved: [{ id: 'page', consumedVersion: '2', consumedGeneration: 0 }] },
    ])
    // Explicit recorded `approved` on replay from deserialized JSON clears lapsed.
    const r3 = reconstructAsOf(json(l), 3)
    assert.deepEqual(r3.impact.fresh, ['page', 'other', 'approval'])
    assert.equal(r3.snapshot.nodes[2].groups[0].inputs[0].lapsed, undefined)
    // Derived `approved` after an unrelated correction also clears lapsed.
    const stripped = json(l)
    delete stripped.events[2].approved
    const c = appendHistory(stripped, [{ type: 'correction', corrects: 1, replacement: null }])
    const r4 = reconstructAsOf(c, 4)
    assert.deepEqual(r4.impact.fresh, ['page', 'other', 'approval'])
    assert.equal(r4.snapshot.nodes[2].groups[0].inputs[0].lapsed, undefined)
  }

  // 4. Replacement reverify inside a correction locks in what it approved at that correction's timeline.
  {
    let l = createHistoryLedger(graph([alt('page'), alt('other'), alt('approval', [all('page')])]))
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      ch(upd('other', '1', '2')),
      { type: 'correction', corrects: 2, replacement: { type: 'reverify', id: 'approval' } },
    ])
    assert.deepEqual(reconstructAsOf(l, 3).impact.fresh, ['page', 'other', 'approval'])
    const l2 = appendHistory(l, [{ type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) }])
    const p4 = reconstructAsOf(l2, 4)
    assert.equal(p4.snapshot.nodes[2].groups[0].inputs[0].consumedVersion, '2')
    assert.deepEqual(p4.impact.fresh, ['page', 'other'])
    assert.deepEqual(p4.impact.possibleImpact, ['approval'])
  }

  // 5. `observed` drops when ONLY version changes (same generation, same groups).
  {
    let l = createHistoryLedger(graph([alt('page')], { complete: false }))
    l = appendHistory(l, [
      ch(upd('page', '1', '2')),
      { type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] },
    ])
    assert.deepEqual(reconstructAsOf(l, 2).impact.fresh, ['page'])
    const c = replayCorrections(l, [{ corrects: 1, replacement: ch(upd('page', '1', '3')) }])
    const p3 = reconstructAsOf(c.ledger, 3)
    assert.equal(p3.snapshot.nodes[0].version, '3')
    assert.equal(p3.snapshot.nodes[0].evidence, undefined)
    assert.deepEqual(p3.impact.fresh, [])
  }

  // 6. `observed` drops when ONLY generation changes (same version '1', same groups []).
  {
    let l = createHistoryLedger(graph([alt('page'), alt('other')], { complete: false }))
    l = appendHistory(l, [
      { type: 'rewire', id: 'other', groups: [] },
      ch(del('page', '1', { evidence: 'confirmedAbsent' })),
      ch(restore('page', '1')),
      { type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] },
    ])
    assert.equal(reconstructAsOf(l, 4).snapshot.nodes[0].generation, 1)
    assert.deepEqual(reconstructAsOf(l, 4).impact.fresh, ['page'])
    // Correct r1 so `other` claims consumedGeneration 5 on `page`; restore now produces generation 6 with same v1 and groups [].
    const c = replayCorrections(l, [
      { corrects: 1, replacement: { type: 'rewire', id: 'other', groups: [all(edge('page', '1', { consumedGeneration: 5 }))] } },
    ])
    const p5 = reconstructAsOf(c.ledger, 5)
    assert.equal(p5.snapshot.nodes[0].version, '1')
    assert.equal(p5.snapshot.nodes[0].generation, 6)
    assert.equal(p5.snapshot.nodes[0].evidence, undefined)
    assert.deepEqual(p5.impact.fresh, [])
  }

  // 7. Unrecorded / legacy `observed` is dropped when correction changes node state OR when derivation fails.
  {
    const base = createHistoryLedger(graph([alt('page')], { complete: false }))
    const crafted = json(base)
    crafted.events = [
      { revision: 1, type: 'change', changes: [upd('page', '99', '2')] },
      { revision: 2, type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] },
      { revision: 3, type: 'correction', corrects: 1, replacement: null },
    ]
    const p3 = reconstructAsOf(crafted, 3)
    assert.equal(p3.snapshot.nodes[0].evidence, undefined)
    assert.deepEqual(p3.impact.fresh, [])
  }

  // 8. compareHistoryPoints never reports a still-lapsed approval as approvalReverified.
  {
    let l = createHistoryLedger(
      graph([alt('page'), alt('mirror'), alt('approval', [any('page', 'mirror')])]),
      { strictApprovals: true },
    )
    l = appendHistory(l, [
      ch(upd('page', '1', '2'), upd('mirror', '1', '2')),
      { type: 'reverify', id: 'approval', inputs: ['mirror'] },
    ])
    // At r1 approval is invalidated on both page and mirror; at r2 mirror preserves approval,
    // so approval leaves approvalInvalidated even though `page` is STILL lapsed.
    const cmp = compareHistoryPoints(l, 1, 2)
    assert.deepEqual(cmp.impact.approvalReverified, [])
    assert.deepEqual(cmp.impact.approvalEvidenceRemoved, ['approval'])
  }

  // 9. Stored `approved` naming an input outside `event.inputs` is rejected as `invalid ledger`.
  {
    const base = createHistoryLedger(graph([alt('a'), alt('b'), alt('c', [all('a', 'b')])]))
    const bad = json(base)
    bad.events = [
      {
        revision: 1,
        type: 'reverify',
        id: 'c',
        inputs: ['a'],
        approved: [{ id: 'b', consumedVersion: '1', consumedGeneration: 0 }],
      },
    ]
    assert.throws(() => reconstructAsOf(bad, 1), { message: 'invalid ledger' })
  }

  // 10. Tampering only `integrity.eventDigests[0]` while keeping baselineDigest and headDigest intact is caught.
  {
    let l = createHistoryLedger(graph([alt('page')]), { integrity: true })
    l = appendHistory(l, [ch(upd('page', '1', '2')), ch(upd('page', '2', '3'))])
    const bad = json(l)
    bad.integrity.eventDigests[0] = '0'.repeat(64)
    const res = verifyHistoryLedger(bad)
    assert.equal(res.ok, false)
    assert.equal(res.integrityOk, false)
  }

  // 11. Phase A2: a changed node with a direct dangling reference on a complete manifest gets danglingReference origin.
  {
    const g = graph([alt('X', [all('MISSING')])], { danglingReferences: 'report' })
    const res = evaluateAlternatives(g, [upd('X', '1', '2')])
    assert.equal(res.affected[0].provenInvalid, true)
    assert.deepEqual(res.affected[0].origin, { kind: 'danglingReference', from: 'MISSING' })
  }

  // 12. Countable checkpoint cache checks: skipped intermediate checkpoints and MAX_CACHED_CHECKPOINTS = 16 bound.
  {
    let l = createHistoryLedger(graph([alt('p')]), { checkpointInterval: 10 })
    const evs = []
    for (let i = 1; i <= 300; i++) evs.push(ch(upd('p', String(i), String(i + 1))))
    l = appendHistory(l, evs)
    // Deserialized replay to rev 300 stores at most 16 checkpoints (skips earlier wasted ones).
    const parsed = json(l)
    _replayStats.checkpointsStored = 0
    reconstructAsOf(parsed, 300)
    assert.ok(_replayStats.checkpointsStored <= 16, `stored ${_replayStats.checkpointsStored} checkpoints (expected <= 16)`)
    // Appending across 25 checkpoint boundaries keeps cache bounded at <= 16.
    let g = createHistoryLedger(graph([alt('p')]), { checkpointInterval: 1 })
    for (let i = 1; i <= 25; i++) {
      g = appendHistory(g, [ch(upd('p', String(i), String(i + 1)))])
    }
    assert.ok(_cacheInfo(g).checkpointCount <= 16, `checkpointCount=${_cacheInfo(g).checkpointCount} exceeded 16`)
  }

  // 13. Countable ledger-file prefix cache checks: warm load (0 parses), cold verify (all records parsed), and inode replacement.
  {
    const dir = mkdtempSync(join(tmpdir(), 'eg-a1-08-lf-'))
    try {
      const f1 = join(dir, 'one.eglf')
      const f2 = join(dir, 'two.eglf')
      const h = await createLedgerFile(f1, graph([alt('p')]))
      for (let i = 1; i <= 10; i++) {
        await h.append([ch(upd('p', String(i), String(i + 1)))], { expectedSequence: i - 1 })
      }
      const origParse = JSON.parse
      let parses = 0
      JSON.parse = function (...args) {
        const parsed = origParse.apply(this, args)
        if (parsed !== null && typeof parsed === 'object' && (parsed.kind === 'baseline' || parsed.kind === 'commit')) {
          parses++
        }
        return parsed
      }
      try {
        // Warm load hits verified prefix cache: 0 records parsed.
        parses = 0
        const warm = await h.load()
        assert.equal(warm.sequence, 10)
        assert.equal(parses, 0, 'warm load must parse 0 records')
        // Explicit verify() bypasses cache and scans all 11 records (baseline + 10 commits).
        parses = 0
        const v = await h.verify()
        assert.equal(v.ok, true)
        assert.equal(parses, 11, `verify() must bypass prefix cache and parse all 11 records (got ${parses})`)
        // Replacing the file with an identical-byte copy at a new inode invalidates the handle cache.
        copyFileSync(f1, f2)
        renameSync(f2, f1)
        parses = 0
        const afterInodeSwap = await h.load()
        assert.equal(afterInodeSwap.sequence, 10)
        assert.equal(parses, 11, `new inode with identical bytes must bypass prefix cache (got ${parses})`)
      } finally {
        JSON.parse = origParse
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('EG-R1-08: demo/preview preserves exact whitespace node IDs and problemOf matches perform on dangling formerGroups restore', () => {
  // 1. Node ID with leading/trailing spaces can be referenced in addGroup and addInput.
  const spaceSnap = graph([
    alt(' page-1 '),
    alt(' page-2 '),
    alt('report', []),
  ])
  const session = createSessionFromText(JSON.stringify(spaceSnap))
  let pv = createPreview(session, {})
  const gRes = applyEdit(pv, { type: 'addGroup', id: 'report', mode: 'all-of', input: ' page-1 ' })
  assert.equal(gRes.problem, null, 'addGroup must match exact declared whitespace node id')
  pv = gRes.preview
  const iRes = applyEdit(pv, { type: 'addInput', id: 'report', group: 0, input: ' page-2 ' })
  assert.equal(iRes.problem, null, 'addInput must match exact declared whitespace node id')

  // 2. Restoring a tombstone whose formerGroups references an undeclared node on
  // danglingReferences: 'reject' must be refused by problemOf just as perform refuses it.
  const danglingFormerSnap = graph([
    tomb('gone', {
      deletedFromVersion: '1',
      groups: [],
      formerGroups: [all('missing-src')],
    }),
  ])
  const cmd = { type: 'return', id: 'gone', kind: 'restore', to: '1' }
  const problem = problemOf(danglingFormerSnap, cmd)
  assert.notEqual(problem, null, 'problemOf must report missing formerGroups dependency before perform throws')
  assert.throws(() => perform(danglingFormerSnap, cmd), { message: 'unresolved edge' })
})

test('EG-A2-01: interleaved reverify/coverage and corrections memoize derived values without exponential replay', async () => {
  const { _replayStats } = await import('../src/history.js')
  const K = 30
  let ledger = createHistoryLedger(
    graph([alt('page'), alt('other'), alt('approval', [all('page')])]),
  )
  ledger = appendHistory(ledger, [ch(upd('other', '1', '2'))])

  // 1. Kept ledger: 30 interleaved (update, reverify, correction) rounds.
  // Checking each round bounds `_replayStats.eventsReplayed` linearly per append
  // instead of growing 2^K (and fails fast on an unmemoized replay).
  let v = 1
  for (let k = 1; k <= K; k++) {
    ledger = appendHistory(ledger, [ch(upd('page', String(v), String(++v))), { type: 'reverify', id: 'approval' }])
    _replayStats.eventsReplayed = 0
    ledger = appendHistory(ledger, [
      { type: 'correction', corrects: 1, replacement: ch(upd('other', '1', `c${k}`)) },
    ])
    const maxPerAppend = 10 * ledger.events.length
    assert.ok(
      _replayStats.eventsReplayed <= maxPerAppend,
      `round ${k} (${ledger.events.length} events): replayed ${_replayStats.eventsReplayed} events (expected <= ${maxPerAppend})`,
    )
  }

  // Every stored reverify stays compact (no `approved` field), matching 0.3 stored ledgers.
  const reverifyEvents = ledger.events.filter((e) => e.type === 'reverify')
  assert.equal(reverifyEvents.length, K)
  for (const ev of reverifyEvents) assert.equal('approved' in ev, false)

  // Kept ledger corrected read reuses derived values (at most one pass).
  const head = ledger.events.length
  _replayStats.eventsReplayed = 0
  const keptPrev = reconstructAsOf(ledger, head - 1, { knownAt: head })
  assert.deepEqual(keptPrev.impact.fresh, ['page', 'other', 'approval'])
  assert.ok(
    _replayStats.eventsReplayed <= head,
    `kept corrected read replayed ${_replayStats.eventsReplayed} events (expected <= ${head})`,
  )

  // 2. Cold deserialized JSON ledger without `approved` (same wire format as 0.3).
  const parsed = json(ledger)
  _replayStats.eventsReplayed = 0
  const coldHead = reconstructAsOf(parsed, head)
  assert.deepEqual(coldHead.impact.fresh, ['page', 'other', 'approval'])
  assert.ok(
    _replayStats.eventsReplayed <= 3000,
    `cold JSON read of ${K} corrections replayed ${_replayStats.eventsReplayed} events (expected <= 3000)`,
  )

  // Uncached verification (`verifyHistoryLedger`) stays O(R^2) via one call-local scratch memo.
  _replayStats.eventsReplayed = 0
  const verified = verifyHistoryLedger(json(ledger))
  assert.equal(verified.ok, true)
  const maxVerifyReplays = 3 * head * head
  assert.ok(
    _replayStats.eventsReplayed <= maxVerifyReplays,
    `verifyHistoryLedger of ${K} corrections replayed ${_replayStats.eventsReplayed} events (expected <= ${maxVerifyReplays})`,
  )

  // 3. Interleaved `coverage` (`observed`) + corrections also memoize without blowup.
  let covLedger = createHistoryLedger(
    graph([alt('page'), alt('other')], { complete: false }),
  )
  covLedger = appendHistory(covLedger, [ch(upd('other', '1', '2'))])
  let cv = 1
  for (let k = 1; k <= K; k++) {
    covLedger = appendHistory(covLedger, [
      ch(upd('page', String(cv), String(++cv))),
      { type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] },
    ])
    _replayStats.eventsReplayed = 0
    covLedger = appendHistory(covLedger, [
      { type: 'correction', corrects: 1, replacement: ch(upd('other', '1', `c${k}`)) },
    ])
    const maxPerAppend = 10 * covLedger.events.length
    assert.ok(
      _replayStats.eventsReplayed <= maxPerAppend,
      `coverage round ${k}: replayed ${_replayStats.eventsReplayed} events (expected <= ${maxPerAppend})`,
    )
  }
  _replayStats.eventsReplayed = 0
  const coldCov = reconstructAsOf(json(covLedger), covLedger.events.length)
  assert.deepEqual(coldCov.impact.fresh, ['page'])
  assert.ok(
    _replayStats.eventsReplayed <= 3000,
    `cold coverage JSON read replayed ${_replayStats.eventsReplayed} events (expected <= 3000)`,
  )

  // 4. Through open-evidence-graph/ledger-file: append 30 interleaved commits and reopen.
  const dir = mkdtempSync(join(tmpdir(), 'eg-a2-01-'))
  try {
    const filePath = join(dir, 'interleaved.eglf')
    const handle = await createLedgerFile(
      filePath,
      graph([alt('page'), alt('other'), alt('approval', [all('page')])]),
    )
    await handle.append([ch(upd('other', '1', '2'))], { expectedSequence: 0 })
    let fv = 1
    let seq = 1
    for (let k = 1; k <= K; k++) {
      _replayStats.eventsReplayed = 0
      await handle.append(
        [
          ch(upd('page', String(fv), String(++fv))),
          { type: 'reverify', id: 'approval' },
          { type: 'correction', corrects: 1, replacement: ch(upd('other', '1', `c${k}`)) },
        ],
        { expectedSequence: seq++ },
      )
      const maxPerCommit = 10 * (3 * k + 1)
      assert.ok(
        _replayStats.eventsReplayed <= maxPerCommit,
        `ledger-file commit ${k} replayed ${_replayStats.eventsReplayed} events (expected <= ${maxPerCommit})`,
      )
    }
    _replayStats.eventsReplayed = 0
    const reopened = await openLedgerFile(filePath)
    const loaded = await reopened.load()
    assert.equal(loaded.sequence, K + 1)
    assert.ok(
      _replayStats.eventsReplayed <= 10_000,
      `openLedgerFile of ${K} interleaved commits replayed ${_replayStats.eventsReplayed} events (expected <= 10000)`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('EG-A2-02: strictApprovals indexes edges added by declare and rewire within one replay batch (both shapes)', () => {
  for (const shape of ['alternatives', 'versioned']) {
    const mkNode = (id, withDep) =>
      shape === 'alternatives'
        ? alt(id, withDep ? [all('page')] : [])
        : ver(id, withDep ? [edge('page')] : [])
    const rewireEv =
      shape === 'alternatives'
        ? { type: 'rewire', id: 'approval', groups: [all('page')] }
        : { type: 'rewire', id: 'approval', inputs: [edge('page')] }
    const cases = [
      ['declare', [mkNode('page', false), mkNode('x', false)], { type: 'declare', nodes: [mkNode('approval', true)] }],
      ['rewire', [mkNode('page', false), mkNode('x', false), mkNode('approval', false)], rewireEv],
    ]
    for (const [kind, baseNodes, addDepEvent] of cases) {
      const base = createHistoryLedger(graph(baseNodes), { shape, strictApprovals: true })
      // Event 1 lazily builds `ws.edgesByInput`; event 2 adds the edge via declare/rewire;
      // events 3 & 4 revert `page` 1 -> 2 -> 1 in the same replay batch.
      const ledger = appendHistory(base, [
        ch(upd('x', '1', '2')),
        addDepEvent,
        ch(upd('page', '1', '2')),
        ch(upd('page', '2', '1')),
      ])
      for (const [label, candidate] of [
        ['kept', ledger],
        ['json', json(ledger)],
      ]) {
        const pt = reconstructAsOf(candidate, 4)
        assert.ok(
          pt.impact.affected.includes('approval'),
          `${shape}/${kind}/${label}: approval must stay affected after 1->2->1 reversion`,
        )
        assert.ok(
          pt.impact.approvalInvalidated.includes('approval'),
          `${shape}/${kind}/${label}: approval must carry approvalInvalidated`,
        )
        const appNode = pt.snapshot.nodes.find((n) => n.id === 'approval')
        const pageEdge =
          shape === 'alternatives' ? appNode.groups[0].inputs[0] : appNode.inputs[0]
        assert.equal(pageEdge.lapsed, true, `${shape}/${kind}/${label}: edge to page must be lapsed`)
        if (shape === 'alternatives') {
          assert.deepEqual(pt.impact.fresh, ['page', 'x'])
        } else {
          const vRes = validateSnapshot(pt.snapshot, [])
          const appEntry = vRes.affected.find((a) => a.id === 'approval')
          assert.ok(appEntry !== undefined && appEntry.approvalInvalidated === true)
        }
      }
    }
  }
})

test('EG-A2-02: replacement reverify derives at its correction sourceKnownAt and memoizes per (revision, sourceKnownAt)', () => {
  // 1. Replacement reverify at rev 2 created by correction at rev 4 after rev 3 corrected rev 1,
  // followed by a later correction of rev 1 at rev 5 back to '2'.
  // At knownAt=4, rev 2 approved p@3 (NOT p@2 from viewOf(L, 2)).
  let repLedger = createHistoryLedger(graph([alt('p'), alt('q'), alt('app', [all('p')])]))
  repLedger = appendHistory(repLedger, [
    ch(upd('p', '1', '2')), // rev 1
    ch(upd('q', '1', '2')), // rev 2
    { type: 'correction', corrects: 1, replacement: ch(upd('p', '1', '3')) }, // rev 3
    { type: 'correction', corrects: 2, replacement: { type: 'reverify', id: 'app' } }, // rev 4 (approves p@3)
    { type: 'correction', corrects: 1, replacement: ch(upd('p', '1', '2')) }, // rev 5
  ])
  for (const [label, candidate] of [
    ['kept', repLedger],
    ['json', json(repLedger)],
  ]) {
    for (const targetRev of [2, 5]) {
      const pt = reconstructAsOf(candidate, targetRev, { knownAt: 5 })
      const pNode = pt.snapshot.nodes.find((n) => n.id === 'p')
      const appNode = pt.snapshot.nodes.find((n) => n.id === 'app')
      assert.equal(pNode.version, '2', `${label}/rev ${targetRev}: p must be '2'`)
      assert.equal(
        appNode.groups[0].inputs[0].consumedVersion,
        '3',
        `${label}/rev ${targetRev}: replacement reverify must derive p@3 at sourceKnownAt=4, not p@2 at revision=2`,
      )
      assert.deepEqual(pt.impact.fresh, ['p', 'q'], `${label}/rev ${targetRev}: app must not get false clearance`)
    }
  }
  assert.equal(verifyHistoryLedger(repLedger).ok, true)

  // 2. Same revision (rev 2) read under two different sourceKnownAt values (2 and 4)
  // on ONE kept ledger in both orders. If the derived memo key omits sourceKnownAt,
  // the second read reuses the first read's derived approval and falsely clears `app`.
  let keyLedger = createHistoryLedger(graph([alt('p'), alt('app', [all('p')])]))
  keyLedger = appendHistory(keyLedger, [
    ch(upd('p', '1', '2')), // rev 1
    { type: 'reverify', id: 'app' }, // rev 2 (sourceKnownAt=2 -> approves p@2)
    { type: 'correction', corrects: 1, replacement: ch(upd('p', '1', '3')) }, // rev 3
    { type: 'correction', corrects: 2, replacement: { type: 'reverify', id: 'app' } }, // rev 4 (sourceKnownAt=4 -> approves p@3)
    { type: 'correction', corrects: 1, replacement: ch(upd('p', '1', '2')) }, // rev 5
  ])

  const checkBothViews = (candidate, order, label) => {
    const readView = (knownAt) => reconstructAsOf(candidate, 2, { knownAt })
    const results = new Map()
    for (const k of order) results.set(k, readView(k))

    const at3 = results.get(3)
    assert.equal(at3.snapshot.nodes.find((n) => n.id === 'p').version, '3', `${label} knownAt=3 p`)
    assert.equal(
      at3.snapshot.nodes.find((n) => n.id === 'app').groups[0].inputs[0].consumedVersion,
      '2',
      `${label} knownAt=3: rev 2 at sourceKnownAt=2 must keep consumedVersion '2'`,
    )
    assert.deepEqual(at3.impact.fresh, ['p'], `${label} knownAt=3: app must be stale`)

    const at5 = results.get(5)
    assert.equal(at5.snapshot.nodes.find((n) => n.id === 'p').version, '2', `${label} knownAt=5 p`)
    assert.equal(
      at5.snapshot.nodes.find((n) => n.id === 'app').groups[0].inputs[0].consumedVersion,
      '3',
      `${label} knownAt=5: rev 2 at sourceKnownAt=4 must keep consumedVersion '3'`,
    )
    assert.deepEqual(at5.impact.fresh, ['p'], `${label} knownAt=5: app must be stale`)
  }

  checkBothViews(keyLedger, [3, 5], 'kept[3->5]')
  checkBothViews(keyLedger, [5, 3], 'kept[5->3]')
  checkBothViews(json(keyLedger), [3, 5], 'json[3->5]')
  checkBothViews(json(keyLedger), [5, 3], 'json[5->3]')
  assert.equal(verifyHistoryLedger(keyLedger).ok, true)
})

test('EG-A3-01: verifyHistoryLedger shares one call-local scratch memo separate from ledger cache across all scratch views', async () => {
  const { _replayStats } = await import('../src/history.js')

  // 1. Exact 3-way discrimination on a warmed checkpointInterval=1 ledger (3 events):
  //    cached views hit checkpoints directly (0 replays); scratch views replay
  //    0+0+1+1+2+2+3 = 9 base events, plus 1 derivation replay for (rev=2, sourceKnownAt=2).
  //    - 10 replays: fresh scratchMemo shared across scratch views, separate from L.cache.derivedApprovals.
  //    - 9 replays: bug (scratch wrongly reused L.cache.derivedApprovals).
  //    - 11 replays: bug (scratch views did not share a scratchMemo).
  let warm = createHistoryLedger(graph([alt('page'), alt('approval', [all('page')])]), {
    checkpointInterval: 1,
  })
  warm = appendHistory(warm, [
    ch(upd('page', '1', '2')), // rev 1
    { type: 'reverify', id: 'approval' }, // rev 2
    { type: 'correction', corrects: 1, replacement: ch(upd('page', '1', '3')) }, // rev 3
  ])
  assert.equal(verifyHistoryLedger(warm).ok, true) // warms every checkpoint (6 <= 16) and L.cache.derivedApprovals
  _replayStats.eventsReplayed = 0
  const secondVerify = verifyHistoryLedger(warm)
  assert.equal(secondVerify.ok, true)
  assert.equal(
    _replayStats.eventsReplayed,
    10,
    `warmed verifyHistoryLedger must replay exactly 10 scratch events (separate shared scratchMemo), got ${_replayStats.eventsReplayed}`,
  )

  // 2. Interleaved coverage (`observed`) + corrections stay O(R^2) under verifyHistoryLedger.
  const K = 20
  let covLedger = createHistoryLedger(graph([alt('page'), alt('other')], { complete: false }))
  covLedger = appendHistory(covLedger, [ch(upd('other', '1', '2'))])
  let cv = 1
  for (let k = 1; k <= K; k++) {
    covLedger = appendHistory(covLedger, [
      ch(upd('page', String(cv), String(++cv))),
      { type: 'coverage', complete: false, evidence: [{ id: 'page', evidence: 'observed' }] },
      { type: 'correction', corrects: 1, replacement: ch(upd('other', '1', `c${k}`)) },
    ])
  }
  const covR = covLedger.events.length
  _replayStats.eventsReplayed = 0
  const covVerified = verifyHistoryLedger(json(covLedger))
  assert.equal(covVerified.ok, true)
  assert.ok(
    _replayStats.eventsReplayed <= 3 * covR * covR,
    `coverage verifyHistoryLedger (${covR} events) replayed ${_replayStats.eventsReplayed} events (expected <= ${3 * covR * covR})`,
  )

  // 3. LedgerFileHandle.verify() also benefits from the shared scratch memo in verifyHistoryLedger.
  const dir = mkdtempSync(join(tmpdir(), 'eg-a3-01-'))
  try {
    const filePath = join(dir, 'verify-cost.eglf')
    const handle = await createLedgerFile(
      filePath,
      graph([alt('page'), alt('other'), alt('approval', [all('page')])]),
    )
    await handle.append([ch(upd('other', '1', '2'))], { expectedSequence: 0 })
    let fv = 1
    let seq = 1
    for (let k = 1; k <= K; k++) {
      await handle.append(
        [
          ch(upd('page', String(fv), String(++fv))),
          { type: 'reverify', id: 'approval' },
          { type: 'correction', corrects: 1, replacement: ch(upd('other', '1', `c${k}`)) },
        ],
        { expectedSequence: seq++ },
      )
    }
    const R = 3 * K + 1
    _replayStats.eventsReplayed = 0
    const fileVerified = await handle.verify()
    assert.equal(fileVerified.ok, true)
    assert.ok(
      _replayStats.eventsReplayed <= 7 * R * R,
      `LedgerFileHandle.verify() (${R} events, ${K} corrections) replayed ${_replayStats.eventsReplayed} events (expected <= ${7 * R * R})`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
