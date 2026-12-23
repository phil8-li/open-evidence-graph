# Migration

## Versions and tags

| Version | Git | Contents |
| --- | --- | --- |
| `0.1.0` | tag `v0.1.0` at `597447f` | EG-01..EG-04 |
| `0.1.0` (unreleased) | `c232beb` on `main`, no tag | EG-05..EG-07 were merged without a version bump |
| `0.2.0` | not tagged yet | EG-05..EG-13 |

`package.json` said `0.1.0` both at the tag and two commits later, with five more exports. `0.2.0` ends that ambiguity: the tag `v0.1.0` stays where it is, no history is rewritten, and everything after it is `0.2.0`. A maintainer creates the tag `v0.2.0` at release.

## 0.1 to 0.2: deletion and tombstones (EG-08)

### What does not change

Every call that was valid in 0.1 returns a result deep-equal to 0.1, and every call that failed in 0.1 fails with the same message. This covers `impact`, `validateSnapshot`, `evaluateAlternatives`, `explainImpact`, and `iterateCausalPaths`.

- The 0.1 TypeScript types are unchanged. A 0.1-typed call still resolves to the 0.1 result type, where `provenInvalid` is the literal `false`.
- [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) is byte-for-byte unchanged and passes.
- An edge to an undeclared node still fails with `unresolved edge` unless the snapshot opts in.

### Reserved keys

0.1 ignored unknown keys. These keys now have meaning and unknown values are rejected:

| Key | Where | Accepted values | Otherwise |
| --- | --- | --- | --- |
| `kind` | change | absent, `'update'`, `'delete'`, `'restore'`, `'reappear'`, `'regainVisibility'`, `'loseVisibility'` | `invalid change` |
| `state` | node | absent, `'live'`, `'deleted'` | `invalid node` |
| `danglingReferences` | graph | absent, `'reject'`, `'report'` | `invalid graph` |
| `lifecycle` | graph | absent, `false`, `true` | `invalid graph` |
| `generation` | node | absent, a non-negative integer | `invalid node` |
| `restoration` | node | absent, or `'restore'` / `'reappear'` with `generation >= 1` | `invalid node` |
| `consumedGeneration` | edge | absent, a non-negative integer | `invalid edge` |

If your 0.1 inputs carried one of these keys as private metadata, rename it before upgrading. A snapshot that uses `generation`, `restoration` or `consumedGeneration` is lifecycle-aware.

### New result fields

New fields appear only in lifecycle-aware calls: the snapshot holds a tombstone, uses `generation`, `restoration` or `consumedGeneration`, sets `lifecycle: true` or `danglingReferences: 'report'`, or a change carries `kind`. Set `lifecycle: true` to get the same result shape whether or not a tombstone is present. In TypeScript they are optional (`res.deletedInputEdges ?? []`).

| API | Added in lifecycle-aware calls |
| --- | --- |
| `impact` | `affected[].cause`, `deletions`, `danglingReferences`; `restorations` when a restoration is proposed |
| `validateSnapshot` | `deletedInputEdges`, `danglingReferences`, `restoredInputEdges`, `tombstones`, `hasDeletedInputs`, `hasDanglingReferences`, `hasRestoredInputs`; on entries `deletedInputs`, `danglingInputs`, `restoredInputs`, `approvalInvalidated` |
| `evaluateAlternatives` | `deletedInputEdges`, `danglingReferences`, `restoredInputEdges`, `tombstones`, `provenInvalidNodes`, `possibleImpactNodes`, `uncertifiedNodes`, `grounding`; on entries `approvalInvalidated` |
| `explainImpact` | `deletedRoots`, `paths[].cause` |

In those calls `assessment` may be `'provenInvalid'` and `provenInvalid` may be `true`. `causes`, `reasons`, and `origin.kind` may carry `deletedNode`, `deletedInput`, `deletedUpstream`, `danglingReference`, `restoredNode`, `restoredInput`, `regainedVisibility`, or `lostVisibility`.

### Replacing the 0.1 workarounds

0.1 had no way to say "deleted". Each workaround below still behaves exactly as it did, so migrate deliberately.

**1. Sentinel version (`to: '__DELETED__'`, or `version: '__DELETED__'` in the snapshot).** The library treats the sentinel as an ordinary version: the deleted node is certified `fresh` and its edges are called `stale`.

~~~js
// Before
impact(graph, [{ scope, id: 'data', from: '1', to: '__DELETED__' }])
// After
impact(graph, [{ scope, id: 'data', kind: 'delete', from: '1' }])

// Stored snapshots
const { graph: upgraded, tombstones } = migrateToTombstoneSnapshot(stored, {
  sentinelVersions: ['__DELETED__'],
})
~~~

A sentinel is not a real version, so the tombstone gets `deletedFromVersion: null` unless you supply the real one in `deleted`.

**2. Omitting the deleted node.** 0.1 failed with `unresolved edge`. Declare what was deleted:

~~~js
const { graph: upgraded, unresolvedReferences } = migrateToTombstoneSnapshot(stored, {
  deleted: [{ id: 'data', deletedFromVersion: '1', tombstoneAt: 'rev-9' }],
})
~~~

An omitted node is appended as a tombstone. A reference you did not declare is returned in `unresolvedReferences` and left alone. The library does not guess that a missing node was deleted. To analyse a snapshot that still has such references, set `danglingReferences: 'report'`.

**3. Downgrading to `complete: false` with `version: null`.** This still means "unknown", not "deleted": nothing is certified fresh and no alternative is preserved. If the removal is confirmed, keep `complete: true` and use a tombstone. If it is not confirmed, the downgrade is the right representation and needs no change.

### Fixtures

The old-snapshot fixtures for all three workarounds are the `EG-08 Gate 1.1` to `Gate 1.4` tests and `EG-08 migration: a pre-tombstone snapshot upgrades without guessing` in [`test/eg-08-deletion.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-08-deletion.test.js).

## 0.1 to 0.2: restoration, alternatives, history (EG-09..EG-13)

These are additions. Nothing a 0.1 or EG-08 call returns has changed.

### A deleted node that comes back

Do not hand-edit a tombstone back into a live node. Use `applyChanges` so the generation goes up:

~~~js
// Before: the node simply reappears in the next snapshot, and a consumer that
// approved version '1' looks fresh again.
// After:
const back = applyChanges(snapshot, [{ scope, id: 'data', kind: 'restore', to: '1' }])
validateSnapshot(back).restoredInputEdges // every approval that no longer stands
const cleared = reverifyInputs(back, { id: 'plot', inputs: ['data'] }) // after a real re-check
~~~

Use `kind: 'reappear'` when something now exists under the old id and you do not claim it is the same thing. Use `kind: 'regainVisibility'` when the node was never deleted and you only lost sight of its version on an incomplete manifest.

### Keeping history

If you kept a list of snapshots, one per revision, replace it with a ledger:

~~~js
let ledger = createHistoryLedger(firstSnapshot)
ledger = appendHistory(ledger, [{ type: 'change', changes }])
reconstructAsOf(ledger, 3)                      // revision 3 as recorded
reconstructAsOf(ledger, 3, { knownAt: ledger.events.length }) // revision 3 as corrected today
~~~

A mistake in an old event is not edited. Append a correction with `replayCorrections`.

### New exports

`applyChanges`, `reverifyInputs`, `createHistoryLedger`, `appendHistory`, `reconstructAsOf`, `compareHistoryPoints`, `replayCorrections`, `verifyHistoryLedger`.

### New fixed errors

`invalid event`, `invalid correction`, `invalid revision`, `invalid ledger`.

### Fixtures

[`test/eg-09-restoration.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-09-restoration.test.js) and [`test/eg-13-history.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-13-history.test.js).
