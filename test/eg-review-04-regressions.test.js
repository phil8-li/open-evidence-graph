import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendHistory,
  applyChanges,
  compareHistoryPoints,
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
