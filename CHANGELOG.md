# Changelog

## Unreleased

### Added

- **EG-08: Deletion is a first-class change.**
  - Deletion change `{ scope, id, kind: 'delete', from, tombstoneAt? }` and tombstone node `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }` in `impact`, `validateSnapshot`, `evaluateAlternatives`, `explainImpact`, and `iterateCausalPaths`.
  - Pre-delete impact semantics, with witnesses rooted at deleted nodes and causes `deletedNode`, `deletedInput`, `deletedUpstream`.
  - `deletedInputEdges` and `danglingReferences`, reported apart from `staleEdges` and `unknownVersionEdges`.
  - `provenInvalid` for a confirmed absent prerequisite. Version changes stay `possibleImpact`.
  - Snapshot policy `danglingReferences: 'report'` and opt-in `lifecycle: true`.
  - `applyDeletion` and `migrateToTombstoneSnapshot`.
  - Fixed error `unconfirmed deletion` for a deletion on an incomplete manifest.
  - `docs/MIGRATION.md`.

### Changed

- `npm test` now runs `index.test.js` and `test/*.test.js` with `node --test`.
- `kind` (change), `state` (node), `lifecycle` and `danglingReferences` (graph) are reserved keys. Unknown values are rejected.

### Compatibility

- Every 0.1 call returns a deep-equal result and the same error messages. 0.1 TypeScript types are unchanged.
