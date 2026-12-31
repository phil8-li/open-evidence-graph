# Changelog

## 0.4.0 — unreleased

Not tagged, not published. Long-lived host hardening from two independent reviews of `0.3.0`. Steps to upgrade and rollback notes are in [docs/MIGRATION.md](docs/MIGRATION.md#03-to-04-long-lived-host-hardening).

### Changed

- **EG-19: `verifyHistoryLedger` checks against an independent replay, in one pass.** 100 nodes and 10,000 edits took 84 s and now take 1.6 s. The new `src/verify-ledger.js` is a second implementation of the event rules that shares none with the code that writes ledgers. Results and errors have the same shape. A damaged checkpoint can no longer be missed because verification itself evicted it from the cache first.
- `open-evidence-graph/ledger-file` uses the canonical serializer of `src/digest.js` instead of its own copy. Files are byte-for-byte the same; a test pins one written before the change.

### Fixed

- Discovery keeps same-line Markdown links and inferred filenames, flags unfinished syntax and unreadable entries, and follows deeply nested exports. Incomplete scans prevent certification and the CLI reports gaps.
- Certified reviews no longer request replacement. Versioned handles retain direct access to stale edges. The site budget counts staged bytes.
- Edgeless rewires switch evaluators. Checklists preserve explicit reviews, trace changes through cycles, recognize usable alternatives and label the remaining count as an upper bound.
- The CLI example creates its inputs, and preview rendering keeps the browser sandbox enabled.
- `compareHistoryPoints` reuses approval records from correction replay and keeps only the latest check per input during comparison. Repeated checks of a wide node no longer accumulate an array per check in the comparison.
- `compareHistoryPoints` now reports `approvalReverified` only when effective `reverify` events cover every previously flagged input at its current version and generation. A withdrawn lapse or a check that no longer matches goes in `approvalEvidenceRemoved` when the flag clears. A node can still be stale.
- **Corrections no longer fabricate approvals or `observed` certificates, without bloating stored events or blowing up across repeated corrections (EG-OPUS-01, EG-A1-02, EG-A1-06, EG-A1-09, EG-A2-01, EG-A2-02, EG-A3-01, EG-A3-02).** When an earlier revision is corrected, replaying a later `reverify` or `coverage` (`observed`) derives the exact as-recorded approvals or observed node state from that event's own as-recorded timeline `(revision - 1, sourceKnownAt)` (falling back to lapsing targeted edges / dropping `'observed'` if derivation is not possible). Derived values are memoized per `(revision, sourceKnownAt)` across the entire top-level operation — including nested replays, correction probes, and one call-local scratch memo across all uncached views in `verifyHistoryLedger` (separate from `L.cache.derivedApprovals` so cached-vs-scratch verification stays independent) — while a lockstep tracker advances within each correction epoch (`O(E)` within one epoch and per correction append on a kept ledger; `O(E * (C + 1))` across `C` distinct correction epochs on a cold replay, never exponential `O(2^C)`; `O(R^2)` replay in `verifyHistoryLedger` regardless of `C`). Stored `reverify` and `coverage` events omit bulky `approved`/`observed` copies by default (keeping 200 reverifies of a 2,000-input approval at 10 KB instead of 23.8 MB), while continuing to accept and validate explicit `approved`/`observed` using key-order-independent `canonicalJson`. This also handles stored 0.3 ledgers uniformly without leaving older approvals behind. Retained heap of the carried `derivedApprovals` memo on kept ledgers after a correction is documented with measured figures in `docs/ARCHITECTURE.md` and `docs/BENCHMARKS.md`.
- **Causal witnesses in `evaluateAlternatives` and `validateSnapshot` (EG-R1-01, EG-OPUS-03, EG-R1-02, EG-R1-03, EG-OPUS-08, EG-A1-03, EG-A1-07).**
  - A disturbed edge inside a *satisfied* `any-of` group no longer hijacks `via`, `origin`, `reasons`, `deletedUpstream`, or tombstone `affected` membership (including `reasons` on single-group changed nodes; see `docs/MIGRATION.md`).
  - On an incomplete manifest, an affected node of unknown version (`version: null`) whose groups are all satisfied still reports its disturbed input in `origin` and `reasons`.
  - Every `provenInvalid: true` entry now traces `via` exclusively through `provenInvalid: true` predecessors (fixing both dangling-reference vs. update ties on complete manifests and unconfirmed vs. confirmed tombstone ties on incomplete manifests).
  - Unresolved cycles now seed source SCC members (iterative Kosaraju, O(V + E)) before downstream nodes, eliminating orphan `via: null, origin: null` roots on incomplete manifests and disconnected roots on reverse-ordered cycles.
- **Single-read, no-aliasing, and strict top-level ledger validation (EG-OPUS-09, EG-R1-07, EG-R1-06).** `migrateHistoryLedger` reads a `history@2` ledger's top fields once; `appendHistory(deserialized, [])`, `replayCorrections(deserialized, [])`, and `migrateHistoryLedger(deserializedV2)` return frozen copies that share no structure with mutable caller inputs; unknown top-level ledger keys are rejected with `invalid ledger`.
- **Append latency and strict-mode scaling at 2,000–4,000 nodes and 5,000–10,000 events (EG-R1-04, EG-OPUS-07, EG-A1-09).** Pinned head snapshot and LRU checkpoint eviction in `src/history.js`, skipped wasted intermediate checkpoints during long replays, lazy incoming-edge indexing (`edgesByInput`) for O(degree) `strictApprovals` lapsing, eliminated redundant `cloneJson`/`Object.defineProperty` overhead and O(N) `deepFreeze` on appends, and added a handle-local SHA-256 verified prefix cache + incremental delta scan in `open-evidence-graph/ledger-file`. Host-shaped ledgers with an approval over all nodes stay at 0.8 MB (2k/5k) and 1.6 MB (4k/10k) with `strictApprovals` CPU cost within ~0–14% of plain mode.
- **Explorer preview (`demo/`):** clicking `#edit-complete` while a typed edit in `#edit-version` or `#edit-approved-*` is still pending now flushes the typed edit instead of discarding it (EG-R1-05); `demo/preview.js` matches exact declared whitespace node IDs before trimming and reports missing `formerGroups` dependencies in `problemOf` before `perform` throws (EG-R1-08).

### Added

- **EG-17: Review checklist planner (`planReview`) and CLI (`open-evidence-graph checklist`).** Computes an upstream-first ordered review plan separating `mustCheck`, `afterUpstream` (with `clearsIfUnchanged` certified only after frontier re-verification and re-evaluation), and `blocked`, plus `needsConfirmation` for inferred-only items.
- **EG-18: Incremental evaluator handle (`createIncrementalGraph`).** Browser-safe persistent handle for repeated speculative and committed edits across all three shapes (including cycles and `any-of` alternatives), matching the full evaluators bit-for-bit with budgeted fallback reported via `stats().mode`.
- **EG-20: Optional workspace discovery subpath (`open-evidence-graph/discover`).** Read-only, symlink-safe scanner (`discoverGraph`, `confirmInferredEdges`) for Markdown, `package.json`, and `Makefile`. Heuristic relationships stay in `inferredEdges` outside `graph` until explicitly confirmed or rejected (no bulk confirm-all).
- **EG-21: Onboarding, tarball packaging, and reproducible OG rendering.** Separated `node demo/serve.mjs` from the sequential `README.md` setup block, moved the string-dependency approval-persistence warning before examples, added a self-contained "change one file, see the checklist" first example verified in CI inside an empty directory, excluded `docs/HANDOFF.md` from npm tarballs (updating packed doc links to GitHub), and added `scripts/render-og.mjs` to render `site/og.svg` into 1200x630 `site/og.png`.
- **EG-22: Two-folder comparison (`compareDirectories` and `open-evidence-graph compare`).** Added `compareDirectories(oldDir, newDir, options?)` in `'open-evidence-graph/discover'` and `open-evidence-graph compare <old-dir> <new-dir>` in `cli.js`. Compares raw SHA-256 hashes, plans review on the old folder's graph, models removed files as `loseVisibility` (never deletion), detects possible moves and unchanged derived outputs (`unchangedDerived`), treats new-folder-only links as inferred edges requiring confirmation, and refuses `--assume-complete`.
- **EG-23: Unread file reporting (`unread`) and scanner honesty.** Added sorted `unread` (`'unsupported-format'`, `'not-text'`, `'symlink'`) to `discoverGraph` with strict completeness (any unread entry keeps `graph.complete` false, changing the single defect-pinning assertion at `test/eg-20-discover.test.js:378`; see `docs/MIGRATION.md`); added UTF-8/UTF-16 BOM and no-BOM UTF-16 decoding, full-buffer NUL checks, `package.json` `imports`/`browser`/`style`/`.` handling, explicit `Makefile` `make-rule` edges and dynamic-syntax reporting, Markdown list-fence/unclosed-block/front-matter/HTML-link/bare-space/Unicode fixes, `inferredInputs` certification withholding in `planReview`, and CLI `--help`, plain-language unread/zero-change/zero-dependent output, `--changed` path normalization, BOM-tolerant JSON, and fixed non-leaking error hints.
- **EG-24: 30-file real-world corpus and 5-minute onboarding verification.** Added a 30-file SHA-256-pinned real-world corpus (`187,439` bytes across ten formats with provenance and upstream licenses, 0 privacy leaks) under `test/fixtures/real-files/`, published the verified 30-file before/after verdict table in [docs/REAL-FILES.md](docs/REAL-FILES.md) (0 wrong-and-certain answers), and restructured `README.md` with explicit scope, `compare` and `checklist` quickstarts, CLI flag reference and JSON shapes, and output glossary.
- **`strictApprovals: true` opt-in and edge `lapsed: true` tracking (EG-OPUS-02, EG-A1-01).** On a snapshot or `createHistoryLedger(baseline, { strictApprovals: true })`, any `update`, `loseVisibility` of a version that differs from `consumedVersion` (including stale baselines, stale rewires, or corrected reverifies), or `regainVisibility` at a different version marks approvals targeting that node as `lapsed: true` (including edges remembered on tombstones), so a later reversion (`1 -> 2 -> 1`, or through lost visibility) never silently reinstates an approval until `reverifyInputs` or `rewireInputs`. Clean `loseVisibility -> regainVisibility` at an unchanged approved version keeps its approval.
- **Browser-safe chained SHA-256 ledger integrity (EG-OPUS-04, EG-R1-06, EG-A1-04, EG-A1-05).** New export `computeLedgerDigest(ledger)` (pure-JS FIPS 180-4 SHA-256 in `src/digest.js`, zero `node:*` imports; always computes from the ledger's actual baseline and events unless this module computed the entire chain), opt-in `createHistoryLedger(baseline, { integrity: true })` (detects accidental in-place damage), and `verifyHistoryLedger(ledger, { expectedDigest?, expectedHead? })` (required, with values stored apart from the ledger JSON, to detect removed tail events, stripped `integrity` blocks, or deliberate edits).
- **`preserveConfirmedAbsences: true` opt-in on `coverage` events (EG-OPUS-05).** Carries `evidence: 'confirmedAbsent'` onto existing confirmed tombstones when transitioning from `complete: true` to `complete: false`.

## 0.3.0 — unreleased

Not tagged, not published. Steps to upgrade are in [docs/MIGRATION.md](docs/MIGRATION.md#02-to-03-dependencies-of-a-node-that-comes-back-eg-14b).

### Fixed

- **EG-14b: A derived node that was deleted and restored came back looking like a source.** It could be certified fresh, and an edit of its former inputs did not reach it. A tombstone now records the node's dependencies, and a `restore` to exactly the deleted version puts them back as they were approved. Every other return, and every `reappear`, has `lineage: 'unresolved'` until its dependencies are declared. This is a behavior change and it is on by default.

- A stored ledger with an event that no caller could have appended (an unknown type or key, or a correction that holds anything but an ordinary event) is refused with `invalid ledger`. 0.2 read an unknown type as an event that does nothing.
- Event properties, the kind of a change in `applyDeletion`, and the ledger in `replayCorrections` are read once. An accessor could store a label that was not JSON, or have a change applied that was not the one checked.
- A hole in an array is refused as a bad element by the snapshot helpers and the ledger.
- **EG-16, explorer:** the keyboard focus fell back to the page after six actions (loading from the empty or failed screen, reaching the first or last revision, Clear, Compare on a large snapshot); text on selected rows was under 4.5:1 and field edges under 3:1; reasons and long ids in the list were cut; the page scrolled sideways in WebKit at 760 px and below; a comparison, a rejected what-if and a recovery were announced twice; the skip link led nowhere on the empty and failed screens.

### Added

- **EG-16: Explorer review pass and an editable preview.**
  - "Edit a copy" opens a preview of the snapshot on screen. Versions, evidence, dependency groups, approved versions, deletions, returns and new nodes can be edited, and the result is recomputed by the library after each edit. Undo, redo, reset, discard, and "Bring it back" after a discard. The copy is marked as a preview in every part of the page. It is never written to the history or to storage; only "Export copy as JSON" writes a file, and the file says that it is an edited copy.
  - An invalid value stays in its field with the reason next to it, and the last valid result stays on screen.
  - The list, the graph and the explanation show the evidence of each node and unresolved lineage in words and with an icon, and the explanation gives the next step.
  - Two scenarios: `evidence` and `lineage`.
  - `scripts/browser-check.mjs` and `.github/workflows/browsers.yml`: axe, keyboard, focus, announcements, recovery and the preview in Chromium, Firefox and WebKit. Checkout tooling, not packed.
- **EG-15: Optional append-only ledger file adapter (`open-evidence-graph/ledger-file`).**
  - New Node-only subpath export (`ledger-file.js`, `ledger-file.d.ts`). The main entry point (`index.js`, `src/`) stays browser-safe with zero `node:*` imports and remains usable alone.
  - Exports `LEDGER_FILE_FORMAT`, `createLedgerFile`, `openLedgerFile`, `inspectLedgerFile`, `recoverLedgerFile`, and `clearStaleLedgerLock`.
  - Binary-framed local append-only format (`open-evidence-graph/ledger-file@1`) with monotonic sequence numbers, byte lengths, 4-byte header checksum, 32-byte SHA-256 record checksum/hash chain (`previousHash`), owner-only file permissions (`0o600`), and write -> `fsync` -> acknowledge ordering (including `fsync` before acknowledging idempotent duplicates).
  - Explicit recovery for a torn final commit record (`recoverLedgerFile` with `mode: 'truncate'` or `'ignore'`); `openLedgerFile` refuses torn tails (`torn ledger tail`) and corruption anywhere else (including byte loss inside an earlier record when a later intact frame follows) refuses both open and recovery (`corrupt ledger file`) without modifying the file.
  - Concurrency control via optimistic `expectedSequence` plus an exclusive `O_CREAT | O_EXCL` writer lock derived from the canonical real path (`<realPath>.lock`, with hard links refused as `invalid path` while finishing any unfinished `createLedgerFile` temp unlink under the writer lock), lock-token re-verification before writing/truncating/releasing, and mutually exclusive stale-lock clearing (`clearStaleLedgerLock`, with explicit `clearRecoveryLock` and `force` operator overrides, safe only when a person runs them after every other cleaner has stopped).
  - Idempotent commits via `commitId`: identical ID and content `fsync` the ledger and return `{ committed: false, duplicate: true }`; same ID with different content throws `commit conflict`.
  - Deterministic prefix replay (`replayPrefix`) and integrity + internal replay self-consistency verification (`verify`).
  - Fixed error messages without caller data: `invalid path`, `invalid sequence`, `ledger file exists`, `ledger file not found`, `torn ledger tail`, `corrupt ledger file`, `sequence conflict`, `commit conflict`, `ledger locked`, `lock active`, `ledger io error`.
- **EG-14: Evidence about single nodes.** A node can state `evidence: 'observed'`, `'unobserved'` or, on a tombstone, `'confirmedAbsent'`. One incomplete snapshot can now hold a removal that was confirmed independently, a part that nobody could read, and an alternative that is still certified. `complete` keeps its meaning, and a snapshot without the field gives the 0.2 result.
  - A `delete` change can carry `evidence: 'confirmedAbsent'` and is then accepted on an incomplete manifest. With it, `from: null` is accepted for a node whose version was not known.
  - A ledger `coverage` event can carry `evidence` for single nodes.
  - Contradicting statements are refused with `invalid node`.
- `formerInputs` and `formerGroups` on tombstones, `lineage: 'unresolved'` on live nodes, the cause `unresolvedLineage`, and `unresolvedLineageNodes` in results that have any.
- `rewireInputs(graph, { id, inputs | groups })`: declare what a live node depends on. The snapshot counterpart of the ledger's `rewire` event.
- `migrateHistoryLedger(ledger)`: upgrade a ledger that 0.2 recorded without changing any answer 0.2 gave.
- `migrateToTombstoneSnapshot` option `unresolvedRestorations`, for snapshots in which 0.2 already restored a node.
- Fixed error `ledger needs migration`.

### Changed

- New ledgers have the format `open-evidence-graph/history@2`. A `history@1` ledger must be migrated first.
- `compareHistoryPoints` lists a node in `dependenciesChanged` when its lineage became known or unknown.
- The explorer shows unresolved lineage and evidence, and migrates a pasted 0.2 ledger.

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
