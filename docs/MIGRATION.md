# Migration

## 0.1 to EG-08 (deletion and tombstones)

### What does not change

Every call that was valid in 0.1 returns a result deep-equal to 0.1, and every call that failed in 0.1 fails with the same message. This covers `impact`, `validateSnapshot`, `evaluateAlternatives`, `explainImpact`, and `iterateCausalPaths`.

- The 0.1 TypeScript types are unchanged. A 0.1-typed call still resolves to the 0.1 result type, where `provenInvalid` is the literal `false`.
- [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) is byte-for-byte unchanged and passes.
- An edge to an undeclared node still fails with `unresolved edge` unless the snapshot opts in.

### Reserved keys

0.1 ignored unknown keys. Four keys now have meaning and unknown values are rejected:

| Key | Where | Accepted values | Otherwise |
| --- | --- | --- | --- |
| `kind` | change | absent, `'update'`, `'delete'` | `invalid change` |
| `state` | node | absent, `'live'`, `'deleted'` | `invalid node` |
| `danglingReferences` | graph | absent, `'reject'`, `'report'` | `invalid graph` |
| `lifecycle` | graph | absent, `false`, `true` | `invalid graph` |

If your 0.1 inputs carried one of these keys as private metadata, rename it before upgrading.

### New result fields

New fields appear only in lifecycle-aware calls: the snapshot holds a tombstone, sets `lifecycle: true` or `danglingReferences: 'report'`, or a change carries `kind`. Set `lifecycle: true` to get the same result shape whether or not a tombstone is present. In TypeScript they are optional (`res.deletedInputEdges ?? []`).

| API | Added in lifecycle-aware calls |
| --- | --- |
| `impact` | `affected[].cause`, `deletions`, `danglingReferences` |
| `validateSnapshot` | `deletedInputEdges`, `danglingReferences`, `tombstones`, `hasDeletedInputs`, `hasDanglingReferences`, `affected[].deletedInputs`, `affected[].danglingInputs` |
| `evaluateAlternatives` | `deletedInputEdges`, `danglingReferences`, `tombstones`, `provenInvalidNodes` |
| `explainImpact` | `deletedRoots`, `paths[].cause` |

In those calls `assessment` may be `'provenInvalid'` and `provenInvalid` may be `true`. `causes`, `reasons`, and `origin.kind` may carry `deletedNode`, `deletedInput`, `deletedUpstream`, or `danglingReference`.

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
