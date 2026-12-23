# Migration

## Versions and tags

| Version | Git | Contents |
| --- | --- | --- |
| `0.1.0` | tag `v0.1.0` at `597447f` | EG-01..EG-04 |
| `0.1.0` (unreleased) | `c232beb` on `main`, no tag | EG-05..EG-07 were merged without a version bump |
| `0.2.0` | `3ec04fd` on `main`, no tag | EG-05..EG-13 |
| `0.3.0` | not tagged yet | EG-14b, EG-14, EG-15 |

`package.json` said `0.1.0` both at the tag and two commits later, with five more exports. `0.2.0` ends that ambiguity: the tag `v0.1.0` stays where it is, no history is rewritten, and everything after it is `0.2.0`. A maintainer creates the tag `v0.2.0` at release.

## 0.2 to 0.3: dependencies of a node that comes back (EG-14b)

This corrects a false clearance, so it is on by default. In 0.2, a derived node that was deleted and restored came back with no dependencies. It looked like a source, could be certified `fresh`, and an edit of its former inputs no longer reached it.

### What changes

| Case | 0.2 | 0.3 |
| --- | --- | --- |
| Tombstone written by `applyDeletion`, `applyChanges` or a ledger | no trace of the dependencies | adds `formerInputs` or `formerGroups`; an empty list for a source |
| `restore` to the deleted version, dependencies recorded | node has none | node has the recorded ones, as they were approved |
| `restore` to another version, or without a record | node looks like a source | `lineage: 'unresolved'` |
| `reappear` | node looks like a source | `lineage: 'unresolved'` |
| `format` of a new ledger | `open-evidence-graph/history@1` | `open-evidence-graph/history@2` |
| Reading a `history@1` ledger | | throws `ledger needs migration` |

A node with unresolved lineage is affected, is listed in `unresolvedLineageNodes`, and is never fresh. Its consumers are not certified through it. Everything else is unchanged: a call on a snapshot with none of the new fields, and without `restore` or `reappear` applied, returns a result deep-equal to 0.2.

If you compare tombstones or restored nodes with strict equality, expect the new keys.

### What to do

1. **Restore a derived node to the version that was deleted.** Nothing to do, if the deletion was recorded by 0.3.
2. **After any other return, say what the node depends on.**

   ~~~js
   let next = applyChanges(snapshot, [{ scope, id: 'plot', kind: 'reappear', to: '1' }])
   validateSnapshot(next).unresolvedLineageNodes // ['plot']
   next = rewireInputs(next, { id: 'plot', inputs: [{ id: 'data', consumedVersion: '2' }] })
   // or, when you know that it is a source:
   next = rewireInputs(next, { id: 'plot', inputs: [] })
   ~~~

   In a ledger, append a `rewire` event.
3. **Write tombstones by hand?** Add `formerInputs: []` for a node that was a source, or the edges it had. A tombstone without the field is valid, and restoring it gives an unresolved lineage.
4. **Stored 0.2 snapshots.** Tombstones in them have no record, so restoring one gives an unresolved lineage. A node that 0.2 had *already* restored cannot be told from a real source, so 0.3 reads it as 0.2 did. Mark those nodes once:

   ~~~js
   const { graph } = migrateToTombstoneSnapshot(stored, { unresolvedRestorations: true })
   validateSnapshot(graph).unresolvedLineageNodes // review these, then rewireInputs
   ~~~

   Do this before you use a 0.2 snapshot as the baseline of a new ledger.
5. **Stored 0.2 ledgers.** Migrate once and store the result:

   ~~~js
   ledger = migrateHistoryLedger(JSON.parse(text))
   ~~~

   Every answer that 0.2 gave stays byte for byte the same and carries `recordedUnder`. From the migration on, nodes that came back are unresolved until a `rewire` event. The call returns a current ledger unchanged, so it is safe on every load.

   A ledger with a view that does not replay fails with `invalid ledger`, also when a later correction voided the bad event. So does an event that 0.2 could not have recorded.
6. **Do you convert snapshots from one shape to another?** Convert the record on a tombstone as well, or drop it. A `formerGroups` that is left in a standard or versioned snapshot is refused with `invalid node`.

Do not hand a 0.3 snapshot to 0.2. It ignores `lineage` and `formerInputs`, and would call an unresolved node a source. A 0.3 ledger is safe there: 0.2 refuses its format.

### Reserved keys

| Key | Where | Accepted values | Otherwise |
| --- | --- | --- | --- |
| `lineage` | live node | absent, `'unresolved'` on a node that declares no dependencies | `invalid node` |
| `formerInputs`, `formerGroups` | tombstone | absent, or a valid dependency list in the shape of the snapshot: `formerGroups` with `groups`, `formerInputs` otherwise | `invalid node`, `invalid edge`, `invalid group` |

`migrateToTombstoneSnapshot` accepts the option `unresolvedRestorations`. New fixed errors: `ledger needs migration`. A `restore` whose recorded dependencies name an undeclared node fails with `unresolved edge`, unless the snapshot has `danglingReferences: 'report'`.

### Types

`HistoryLedger['format']` is the literal `'open-evidence-graph/history@2'`, `HistoryLedgerV1` describes the old one, and `HistoryEvent` has one more member, `HistoryMigrationEvent`. A `switch` over `event.type`, over `LifecycleImpactCause`, or over `reasons` that must be exhaustive needs a case for `'migration'` and for `'unresolvedLineage'`.

### Old assertions that changed

These tests in this repository pinned the defect or the bytes that carried it. Nothing else in them changed.

| File, test | Before | After |
| --- | --- | --- |
| `eg-08-deletion`, `EG-08 acceptance: data -> plot -> report` | tombstone of `data` ends with `inputs: []` | adds `formerInputs: []` |
| `eg-08-deletion`, `applyDeletion keeps declaration order` | tombstone of `mid` ends with `groups: []` | adds `formerGroups` with its edge to `src` |
| `eg-09-restoration`, both `a reappear at the identical version` tests | the reappeared node is a fresh source at once | it is unresolved first; the old assertions hold after `rewireInputs` |
| `eg-09-restoration`, `every deletion and return is a new incarnation` | tombstone without a record; `affected[0]` is `plot` | adds `formerInputs: []`; the reappeared `data` is listed before `plot` |
| `eg-09-restoration`, `applyChanges applies every kind atomically` | `b` has no record; `c`, from a tombstone without one, is a source | `b` has `formerInputs`; `c` has `lineage: 'unresolved'` |
| `eg-11-demo`, helper `flattenForTest` | drops `groups` from a tombstone | also drops `formerGroups`; no assertion changed |
| `eg-13-history`, `a ledger reconstructs the snapshot` | `history@1` | `history@2` |
| `eg-13-history`, helper `fromScratch` | a `rewire` replaces the edges | also drops `lineage` |
| `eg-review-regressions`, F1 and F1b | `x`, from a tombstone without a record, is `fresh` | `x` is unresolved; F1 ends with `x` declared a source |
| `eg-review-regressions`, F2 | tombstone without a record | the fixture says that `x` was a source; assertions unchanged |
| `eg-review-regressions`, F4 | the restored stale `x` is `fresh`, and `rewire` changes its dependencies | `x` is not fresh, and the same `rewire` changes nothing |

### Fixtures

[`test/eg-14b-lineage.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-14b-lineage.test.js). `test/fixtures/history-v1.json` holds ledgers recorded by the packed 0.2.0, with every answer it gave.

## 0.2 to 0.3: evidence about single nodes (EG-14)

This is an addition. A snapshot without the new field, and a change without it, give exactly what 0.2 gave.

If you had to keep a removal out of a snapshot, or declare the whole manifest complete, because one part of it was not readable, state what you know per node instead:

~~~js
const snapshot = {
  scope,
  complete: false, // still true: one partition was not read
  nodes: [
    { scope, id: 'retired', state: 'deleted', deletedFromVersion: '1', evidence: 'confirmedAbsent' },
    { scope, id: 'dark', version: null, evidence: 'unobserved', groups: [] },
    { scope, id: 'mirror', version: '1', evidence: 'observed', groups: [] },
    // ...
  ],
}
applyChanges(snapshot, [{ scope, id: 'old', kind: 'delete', from: '1', evidence: 'confirmedAbsent' }])
~~~

- `'observed'` promises two things: the version, and that the dependency list is the full one. If you saw only the version, leave the field out.
- `'confirmedAbsent'` needs a source other than the incomplete manifest: the owner said so, or a complete listing of that part shows it. "Not found" in a partial read, a lost permission, and a possible move are not evidence of absence. Use `loseVisibility` for those.
- A change to a node drops `'observed'`. State it again when you have looked again. In a ledger, append `{ type: 'coverage', complete: false, evidence: [{ id: 'mirror', evidence: 'observed' }] }`.

### Reserved keys

| Key | Where | Accepted values | Otherwise |
| --- | --- | --- | --- |
| `evidence` | live node | absent, `'observed'`, `'unobserved'`, each only where it does not contradict the node | `invalid node` |
| `evidence` | tombstone | absent, `'confirmedAbsent'` | `invalid node` |
| `evidence` | change | absent, `'confirmedAbsent'` on `kind: 'delete'` | `invalid change` |

If you stored one of these keys as private metadata, or one of the keys of EG-14b, rename it first. A 0.2 ledger that contains one of them in its baseline, in a change or in a declared node fails to migrate with `invalid ledger`, whatever the value: 0.2 ignored the key, and reading it now would change an answer that 0.2 gave.

### Types

`from` in `EffectiveDeleteChange` is `string | null`. It is `null` only when the change was a `ConfirmedAbsenceChange`, a removal of a node whose version was not known. The type of an ordinary `DeleteChange` still needs a string.

### Fixtures

[`test/eg-14-evidence.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-14-evidence.test.js). No earlier assertion changed for EG-14.

## 0.2 to 0.3: optional append-only ledger file adapter (EG-15)

This is an additive optional subpath export (`open-evidence-graph/ledger-file`). The main entry point (`open-evidence-graph`) is unchanged, stays browser-safe with zero `node:*` imports, and keeps its synchronous in-memory API usable alone.

If you previously serialized an in-memory `history@2` `HistoryLedger` with `JSON.stringify` and `writeFileSync`, convert it into a `ledger-file@1` file by creating from `storedLedger.baseline` with the same `shape` and `checkpointInterval`, then stripping the stored `revision` key from each event before calling `append`:

~~~js
import { createLedgerFile, openLedgerFile, recoverLedgerFile } from 'open-evidence-graph/ledger-file'

// Import an existing in-memory history@2 ledger (with no `migration` event):
const handle = await createLedgerFile('./lab.eglf', storedLedger.baseline, {
  shape: storedLedger.shape,
  checkpointInterval: storedLedger.checkpointInterval,
})
if (storedLedger.events.length > 0) {
  const inputs = storedLedger.events.map(({ revision: _rev, ...event }) => event)
  await handle.append(inputs, { expectedSequence: 0, commitId: 'import-1' })
}

// After restart, reopen and verify; recover explicitly only on `torn ledger tail`:
try {
  const reopened = await openLedgerFile('./lab.eglf')
  const { ledger } = await reopened.load()
} catch (err) {
  if (err.message === 'torn ledger tail') {
    await recoverLedgerFile('./lab.eglf', { mode: 'truncate', breakStaleLock: true })
  }
}
~~~

A migrated `history@1` ledger that holds a `{ type: 'migration', from: 'open-evidence-graph/history@1' }` event cannot be imported directly into `ledger-file@1` because `append` does not accept `migration` events; keep those ledgers in JSON, or start a new `ledger-file@1` file from the migrated head snapshot. Hard-linked ledger files (`nlink > 1`) are refused with `invalid path` (except an unfinished `createLedgerFile` sibling `<realPath>.init.<24-hex>` sharing `(dev, ino)`, which `recoverLedgerFile` or the next `append` unlinks under the writer lock); symlink aliases resolve to the target's real path and share its writer lock. If a cleaner crashes leaving `<realPath>.lock.recover` behind, default `clearStaleLedgerLock` refuses with `ledger locked`; recover explicitly with `clearStaleLedgerLock(path, { clearRecoveryLock: true })` once no cleaner is running, or `clearStaleLedgerLock(path, { force: true })` (covering both `<realPath>.lock` and `<realPath>.lock.recover`, including recycled PIDs) only after all writers and cleaners have stopped.

### New subpath exports

From `'open-evidence-graph/ledger-file'`: `LEDGER_FILE_FORMAT`, `createLedgerFile`, `openLedgerFile`, `inspectLedgerFile`, `recoverLedgerFile`, `clearStaleLedgerLock`.

### New fixed errors

`invalid path`, `invalid sequence`, `ledger file exists`, `ledger file not found`, `torn ledger tail`, `corrupt ledger file`, `sequence conflict`, `commit conflict`, `ledger locked`, `lock active`, `ledger io error`.

### Fixtures

[`test/eg-15-ledger-file.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-15-ledger-file.test.js). No earlier release test changed for EG-15. Within the unreleased EG-15 test file, round-2 review fixes replaced the round-1 assertion in `EG-15 R1-5 regression` sub-check `4b` (which previously asserted automatic recovery-lock reclamation by default `clearStaleLedgerLock`) with assertions verifying that default `clearStaleLedgerLock` refuses a dead recovery lock (`ledger locked`) while `clearStaleLedgerLock(..., { clearRecoveryLock: true })` clears it, and replaced the timing-sensitive R1-4 cleaner-race test with a barrier-ordered version asserting one exact outcome.

## 0.2 to 0.3: explorer (EG-16)

Nothing to do. The library is unchanged. In the explorer:

- `demo/model.js` still exports `SCENARIOS` with the same seven entries. The picker and the `scenario` parameter use the new `ALL_SCENARIOS`, which adds `evidence` and `lineage`.
- A view-model has new fields: `evidence` on list rows, graph nodes and the explanation; `unresolvedLineage` on graph nodes and the explanation; `next` on the explanation; and a `lineage` notice. No field was removed.
- `demo/app.js` imports two new files, `dom.js` and `edit-panel.js`, and `preview.js`. If you copy the page elsewhere, copy the whole folder.

No earlier assertion changed for EG-16.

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

New fields appear only in lifecycle-aware calls: the snapshot holds a tombstone, uses `generation`, `restoration` or `consumedGeneration`, sets `lifecycle: true` or `danglingReferences: 'report'`, or a change carries `kind`. Since 0.3, `lineage` and `evidence` count too. Set `lifecycle: true` to get the same result shape whether or not a tombstone is present. In TypeScript they are optional (`res.deletedInputEdges ?? []`).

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

**3. Downgrading to `complete: false` with `version: null`.** This still means "unknown", not "deleted": nothing is certified fresh and no alternative is preserved. If the removal is confirmed, use a tombstone, with `complete: true` or, since 0.3, with its own `evidence: 'confirmedAbsent'`. If it is not confirmed, the downgrade is the right representation and needs no change.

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
