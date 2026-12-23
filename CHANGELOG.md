# Changelog

## 0.2.0 — 2026-12-23

Not tagged, not published. `0.2.0` covers everything after the tag `v0.1.0` (`597447f`), including EG-05..EG-07, which were merged to `main` without a version bump. No tag was moved and no history was rewritten. See [docs/MIGRATION.md](docs/MIGRATION.md#versions-and-tags).

### Added

- **EG-08: Deletion is a first-class change.**
  - Deletion change `{ scope, id, kind: 'delete', from, tombstoneAt? }` and tombstone node `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }` in `impact`, `validateSnapshot`, `evaluateAlternatives`, `explainImpact`, and `iterateCausalPaths`.
  - Pre-delete impact semantics, with witnesses rooted at deleted nodes and causes `deletedNode`, `deletedInput`, `deletedUpstream`.
  - `deletedInputEdges` and `danglingReferences`, reported apart from `staleEdges` and `unknownVersionEdges`.
  - `provenInvalid` for a confirmed absent prerequisite. Version changes stay `possibleImpact`.
  - Snapshot policy `danglingReferences: 'report'` and opt-in `lifecycle: true`.
  - `applyDeletion` and `migrateToTombstoneSnapshot`.
  - Fixed error `unconfirmed deletion` for a deletion on an incomplete manifest.
- **EG-09: Restoration is not regained visibility.**
  - Change kinds `restore`, `reappear`, `regainVisibility`, `loseVisibility`.
  - Node `generation` and `restoration`; edge `consumedGeneration`.
  - `restoredInputEdges` and `approvalInvalidated`. A node that comes back never reinstates an approval, even at the identical version.
  - `applyChanges` and `reverifyInputs`.
- **EG-10: Complex alternatives.**
  - `possibleImpactNodes` and `uncertifiedNodes`, which with `fresh` and `provenInvalidNodes` list every node exactly once.
  - `grounding`: one finite support per fresh node.
- **EG-11: Explorer** under `demo/`: graph and list views, "Why affected?" panel, as-of revision scrubber, truncation banners.
- **EG-12: Scale and bounds.** Stress tests for deep chains, wide fan-out and dense diamonds. Two-prototype experiment under `prototypes/`, reported in `docs/BENCHMARKS.md`.
- **EG-13: History ledger.** `createHistoryLedger`, `appendHistory`, `reconstructAsOf`, `compareHistoryPoints`, `replayCorrections`, `verifyHistoryLedger`. Fixed errors `invalid event`, `invalid correction`, `invalid revision`, `invalid ledger`.
- **EG-05..EG-07** (on `main` since `c232beb`, first versioned here): `validateSnapshot`, `evaluateAlternatives`, `iterateCausalPaths`, `explainImpact`, `DEFAULT_EXPLAIN_LIMITS`.
- `docs/MIGRATION.md`, `docs/BENCHMARKS.md`, `docs/ABOUT.md`, `CHANGELOG.md`.

### Fixed before release

Found by an independent review of this branch (see `docs/HANDOFF.md`):

- A restored node could match an edge that already claimed a later generation, clearing a consumer without re-verification. The new generation is now above every claim.
- A snapshot holding only tombstones lost its shape in `applyChanges`.
- A deeply nested or cyclic event payload overflowed the stack instead of failing with `invalid event`.
- `appendHistory` on a deserialized ledger froze and aliased the caller's objects.
- `compareHistoryPoints` reported `approvalReverified` when the flagged input was deleted again, the consumer was deleted, or the edge was dropped. Those cases are now in `approvalEvidenceRemoved`.
- An un-annotated snapshot holding a tombstone resolved to the 0.1 TypeScript overload, whose `provenInvalid` is the literal `false`.

### Changed

- `npm test` runs `index.test.js` and `test/*.test.js` with `node --test`.
- CI matrix: Node `22.12.0`, `22`, `24`.
- Reserved keys, whose unknown values are now rejected: `kind` (change); `state`, `generation`, `restoration` (node); `consumedGeneration` (edge); `lifecycle`, `danglingReferences` (graph).
- The tarball now includes `demo/` and `CHANGELOG.md`.

### Compatibility

- Every 0.1 call returns a deep-equal result and the same error messages. 0.1 TypeScript types are unchanged; lifecycle-aware calls resolve to new overloads.
- `index.test.js` is unchanged.

## 0.1.0

Tag `v0.1.0` (`597447f`). EG-01..EG-04: `impact(graph, changes)`.
