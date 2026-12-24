// EG-11 / EG-12: the explorer demo's view-model, limits and server allowlist.
//
// Project imports are limited to the demo view-model and the public library
// entry point. The view-model is DOM-free, so everything the page shows can be
// checked here against the library's own output.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import * as lib from '../index.js'
import {
  APP_STATES,
  DEFAULT_SCENARIO,
  DemoFailure,
  HARD_CAPS,
  LIMITS,
  PASTE_EXAMPLES,
  SCENARIOS,
  STATUSES,
  buildView,
  clampLimits,
  createSession,
  createSessionFromText,
  describeFailure,
  flattenSnapshot,
  formatParams,
  normalizeState,
  parseParams,
  resolveAllowedPath,
  toAlternatives,
  tryProposal,
  verifyLedger,
} from '../demo/model.js'

const sessions = new Map()
/** Stress sessions are expensive, so each scenario is built once per file. */
const sessionOf = (id) => {
  if (!sessions.has(id)) sessions.set(id, createSession(id))
  return sessions.get(id)
}
const pointOf = (session, revision, knownAt = revision) => lib.reconstructAsOf(session.ledger, revision, { knownAt })
const evaluationOf = (session, revision, knownAt = revision) =>
  lib.evaluateAlternatives({ ...pointOf(session, revision, knownAt).snapshot, lifecycle: true })

/** An independent flattening to the standard shape, written without the demo's helper. */
function flattenForTest(snapshot) {
  return {
    scope: snapshot.scope,
    complete: snapshot.complete,
    lifecycle: true,
    ...(snapshot.danglingReferences === undefined ? {} : { danglingReferences: snapshot.danglingReferences }),
    nodes: snapshot.nodes.map((node) => {
      if (node.state === 'deleted') {
        const { groups, formerGroups, ...tombstone } = node
        return tombstone
      }
      const { groups, version, ...rest } = node
      const inputs = []
      for (const group of groups) for (const input of group.inputs) if (!inputs.includes(input.id)) inputs.push(input.id)
      return { ...rest, version: version ?? 'unknown', inputs }
    }),
  }
}

// ── Scenarios ────────────────────────────────────────────────────────────────

test('EG-11: every built-in scenario loads and builds a view', () => {
  assert.deepEqual(
    SCENARIOS.map((scenario) => scenario.id),
    ['pipeline', 'restore', 'cycle', 'incomplete', 'correction', 'stress-chain', 'stress-fanout'],
  )
  assert.ok(SCENARIOS.some((scenario) => scenario.id === DEFAULT_SCENARIO))
  for (const scenario of SCENARIOS) {
    const session = sessionOf(scenario.id)
    assert.equal(session.head, session.ledger.events.length, scenario.id)
    assert.ok(session.head >= 1, scenario.id)
    const view = buildView(session, {})
    assert.equal(view.scenario.id, scenario.id)
    assert.equal(view.scenario.shape, 'alternatives')
    assert.ok(view.status === 'success' || view.status === 'partial', scenario.id)
    assert.equal(view.history.revisions.length, session.head + 1, scenario.id)
    assert.notEqual(view.explanation, null, `${scenario.id} selects a node by default`)
    assert.equal(view.list.rows.filter((row) => row.selected).length, 1, scenario.id)
    assert.equal(view.graph.nodes.filter((node) => node.selected).length, 1, scenario.id)
  }
})

test('EG-11: stress scenarios have the advertised size', () => {
  const chain = pointOf(sessionOf('stress-chain'), 0).snapshot
  assert.equal(chain.nodes.length, 20_000)
  const fanout = pointOf(sessionOf('stress-fanout'), 0).snapshot
  let edges = 0
  for (const node of fanout.nodes) for (const group of node.groups) edges += group.inputs.length
  assert.equal(edges, 10_000)
})

test('EG-11: every view-model is deterministic', () => {
  const states = [{}, { revision: 0, select: null }, { filter: 'possible', query: '1', limits: { pageSize: 5, drawNodes: 40 } }]
  for (const scenario of SCENARIOS) {
    const stress = scenario.id.startsWith('stress-')
    // A second, independent session proves nothing depends on build order or caches.
    const first = sessionOf(scenario.id)
    const second = stress ? first : createSession(scenario.id)
    for (const state of states) {
      const a = buildView(first, state)
      const b = buildView(second, state)
      const again = buildView(first, state)
      assert.deepEqual(a, b, `${scenario.id}: two sessions agree`)
      assert.equal(JSON.stringify(a), JSON.stringify(again), `${scenario.id}: repeated build is byte-identical`)
      assert.equal(JSON.stringify(a), JSON.stringify(JSON.parse(JSON.stringify(a))), `${scenario.id}: view is plain JSON`)
    }
  }
  // The stress sessions too: rebuild one from scratch and compare.
  const rebuilt = createSession('stress-fanout')
  assert.deepEqual(buildView(rebuilt, {}), buildView(sessionOf('stress-fanout'), {}))
})

test('EG-11: the list and the graph show the same nodes and the same selection', () => {
  const session = sessionOf('pipeline')
  for (let revision = 0; revision <= session.head; revision++) {
    const view = buildView(session, { revision, select: 'clean-orders' })
    assert.deepEqual(
      view.graph.nodes.map((node) => node.id).sort(),
      view.list.rows.map((row) => row.id).sort(),
    )
    const byId = new Map(view.list.rows.map((row) => [row.id, row]))
    for (const node of view.graph.nodes) {
      assert.equal(node.status, byId.get(node.id).status)
      assert.equal(node.selected, byId.get(node.id).selected)
    }
    assert.equal(view.explanation.id, 'clean-orders')
  }
  const cleared = buildView(session, { select: 'no-such-node' })
  assert.equal(cleared.state.select, null)
  assert.equal(cleared.explanation, null)
})

// ── Status vocabulary ────────────────────────────────────────────────────────

test('EG-11: every status and app state carries an icon and a text label', () => {
  assert.deepEqual(
    STATUSES.map((status) => status.key),
    ['fresh', 'preserved', 'possible', 'reverify', 'unknown', 'invalid', 'deleted'],
  )
  const sprite = readFileSync(new URL('../demo/icons/sprite.svg', import.meta.url), 'utf8')
  for (const status of STATUSES) {
    assert.ok(status.label.length > 0 && status.short.length > 0 && status.chip.length > 0)
    assert.ok(sprite.includes(`id="icon-${status.icon}"`), `sprite has ${status.icon}`)
  }
  assert.equal(new Set(STATUSES.map((status) => status.icon)).size, STATUSES.length, 'icons are distinct')
  assert.equal(new Set(STATUSES.map((status) => status.label)).size, STATUSES.length, 'labels are distinct')
  assert.deepEqual(Object.keys(APP_STATES), ['empty', 'loading', 'failure', 'partial', 'success', 'recovered'])
  for (const state of Object.values(APP_STATES)) {
    assert.ok(state.label.length > 0 && state.text.length > 0)
    assert.ok(sprite.includes(`id="icon-${state.icon}"`), `sprite has ${state.icon}`)
  }
  for (const scenario of ['pipeline', 'restore', 'incomplete']) {
    const view = buildView(sessionOf(scenario), {})
    for (const row of view.list.rows) assert.ok(row.statusLabel.length > 0 && row.icon.length > 0)
    for (const node of view.graph.nodes) assert.ok(node.statusLabel.length > 0 && node.icon.length > 0)
  }
})

test('EG-11: statuses agree with the library at every revision of every small scenario', () => {
  for (const id of ['pipeline', 'restore', 'cycle', 'incomplete', 'correction']) {
    const session = sessionOf(id)
    for (let revision = 0; revision <= session.head; revision++) {
      for (const mode of ['recorded', 'corrected']) {
        const knownAt = mode === 'corrected' ? session.head : revision
        const evaluation = evaluationOf(session, revision, knownAt)
        const point = pointOf(session, revision, knownAt)
        const view = buildView(session, { revision, mode, select: null, limits: { pageSize: 100 } })
        const where = `${id} r${revision} ${mode}`
        const status = new Map(view.list.rows.map((row) => [row.id, row.status]))
        assert.equal(status.size, point.snapshot.nodes.length, where)

        const tombstones = new Set((evaluation.tombstones ?? []).map((record) => record.id))
        const affected = new Map(evaluation.affected.map((entry) => [entry.id, entry]))
        for (const node of point.snapshot.nodes) {
          const got = status.get(node.id)
          if (tombstones.has(node.id)) assert.equal(got, 'deleted', `${where} ${node.id}`)
          else if (evaluation.provenInvalidNodes.includes(node.id)) assert.equal(got, 'invalid', `${where} ${node.id}`)
          else if (affected.get(node.id)?.approvalInvalidated) assert.equal(got, 'reverify', `${where} ${node.id}`)
          else if (affected.has(node.id)) assert.ok(got === 'possible' || got === 'unknown', `${where} ${node.id}`)
          else if (evaluation.preserved.some((entry) => entry.id === node.id)) assert.equal(got, 'preserved', `${where} ${node.id}`)
          else if (evaluation.fresh.includes(node.id)) assert.equal(got, 'fresh', `${where} ${node.id}`)
          else assert.equal(got, 'unknown', `${where} ${node.id}`)
        }
        // Nothing is ever shown as fresh on an incomplete manifest.
        if (!evaluation.complete) assert.equal(view.counts.fresh + view.counts.preserved, 0, where)
        assert.equal(view.counts.affected, evaluation.affected.length, where)
        assert.deepEqual(
          view.history.summary,
          {
            affected: point.impact.affected.length,
            possibleImpact: point.impact.possibleImpact.length,
            provenInvalid: point.impact.provenInvalid.length,
            fresh: point.impact.fresh.length,
            tombstones: point.impact.tombstones.length,
            approvalInvalidated: point.impact.approvalInvalidated.length,
          },
          where,
        )
      }
    }
  }
})

// ── Explanation data ─────────────────────────────────────────────────────────

test('EG-11: explanation data for a selected node matches the library output', () => {
  const session = sessionOf('pipeline')
  const view = buildView(session, { revision: 3, select: 'compliance-pack' })
  const explanation = view.explanation
  const evaluation = evaluationOf(session, 3)
  const entry = evaluation.affected.find((item) => item.id === 'compliance-pack')

  assert.equal(explanation.assessment.library, entry.assessment)
  assert.equal(explanation.assessment.library, 'provenInvalid')
  assert.equal(explanation.assessment.provenInvalid, entry.provenInvalid)
  assert.deepEqual(
    explanation.reasons.map((reason) => reason.code),
    entry.reasons,
  )
  assert.ok(explanation.reasons.every((reason) => reason.text.length > 0))

  // The review chain is the library's `via` chain, root first.
  const chain = ['compliance-pack']
  for (let at = entry; at.via !== null; at = evaluation.affected.find((item) => item.id === at.via)) chain.unshift(at.via)
  assert.deepEqual(explanation.chain.ids, chain)
  assert.deepEqual(chain, ['legacy-export', 'audit-extract', 'compliance-pack'])

  // Witnesses: the change recorded at revision 3, against the snapshot before it.
  const before = flattenForTest(pointOf(session, 2).snapshot)
  const expected = lib.explainImpact(before, session.ledger.events[2].changes, {
    targets: ['compliance-pack'],
    maxPaths: LIMITS.maxPaths.default,
    maxDepth: LIMITS.maxDepth.default,
    maxSteps: LIMITS.maxSteps.default,
  })
  assert.equal(explanation.witnesses.basis, 'recordedChange')
  assert.deepEqual(explanation.witnesses.result, expected)
  assert.deepEqual(
    explanation.witnesses.paths.map((path) => [...path.steps.head, ...path.steps.tail]),
    expected.paths.map((path) => path.path),
  )
  assert.deepEqual(
    explanation.witnesses.paths.map((path) => path.depth),
    expected.paths.map((path) => path.depth),
  )
  assert.equal(explanation.witnesses.truncated, expected.truncated)
  assert.equal(expected.paths.length, 2)
  assert.deepEqual(flattenSnapshot(toAlternatives(pointOf(session, 2).snapshot, 'alternatives')), before)

  // Tombstones: who was deleted, from which version, confirmed or not.
  assert.deepEqual(
    explanation.tombstones.map((item) => [item.id, item.deletedFromVersion, item.tombstoneAt, item.confirmed, item.proposed]),
    [
      ['legacy-export', '2', '2026-03-09', true, false],
      ['primary-feed', '1', '2026-03-02', true, false],
    ],
  )
  for (const item of explanation.tombstones) {
    const record = evaluation.tombstones.find((tombstone) => tombstone.id === item.id)
    assert.deepEqual([item.deletedFromVersion, item.tombstoneAt, item.confirmed], [record.deletedFromVersion, record.tombstoneAt, record.confirmed])
  }
})

test('EG-11: a surviving any-of alternative is explained as preserved and grounded', () => {
  const session = sessionOf('pipeline')
  const view = buildView(session, { revision: 1, select: 'clean-orders' })
  const evaluation = evaluationOf(session, 1)
  const preserved = evaluation.preserved.find((entry) => entry.id === 'clean-orders')
  assert.equal(view.explanation.status, 'preserved')
  assert.equal(view.explanation.assessment.library, null)
  assert.deepEqual(view.explanation.grounding.disturbedInputs, preserved.disturbedInputs)
  assert.deepEqual(
    view.explanation.grounding.preservedBy.map((item) => [item.groupIndex, item.mode, item.freshInputs]),
    preserved.preservedBy.map((item) => [item.groupIndex, item.mode, item.freshInputs]),
  )
  const step = evaluation.grounding.find((item) => item.id === 'clean-orders')
  assert.equal(view.explanation.grounding.support.depth, step.depth)
  assert.deepEqual(view.explanation.grounding.support.steps.head, [step.via, 'clean-orders'])
  const group = view.explanation.groups[0]
  assert.equal(group.mode, 'any-of')
  assert.equal(group.state, 'preserved')
  assert.deepEqual(
    group.inputs.map((input) => [input.id, input.state, input.nodeStatus]),
    [
      ['primary-feed', 'deletedInput', 'deleted'],
      ['mirror-feed', 'matches', 'fresh'],
    ],
  )
  assert.equal(view.status, 'success')
})

test('EG-11: restoring at the same version does not reinstate approval until re-verified', () => {
  const session = sessionOf('restore')
  const restored = buildView(session, { revision: 2, select: 'signed-summary' })
  const evaluation = evaluationOf(session, 2)
  const edge = evaluation.restoredInputEdges.find((item) => item.to === 'signed-summary')
  assert.equal(edge.versionMatches, true)
  assert.equal(edge.approvalInvalidated, true)
  assert.equal(restored.explanation.status, 'reverify')
  assert.equal(restored.explanation.restoration.approvalInvalidated, true)
  assert.deepEqual(
    restored.explanation.restoration.inputs.map((input) => [input.from, input.kind, input.consumedGeneration, input.currentGeneration, input.versionMatches]),
    [[edge.from, edge.restoration, edge.consumedGeneration, edge.currentGeneration, edge.versionMatches]],
  )
  assert.deepEqual(
    restored.explanation.restoration.events.map((event) => [event.revision, event.kind]),
    [
      [1, 'delete'],
      [2, 'restore'],
    ],
  )
  // The restored source itself is fresh, in a new generation.
  const source = buildView(session, { revision: 2, select: 'source-archive' })
  assert.equal(source.explanation.status, 'fresh')
  assert.equal(source.explanation.restoration.self.generation, 1)
  assert.equal(source.explanation.restoration.self.kind, 'restore')

  // Reappearance is reported apart from restoration.
  const reappeared = buildView(session, { revision: 3, select: 'vendor-dashboard' })
  assert.equal(reappeared.explanation.status, 'reverify')
  assert.equal(reappeared.explanation.restoration.inputs[0].kind, 'reappear')

  const reverified = buildView(session, { revision: 4, select: 'signed-summary' })
  assert.equal(reverified.explanation.status, 'fresh')
  assert.equal(reverified.explanation.restoration.approvalInvalidated, false)
  assert.deepEqual(reverified.explanation.restoration.events.at(-1), {
    revision: 4,
    kind: 'reverify',
    text: 'Revision 4: this node was re-verified against its current inputs. That reinstates the approval.',
  })
})

test('EG-11: a cycle cannot justify itself, and regained visibility is not a restoration', () => {
  const cycle = sessionOf('cycle')
  const broken = buildView(cycle, { revision: 1, select: 'estimate-a' })
  assert.deepEqual(evaluationOf(cycle, 1).unresolvedCycleNodes, ['estimate-a', 'estimate-b', 'summary'])
  assert.equal(broken.explanation.status, 'possible')
  assert.equal(broken.explanation.assessment.provenInvalid, false)
  assert.ok(broken.explanation.cycle.length > 0)
  assert.ok(broken.explanation.reasons.some((reason) => reason.code === 'unresolvedCycle'))
  assert.ok(broken.graph.edges.some((edge) => edge.back), 'the cycle edge is drawn as a back edge')
  const repaired = buildView(cycle, { revision: 3, select: 'estimate-a' })
  assert.equal(repaired.explanation.status, 'fresh')
  assert.deepEqual(repaired.explanation.grounding.support.steps.head, ['seed-backup', 'estimate-a'])

  const incomplete = sessionOf('incomplete')
  const lost = buildView(incomplete, { revision: 1, select: 'normalised' })
  assert.equal(lost.status, 'partial')
  assert.equal(lost.complete, false)
  assert.equal(lost.counts.unknown, lost.counts.total)
  assert.ok(lost.notices.some((notice) => notice.id === 'incomplete' && notice.tone === 'partial'))
  assert.equal(lost.explanation.groups[0].inputs[0].state, 'unknownVersion')
  const regained = buildView(incomplete, { revision: 2, select: 'sensor-feed' })
  assert.equal(regained.explanation.restoration.self, null)
  assert.deepEqual(
    regained.explanation.restoration.events.map((event) => event.kind),
    ['loseVisibility', 'regainVisibility'],
  )
  const complete = buildView(incomplete, { revision: 3, select: 'anomaly-report' })
  assert.equal(complete.explanation.status, 'invalid')
  assert.equal(complete.explanation.groups[0].inputs[1].state, 'dangling')
  assert.equal(buildView(incomplete, { revision: 4 }).status, 'success')
})

// ── History ──────────────────────────────────────────────────────────────────

test('EG-11: as-recorded and as-corrected views, comparison and replay match the library', () => {
  const session = sessionOf('correction')
  assert.equal(session.head, 5)
  const recorded = buildView(session, { revision: 3, mode: 'recorded', select: 'billing' })
  const corrected = buildView(session, { revision: 3, mode: 'corrected', select: 'billing' })
  assert.equal(recorded.history.knownAt, 3)
  assert.equal(corrected.history.knownAt, 5)
  assert.equal(recorded.explanation.status, 'invalid')
  // Revision 2 re-verified `dedupe` against `raw-events@2`; once revision 1 is
  // corrected to `reference-data`, `raw-events` stays at `1`, so `dedupe`
  // (and `billing` downstream) is no longer proven invalid but still `possible`
  // until the stale approval is voided or re-verified.
  assert.equal(corrected.explanation.status, 'possible')
  assert.deepEqual(recorded.history.appliedCorrections, [])
  assert.deepEqual(
    corrected.history.appliedCorrections.map((item) => [item.revision, item.corrects, item.voided]),
    pointOf(session, 3, 5).appliedCorrections.map((item) => [item.revision, item.corrects, item.voided]),
  )
  assert.deepEqual(
    corrected.history.revisions.filter((row) => row.corrected !== null).map((row) => [row.revision, row.corrected.by, row.corrected.voided]),
    [
      [1, 4, false],
      [3, 5, true],
    ],
  )
  // An old answer never changes when history grows.
  assert.deepEqual(recorded.history.summary, { affected: 3, possibleImpact: 0, provenInvalid: 3, fresh: 4, tombstones: 1, approvalInvalidated: 0 })

  for (const mode of ['recorded', 'corrected']) {
    const view = buildView(session, { revision: 3, mode, compareFrom: 0, compareTo: 3 })
    const ref = (revision) => (mode === 'corrected' ? { revision, knownAt: session.head } : revision)
    assert.deepEqual(view.history.compare.result, lib.compareHistoryPoints(session.ledger, ref(0), ref(3)))
    assert.equal(view.history.compare.computed, true)
  }
  assert.deepEqual(
    recorded.history.replay.rows.map((row) => [row.revision, row.changed, row.asRecorded.affected, row.asCorrected.affected]),
    session.replay.revisions.map((row) => [row.revision, row.changed, row.asRecorded.affected.length, row.asCorrected.affected.length]),
  )
  assert.equal(recorded.history.replay.rows.length, 3)
  assert.deepEqual(verifyLedger(session), { ok: true, checked: lib.verifyHistoryLedger(session.ledger).checked, mismatches: 0, text: verifyLedger(session).text })

  // The scrubber clamps to the ledger.
  assert.equal(buildView(session, { revision: 999 }).state.revision, 5)
  assert.equal(buildView(session, { revision: -4 }).state.revision, 0)
  assert.equal(buildView(session, { revision: 'soon' }).state.revision, 3, 'a bad value falls back to the scenario default')
})

test('EG-11: large snapshots compare on request only', () => {
  const session = sessionOf('stress-fanout')
  const lazy = buildView(session, {})
  assert.equal(lazy.history.compare.computed, false)
  assert.equal(lazy.history.compare.result, null)
  const eager = buildView(session, { compare: true, compareFrom: 0, compareTo: 1 })
  assert.equal(eager.history.compare.computed, true)
  const section = eager.history.compare.sections.find((item) => item.key === 'newlyAffected')
  assert.equal(section.count, 8_281)
  assert.equal(section.items.length, HARD_CAPS.listedIds)
  assert.equal(section.more, 8_281 - HARD_CAPS.listedIds)
})

// ── Limits and truncation ────────────────────────────────────────────────────

test('EG-12: the deep chain stays bounded and reports every truncation', () => {
  const session = sessionOf('stress-chain')
  const view = buildView(session, {})
  assert.equal(view.status, 'partial')
  assert.equal(view.counts.total, 20_000)

  assert.equal(view.graph.truncated, true)
  assert.equal(view.graph.drawn, LIMITS.drawNodes.default)
  assert.equal(view.graph.nodes.length, LIMITS.drawNodes.default)
  assert.equal(view.graph.total, 20_000)
  assert.match(view.graph.truncationText, /^Showing 120 of 20,000 nodes, centred on step-19999; reason: draw limit 120 \(hard cap 400\)/)
  assert.ok(view.graph.nodes.some((node) => node.id === 'step-19999' && node.selected))

  assert.equal(view.list.rows.length, LIMITS.pageSize.default)
  assert.equal(view.list.truncated, true)
  assert.equal(view.list.pages, 800)
  assert.equal(view.list.page, 799, 'the list opens on the page of the selected node')
  assert.match(view.list.rangeText, /^Showing 19,976–20,000 of 20,000 nodes; reason: page size 25 \(hard cap 100\)\.$/)

  const witnesses = view.explanation.witnesses
  assert.equal(witnesses.truncated, true)
  assert.deepEqual(witnesses.result.reasons, ['maxDepth'])
  assert.equal(witnesses.raise, 'maxDepth')
  assert.match(witnesses.truncationText, /^Showing 0 paths; more may exist\. Reason: a path is longer than maxDepth \(maxDepth = 64, hard cap 25,000\)/)
  assert.equal(view.explanation.chain.reachedRoot, false)
  assert.equal(view.explanation.chain.raise, 'maxDepth')
  assert.deepEqual(
    view.notices.map((notice) => [notice.id, notice.tone]),
    [
      ['graph', 'truncated'],
      ['chain', 'truncated'],
      ['witnesses', 'truncated'],
    ],
  )
  for (const notice of view.notices) assert.match(notice.text, /^Showing .*[Rr]eason: /)

  // Raising a limit helps only up to its hard cap.
  const raised = buildView(session, { limits: { drawNodes: 1_000_000, maxDepth: 1_000_000, maxSteps: 1_000_000, pageSize: 1_000_000 } })
  assert.deepEqual(raised.state.limits, {
    drawNodes: LIMITS.drawNodes.hard,
    fanout: LIMITS.fanout.default,
    pageSize: LIMITS.pageSize.hard,
    maxPaths: LIMITS.maxPaths.default,
    maxDepth: LIMITS.maxDepth.hard,
    maxSteps: LIMITS.maxSteps.hard,
  })
  assert.equal(raised.graph.nodes.length, 400)
  assert.equal(raised.graph.canRaise, false)
  assert.equal(raised.list.rows.length, 100)
  assert.equal(raised.explanation.witnesses.truncated, false)
  assert.equal(raised.explanation.witnesses.paths.length, 1)
  assert.equal(raised.explanation.witnesses.paths[0].depth, 19_999)
  // A 20,000-step path is never rendered whole.
  const steps = raised.explanation.witnesses.paths[0].steps
  assert.equal(steps.head.length + steps.tail.length, 7)
  assert.equal(steps.hidden, 20_000 - 7)
  assert.equal(raised.explanation.chain.reachedRoot, true)
  assert.equal(raised.explanation.chain.length, 19_999)
  assert.equal(raised.explanation.chain.steps.hidden, 19_999 - 7)
  assert.equal(raised.status, 'partial', 'the graph is still cut at the hard cap')

  // The library is given exactly the limits shown.
  const before = flattenForTest(pointOf(session, 0).snapshot)
  assert.deepEqual(
    raised.explanation.witnesses.result,
    lib.explainImpact(before, session.ledger.events[0].changes, {
      targets: ['step-19999'],
      maxPaths: LIMITS.maxPaths.default,
      maxDepth: LIMITS.maxDepth.hard,
      maxSteps: LIMITS.maxSteps.hard,
    }),
  )
})

test('EG-12: the wide fan-out stays bounded and reports every truncation', () => {
  const session = sessionOf('stress-fanout')
  const view = buildView(session, {})
  assert.equal(view.status, 'partial')
  assert.equal(view.counts.total, 8_282)
  assert.equal(view.graph.nodes.length, LIMITS.drawNodes.default)
  assert.equal(view.graph.truncated, true)
  assert.ok(view.graph.foldedLinks > 0)

  const witnesses = view.explanation.witnesses
  assert.equal(witnesses.paths.length, LIMITS.maxPaths.default)
  assert.equal(witnesses.truncated, true)
  assert.ok(witnesses.result.reasons.includes('maxPaths'))
  assert.match(witnesses.truncationText, /^Showing 5 paths; more may exist\. Reason: maxPaths was reached \(maxPaths = 5, hard cap 50\)/)
  assert.ok(view.notices.some((notice) => notice.id === 'witnesses' && notice.raise === 'maxPaths'))

  // Even at every hard cap the lattice has more paths than are listed.
  const capped = buildView(session, { limits: { maxPaths: 9_999, maxDepth: 99_999, maxSteps: 9_999_999 } })
  assert.equal(capped.explanation.witnesses.paths.length, LIMITS.maxPaths.hard)
  assert.equal(capped.explanation.witnesses.truncated, true)
  assert.equal(capped.explanation.witnesses.raise, null)

  // The hub has 8,090 consumers; only a bounded number are drawn and the rest are counted.
  const hub = buildView(session, { select: 'hub' })
  const node = hub.graph.nodes.find((item) => item.id === 'hub')
  assert.equal(node.hiddenInputs, 0)
  assert.ok(node.hiddenConsumers > 7_000)
  assert.ok(hub.graph.nodes.length <= LIMITS.drawNodes.default)
  assert.equal(hub.list.rows.length, LIMITS.pageSize.default)

  // Filters and search stay paged.
  const filtered = buildView(session, { filter: 'possible', query: 'leaf-00', page: 2 })
  assert.equal(filtered.list.matching, 100)
  assert.equal(filtered.list.rows.length, 25)
  assert.equal(filtered.list.page, 2)
  assert.match(filtered.list.rangeText, /^Showing 51–75 of 100 matching nodes; reason: page size 25/)
})

test('EG-12: small scenarios are never truncated and limits clamp to their bounds', () => {
  for (const id of ['pipeline', 'restore', 'cycle', 'correction']) {
    const view = buildView(sessionOf(id), {})
    assert.equal(view.status, 'success', id)
    assert.equal(view.graph.truncated, false, id)
    assert.equal(view.graph.drawn, view.graph.total, id)
    assert.equal(view.list.truncated, false, id)
    assert.deepEqual(view.notices, [], id)
  }
  const defaults = Object.fromEntries(Object.entries(LIMITS).map(([key, spec]) => [key, spec.default]))
  assert.deepEqual(clampLimits(undefined), defaults)
  assert.deepEqual(clampLimits({ drawNodes: 'many', fanout: null, pageSize: 2.5, maxPaths: -1 }), { ...defaults, maxPaths: LIMITS.maxPaths.min })
  assert.deepEqual(clampLimits({ drawNodes: 0, maxDepth: '70' }), { ...defaults, drawNodes: LIMITS.drawNodes.min, maxDepth: 70 })
  for (const [key, spec] of Object.entries(LIMITS)) {
    assert.ok(spec.min <= spec.default && spec.default <= spec.hard, key)
    assert.equal(clampLimits({ [key]: Number.MAX_SAFE_INTEGER })[key], spec.hard, key)
  }
  assert.ok(LIMITS.drawNodes.hard <= 400)
  assert.equal(LIMITS.maxDepth.default, lib.DEFAULT_EXPLAIN_LIMITS.maxDepth)
  assert.equal(LIMITS.maxSteps.default, lib.DEFAULT_EXPLAIN_LIMITS.maxSteps)

  const session = sessionOf('pipeline')
  const state = normalizeState(session, { revision: 'x', mode: 'sideways', filter: 'nope', query: 'q'.repeat(500), columns: 99, proposed: 'no', page: 'last' })
  assert.equal(state.revision, session.defaults.revision)
  assert.equal(state.mode, 'recorded')
  assert.equal(state.filter, null)
  assert.equal(state.query.length, HARD_CAPS.queryLength)
  assert.equal(state.columns, HARD_CAPS.columns)
  assert.deepEqual(state.proposed, [])
  assert.equal(state.page, null)
  assert.deepEqual(normalizeState(session, state), state, 'normalising is idempotent')
})

test('EG-11: the graph layout is bounded, iterative and wraps to the given width', () => {
  const session = sessionOf('stress-chain')
  for (const columns of [1, 2, 4, 12]) {
    const view = buildView(session, { columns, limits: { drawNodes: 400 } })
    assert.equal(view.graph.nodes.length, 400)
    const widest = Math.max(...view.graph.nodes.map((node) => node.x + node.width))
    assert.ok(widest <= view.graph.width, `${columns} columns fit the canvas`)
    assert.equal(new Set(view.graph.nodes.map((node) => `${node.x},${node.y}`)).size, 400, 'no two nodes overlap')
    assert.equal(new Set(view.graph.nodes.map((node) => node.x)).size, columns)
    assert.equal(view.graph.edges.length, 399)
    for (const edge of view.graph.edges) assert.match(edge.d, /^M[\d.]+ [\d.]+[CH]/)
  }
  // Keyboard navigation data follows the drawn edges.
  const small = buildView(sessionOf('pipeline'), {})
  const byId = new Map(small.graph.nodes.map((node) => [node.id, node]))
  assert.equal(byId.get('compliance-pack').nav.left, 'audit-extract')
  assert.equal(byId.get('clean-orders').nav.right, 'revenue-model')
  for (const node of small.graph.nodes) {
    for (const target of Object.values(node.nav)) assert.ok(target === null || byId.has(target))
  }
  assert.ok(small.graph.edges.some((edge) => edge.kind === 'deletedInput'))
  assert.ok(small.graph.edges.some((edge) => edge.kind === 'stale'))
  assert.deepEqual(
    small.graph.edges.filter((edge) => edge.onChain).map((edge) => `${edge.from}>${edge.to}`),
    ['legacy-export>audit-extract', 'audit-extract>compliance-pack'],
  )
})

// ── What-if ──────────────────────────────────────────────────────────────────

test('EG-11: what-if changes go through the library and report its fixed errors', () => {
  const session = sessionOf('pipeline')
  const base = buildView(session, { revision: 1, select: 'mirror-feed' })
  const remove = base.explanation.actions.find((action) => action.key === 'delete')
  assert.deepEqual(remove.change, { scope: 'demo', id: 'mirror-feed', kind: 'delete', from: '1' })
  const attempt = tryProposal(session, base.state, remove.change)
  assert.equal(attempt.ok, true)
  const view = buildView(session, { ...base.state, proposed: attempt.proposed, select: 'clean-orders' })
  const expected = lib.evaluateAlternatives({ ...pointOf(session, 1).snapshot, lifecycle: true }, [remove.change])
  assert.equal(view.explanation.assessment.library, expected.affected.find((entry) => entry.id === 'clean-orders').assessment)
  assert.equal(view.explanation.status, 'invalid')
  assert.equal(view.explanation.witnesses.basis, 'proposed')
  assert.ok(view.explanation.tombstones.some((item) => item.id === 'mirror-feed' && item.proposed))
  assert.ok(view.notices.some((notice) => notice.id === 'what-if'))
  assert.equal(buildView(session, base.state).explanation.status, 'fresh', 'the recorded view is untouched')

  for (const action of base.explanation.actions) {
    assert.equal(tryProposal(session, base.state, action.change).ok, true, action.key)
  }
  const tombstone = buildView(session, { revision: 1, select: 'primary-feed' })
  assert.deepEqual(
    tombstone.explanation.actions.map((action) => action.key),
    ['restore', 'reappear'],
  )
  for (const action of tombstone.explanation.actions) {
    assert.equal(tryProposal(session, tombstone.state, action.change).ok, true, action.key)
  }

  // A deletion cannot be confirmed on an incomplete manifest.
  const incomplete = sessionOf('incomplete')
  const partial = buildView(incomplete, { revision: 0, select: 'calibration' })
  const rejected = tryProposal(incomplete, partial.state, partial.explanation.actions.find((action) => action.key === 'delete').change)
  assert.deepEqual(rejected, { ok: false, proposed: [], error: 'unconfirmed deletion' })
  assert.throws(() => buildView(session, { proposed: [{ scope: 'demo', id: 'nope', from: '1', to: '2' }] }), (error) => error instanceof DemoFailure && error.message === 'invalid change')
})

// ── Pasted input ─────────────────────────────────────────────────────────────

test('EG-11: pasted snapshots load, and bad input shows the library error text', () => {
  const session = createSessionFromText(PASTE_EXAMPLES.valid.text)
  const view = buildView(session, {})
  assert.equal(view.scenario.kind, 'pasted')
  assert.equal(view.counts.total, 4)
  assert.equal(view.status, 'success')
  assert.equal(buildView(session, { select: 'report' }).explanation.status, 'possible')

  const libraryError = (run) => {
    try {
      run()
    } catch (error) {
      return error.message
    }
    return null
  }
  const rejected = JSON.parse(PASTE_EXAMPLES['unresolved-edge'].text)
  assert.equal(libraryError(() => lib.evaluateAlternatives(rejected)), 'unresolved edge')
  const cases = [
    [PASTE_EXAMPLES['unresolved-edge'].text, 'library', 'unresolved edge'],
    ['[]', 'library', libraryError(() => lib.createHistoryLedger([]))],
    ['{"scope":"demo","complete":true,"nodes":[{"scope":"demo","id":"a","version":"1","groups":[{"mode":"xor","inputs":[]}]}]}', 'library', 'invalid group'],
    ['{"snapshot":{"scope":"demo","complete":true,"nodes":[]},"changes":[{"scope":"demo","id":"zz","from":"1","to":"2"}]}', 'library', 'invalid change'],
    ['{"format":"open-evidence-graph/history@1"}', 'library', libraryError(() => lib.reconstructAsOf({ format: 'open-evidence-graph/history@1' }, 0))],
    [
      JSON.stringify({ ...sessionOf('pipeline').ledger, events: [{ revision: 1, type: 'change', changes: [{ scope: 'demo', id: 'nope', from: '1', to: '2' }] }] }),
      'library',
      libraryError(() => lib.reconstructAsOf({ ...sessionOf('pipeline').ledger, events: [{ revision: 1, type: 'change', changes: [{ scope: 'demo', id: 'nope', from: '1', to: '2' }] }] }, 1)),
    ],
    [PASTE_EXAMPLES['not-json'].text, 'json', 'invalid JSON'],
    ['', 'json', 'empty input'],
    [' '.repeat(HARD_CAPS.pasteBytes + 1), 'demo', `input larger than the demo cap of ${HARD_CAPS.pasteBytes} characters`],
  ]
  for (const [text, source, message] of cases) {
    assert.throws(
      () => createSessionFromText(text),
      (error) => {
        assert.ok(error instanceof DemoFailure)
        const failure = describeFailure(error)
        assert.equal(failure.source, source)
        assert.equal(failure.message, message)
        assert.ok(failure.title.length > 0 && failure.detail.length > 0)
        return true
      },
    )
  }
  // An error never echoes the pasted ids.
  assert.throws(
    () => createSessionFromText('{"scope":"demo","complete":true,"nodes":[{"scope":"demo","id":"secret-id","version":"1","groups":[{"mode":"all-of","inputs":[{"id":"secret-input"}]}]}]}'),
    (error) => !describeFailure(error).message.includes('secret'),
  )
  assert.equal(describeFailure(new TypeError('boom')).message, 'unexpected error')
})

test('EG-11: all three snapshot shapes, wrapped events and history ledgers can be pasted', () => {
  const versioned = createSessionFromText(
    JSON.stringify({
      scope: 'demo',
      complete: true,
      nodes: [
        { scope: 'demo', id: 'dataset', version: 'A2', inputs: [] },
        { scope: 'demo', id: 'report', version: 'R1', inputs: [{ id: 'dataset', consumedVersion: 'A1' }] },
      ],
    }),
  )
  assert.equal(versioned.shape, 'versioned')
  const stale = buildView(versioned, { select: 'report' })
  assert.equal(stale.explanation.status, 'possible')
  assert.equal(stale.explanation.groups[0].inputs[0].state, 'stale')

  const standard = createSessionFromText(
    JSON.stringify({ scope: 'demo', complete: true, nodes: [{ scope: 'demo', id: 'data', version: '1', inputs: [] }, { scope: 'demo', id: 'plot', version: '1', inputs: ['data'] }] }),
  )
  assert.equal(standard.shape, 'standard')
  const uncertified = buildView(standard, { select: 'plot' })
  assert.equal(uncertified.explanation.status, 'unknown', 'no approved versions means nothing is certified')
  assert.equal(uncertified.status, 'partial')
  assert.ok(uncertified.notices.some((notice) => notice.id === 'standard-shape'))

  const wrapped = createSessionFromText(
    JSON.stringify({
      snapshot: JSON.parse(PASTE_EXAMPLES.valid.text).snapshot,
      events: [{ type: 'change', label: 'Dataset removed', changes: [{ scope: 'demo', id: 'dataset', kind: 'delete', from: '2' }] }],
    }),
  )
  assert.equal(wrapped.head, 1)
  assert.equal(buildView(wrapped, { select: 'report' }).explanation.status, 'invalid')
  assert.equal(buildView(wrapped, { select: 'chart' }).explanation.status, 'preserved')

  const ledgerText = JSON.stringify(sessionOf('correction').ledger)
  const fromLedger = createSessionFromText(ledgerText)
  assert.equal(fromLedger.head, 5)
  assert.deepEqual(
    buildView(fromLedger, { revision: 3, mode: 'corrected' }).history.summary,
    buildView(sessionOf('correction'), { revision: 3, mode: 'corrected' }).history.summary,
  )
})

// ── Linkable state ───────────────────────────────────────────────────────────

test('EG-11: every state is linkable through URL parameters', () => {
  assert.deepEqual(parseParams(''), { source: { kind: 'scenario', id: DEFAULT_SCENARIO }, state: {}, preview: null })
  assert.deepEqual(parseParams('?scenario=nope&rev=abc&draw=1e9').source, { kind: 'scenario', id: DEFAULT_SCENARIO })
  assert.deepEqual(parseParams('?scenario=none').source, { kind: 'none' })
  assert.deepEqual(parseParams('?paste=unresolved-edge').source, { kind: 'example', id: 'unresolved-edge' })
  assert.deepEqual(parseParams('?paste=__proto__').source, { kind: 'scenario', id: DEFAULT_SCENARIO })
  assert.equal(parseParams('?scenario=stress-chain&preview=loading').preview, 'loading')
  assert.deepEqual(parseParams('?scenario=restore&rev=2&mode=corrected&select=signed-summary&filter=reverify&q=sum&depth=500&draw=200'), {
    source: { kind: 'scenario', id: 'restore' },
    state: { revision: 2, mode: 'corrected', select: 'signed-summary', filter: 'reverify', query: 'sum', limits: { maxDepth: 500, drawNodes: 200 } },
    preview: null,
  })
  assert.equal(parseParams('?select=').state.select, null)

  for (const scenario of SCENARIOS.filter((entry) => !entry.id.startsWith('stress-'))) {
    const session = sessionOf(scenario.id)
    const view = buildView(session, { revision: 1, filter: 'fresh', limits: { maxPaths: 2 } })
    const source = { kind: 'scenario', id: scenario.id }
    const parsed = parseParams(formatParams(source, view.state))
    assert.deepEqual(parsed.source, source)
    const again = buildView(session, parsed.state)
    assert.deepEqual(again.state, view.state, scenario.id)
    assert.deepEqual(again, view, scenario.id)
  }
  assert.equal(formatParams({ kind: 'none' }, null), '?scenario=none')
})

// ── Server allowlist ─────────────────────────────────────────────────────────

test('EG-11: the server allowlist serves only demo files and the library', () => {
  const served = {
    '/demo/': 'demo/index.html',
    '/demo/index.html': 'demo/index.html',
    '/demo/app.js': 'demo/app.js',
    '/demo/model.js': 'demo/model.js',
    '/demo/app.js?scenario=restore': 'demo/app.js',
    '/demo/styles/app.css': 'demo/styles/app.css',
    '/demo/styles/vendor/tokens.css': 'demo/styles/vendor/tokens.css',
    '/demo/icons/sprite.svg': 'demo/icons/sprite.svg',
    '/demo/NOTICE.md': 'demo/NOTICE.md',
    '/index.js': 'index.js',
    '/src/history.js': 'src/history.js',
  }
  for (const [target, path] of Object.entries(served)) {
    const resolved = resolveAllowedPath(target)
    assert.equal(resolved.ok, true, target)
    assert.equal(resolved.path, path, target)
    assert.ok(resolved.type.length > 0, target)
  }
  assert.deepEqual(resolveAllowedPath('/'), { ok: true, redirect: '/demo/' })
  assert.deepEqual(resolveAllowedPath('/?scenario=restore&select=a'), { ok: true, redirect: '/demo/?scenario=restore&select=a' })
  assert.deepEqual(resolveAllowedPath('/demo?x=1'), { ok: true, redirect: '/demo/?x=1' })
  assert.equal(resolveAllowedPath('/demo/app.js', 'HEAD').ok, true)
})

test('EG-11: the server allowlist rejects traversal, encodings and everything else', () => {
  const rejected = [
    // traversal
    '/../package.json',
    '/demo/../package.json',
    '/demo/../../etc/passwd',
    '/demo/./app.js',
    '/demo/styles/../../package.json',
    '/src/../package.json',
    '/demo/..',
    '/..',
    '/demo/...',
    // encoded traversal and separators
    '/demo/%2e%2e/package.json',
    '/demo/%2E%2E%2Fpackage.json',
    '/demo/..%2fpackage.json',
    '/demo/%252e%252e/package.json',
    '/demo/app.js%00.css',
    '/demo/app%2ejs',
    '/demo\\..\\package.json',
    '/demo/..\\package.json',
    '/demo//app.js',
    '//demo/app.js',
    '/demo/\u0000app.js',
    // outside the allowlist
    '/package.json',
    '/package-lock.json',
    '/index.d.ts',
    '/index.test.js',
    '/example.mjs',
    '/LICENSE',
    '/README.md',
    '/.git/config',
    '/.github/workflows/ci.yml',
    '/docs/HANDOFF.md',
    '/test/eg-11-demo.test.js',
    '/node_modules/x/index.js',
    '/src/',
    '/src',
    '/src/sub/history.js',
    '/src/history.mjs',
    '/src/.hidden.js',
    '/demo/serve.mjs',
    '/demo/.env',
    '/demo/.hidden/app.js',
    '/demo/styles/',
    '/demo/styles',
    '/demo/icons/',
    '/demo/app',
    '/demo/app.js/',
    '/demo/a/b/c/d/e/f/app.js',
    '/index.js/',
    '/INDEX.JS',
    // malformed targets
    '',
    'demo/app.js',
    'http://127.0.0.1/demo/app.js',
    '*',
    `/demo/${'a'.repeat(5000)}.js`,
  ]
  for (const target of rejected) {
    const resolved = resolveAllowedPath(target)
    assert.equal(resolved.ok, false, JSON.stringify(target))
    assert.ok([400, 404].includes(resolved.status), JSON.stringify(target))
    assert.equal(resolved.path, undefined)
  }
  for (const target of [null, undefined, 42, {}, ['/demo/app.js']]) {
    assert.deepEqual(resolveAllowedPath(target), { ok: false, status: 400 })
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'TRACE', 'get']) {
    assert.deepEqual(resolveAllowedPath('/demo/app.js', method), { ok: false, status: 405 })
  }
  // Every accepted path stays inside demo/, src/ or is index.js.
  for (const target of ['/demo/app.js', '/src/impact.js', '/index.js', '/demo/styles/vendor/palette.css']) {
    const { path } = resolveAllowedPath(target)
    assert.ok(/^(demo\/[A-Za-z0-9._/-]+|src\/[A-Za-z0-9_-]+\.js|index\.js)$/.test(path) && !path.includes('..'), path)
  }
})

test('EG-11: the running server binds to 127.0.0.1 and refuses traversal on the wire', async (t) => {
  const script = fileURLToPath(new URL('../demo/serve.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, '0'], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGTERM'))
  const origin = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('server did not start')), 10_000)
    child.stdout.on('data', (chunk) => {
      output += chunk
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\/demo\//)
      if (match) {
        clearTimeout(timer)
        resolve({ host: '127.0.0.1', port: Number(match[1]) })
      }
    })
    child.on('exit', () => reject(new Error('server exited')))
  })
  // `path` is sent exactly as written, so `..` reaches the server unnormalised.
  const get = (path, { method = 'GET', headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ ...origin, path, method, headers, agent: false }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end()
    })

  const page = await get('/demo/')
  assert.equal(page.status, 200)
  assert.match(page.headers['content-type'], /^text\/html/)
  assert.match(page.headers['content-security-policy'], /default-src 'self'/)
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  assert.ok(page.body.includes('<title>Evidence Graph Explorer'))
  assert.equal((await get('/index.js')).status, 200)
  assert.equal((await get('/src/impact.js')).status, 200)
  assert.equal((await get('/demo/model.js')).status, 200)
  const redirect = await get('/?scenario=cycle')
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/demo/?scenario=cycle')

  const packageText = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  for (const path of [
    '/demo/../package.json',
    '/../package.json',
    '/demo/%2e%2e/package.json',
    '/demo/..%2fpackage.json',
    '/package.json',
    '/src/../package.json',
    '/demo/serve.mjs',
    '/demo/styles/',
    '/src/',
    '/.git/HEAD',
    '/test/eg-11-demo.test.js',
  ]) {
    const response = await get(path)
    assert.ok([400, 404].includes(response.status), `${path} -> ${response.status}`)
    assert.ok(!response.body.includes(packageText.slice(0, 40)), path)
    assert.ok(response.body.length < 40, `${path} leaks nothing`)
  }
  assert.equal((await get('/demo/', { method: 'POST' })).status, 405)
  assert.equal((await get('/demo/', { headers: { Host: 'attacker.example' } })).status, 403)
  const head = await get('/demo/app.js', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
})

// ── Vendored assets ──────────────────────────────────────────────────────────

test('EG-11: NOTICE.md lists every vendored file and symbol', () => {
  const read = (path) => readFileSync(new URL(`../demo/${path}`, import.meta.url), 'utf8')
  const notice = read('NOTICE.md')
  const sprite = read('icons/sprite.svg')
  const symbols = [...sprite.matchAll(/<symbol id="icon-([a-z0-9-]+)"/g)].map((match) => match[1])
  assert.ok(symbols.length > 0)
  assert.equal(new Set(symbols).size, symbols.length)
  for (const symbol of symbols) assert.ok(notice.includes(`\`${symbol}\``) || notice.includes(`\`icon-${symbol}\``), `NOTICE.md lists ${symbol}`)
  // index.html inlines the same symbols, byte for byte, and uses no other icon.
  const symbolLines = (text) => text.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('<symbol '))
  const page = read('index.html')
  assert.deepEqual(symbolLines(page), symbolLines(sprite))
  const used = new Set([...`${page}\n${read('app.js')}\n${read('model.js')}`.matchAll(/(?:#icon-|icon\('|icon: '|Icon: ')([a-z0-9-]+)/g)].map((match) => match[1]))
  for (const name of used) assert.ok(symbols.includes(name), `icon ${name} exists in the sprite`)
  for (const file of ['styles/vendor/palette.css', 'styles/vendor/tokens.css', 'styles/vendor/LICENSE-open-design-system.txt', 'icons/LICENSE-open-icon-library.txt']) {
    assert.ok(notice.includes(file), `NOTICE.md lists ${file}`)
    assert.ok(read(file).length > 0, file)
  }
  for (const license of ['styles/vendor/LICENSE-open-design-system.txt', 'icons/LICENSE-open-icon-library.txt']) {
    assert.match(read(license), /^MIT License/)
    assert.match(read(license), /Permission is hereby granted, free of charge/)
  }
  // No build step, no CDN, no network: nothing in the page points off-origin.
  for (const file of ['index.html', 'app.js', 'model.js', 'styles/app.css', 'styles/vendor/palette.css', 'styles/vendor/tokens.css']) {
    const text = read(file)
    assert.ok(!/(?:src|href)\s*=\s*["']https?:/i.test(text), `${file} has no external reference`)
    assert.ok(!/@import|url\(\s*["']?https?:/i.test(text), `${file} has no external import`)
    assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource/.test(text), `${file} makes no request`)
  }
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/.test(read('app.js')), 'app.js never writes markup from text')
})
