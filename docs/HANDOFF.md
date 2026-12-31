# Open Evidence Graph — engineering handoff

**State.** EG-01 through EG-24 plus 0.4.0 long-lived host hardening are implemented (418 tests across 23 files). Package version `0.4.0`. Zero runtime dependencies; modular ESM under `src/` (including browser-safe pure-JS SHA-256 in `src/digest.js`), re-exported by [index.js](../index.js), with strict NodeNext declarations in [index.d.ts](../index.d.ts), plus optional Node-only subpath exports `open-evidence-graph/ledger-file` ([ledger-file.js](../ledger-file.js), [ledger-file.d.ts](../ledger-file.d.ts)) and `open-evidence-graph/discover` ([discover.js](../discover.js), [discover.d.ts](../discover.d.ts)) and CLI ([cli.js](../cli.js)). `main` includes the unreleased 0.4.0 changes and the static site. No tag was made after `v0.1.0`, and nothing is published.

| Branch | Base | Contents |
| --- | --- | --- |
| `main` | | EG-01..EG-21, 0.4 hardening and static site, version `0.4.0` |
| `feat/real-files-corpus` | `main` | EG-22..EG-24 (two-folder `compare`, `unread` scanner honesty, 30-file real corpus, onboarding docs & site sync), version `0.4.0` |
| `feat/eg-14-per-node-evidence-and-lineage` | `main` | EG-14b, then EG-14, version `0.3.0` |
| `feat/eg-15-16-ledger-adapter-and-explorer` | `feat/eg-14-per-node-evidence-and-lineage` | EG-15 (optional append-only ledger file adapter), then EG-16 (explorer review pass and editable preview), version `0.3.0` |

**Reproduce and verify.**

~~~sh
npm ci
npm test
node example.mjs
npm run bench
npm pack --dry-run
node demo/serve.mjs
~~~

0.2.0 was verified on Linux x64 with Node `v22.12.0`, `v22.23.2` and `v24.23.0`: `138/138` tests, the example, the benchmark, the packed tarball in a clean ESM consumer, and a strict TypeScript NodeNext consumer with `exactOptionalPropertyTypes`. 0.3.0 was verified on macOS arm64. What was run, and what was not, is listed in [testing](TESTING.md#what-was-run).

## Where things are

| File | Purpose |
| --- | --- |
| `src/validation.js` | Shared boundary checks: graph shell, change kinds, tombstones, generations, dependency lists, lineage, evidence. Fixed error strings |
| `src/impact.js` | `impact` and the standard-shape builder used by `explain.js` (EG-01..04, 08, 09) |
| `src/versioned.js` | `validateSnapshot` (EG-05, 08, 09) |
| `src/alternatives.js` | `evaluateAlternatives`: both fixed points, proven-invalid, grounding (EG-06, 08, 09, 10) |
| `src/explain.js` | `iterateCausalPaths`, `explainImpact` (EG-07, 08, 09) |
| `src/lifecycle.js` | Working snapshots; `applyDeletion`, `applyChanges`, `reverifyInputs`, `rewireInputs`, `migrateToTombstoneSnapshot`; the lineage rules (EG-14b) |
| `src/history.js`, `src/digest.js`, `src/verify-ledger.js` | Ledger, as-of reconstruction, comparison, correction replay, independent verification (EG-13, EG-19); migration of 0.2 ledgers (EG-14b); correction-safe `reverify`/`coverage`, `computeLedgerDigest`, and browser-safe SHA-256 integrity chains (0.4) |
| `src/checklist.js`, `src/review-order.js` | Review checklist planner `planReview` and upstream-first ordering with `inferredInputs` certification withholding (EG-17, EG-23) |
| `src/incremental.js`, `src/incremental-lfp.js` | Browser-safe incremental graph evaluator `createIncrementalGraph` (EG-18) |
| `ledger-file.js`, `ledger-file.d.ts` | Optional Node-only subpath (`open-evidence-graph/ledger-file`): append-only file adapter, hash chain, recovery, locking, idempotency, prefix replay (EG-15) |
| `discover.js`, `discover.d.ts`, `cli.js` | Optional Node-only workspace scanner (`discoverGraph`, `confirmInferredEdges`, `compareDirectories`) and CLI (`checklist`, `compare`) with `unread` honesty (EG-20, EG-22, EG-23, EG-24) |
| `demo/` | Explorer (EG-11, EG-16). `demo/model.js` (views) and `demo/preview.js` (the editable copy) are DOM-free and tested in Node. `demo/app.js` and `demo/edit-panel.js` draw them |
| `scripts/browser-check.mjs` | Drives the explorer in real browsers (EG-16). Not packed |
| `prototypes/` | The rejected design and the experiment script (EG-12). Not packed, not imported by `src/` |
| `test/` | One file per ticket from EG-08 on. `index.test.js` holds EG-01..07 and is unchanged since 0.1 |

## How the pieces fit

1. **0.1 calls stay compatible (with documented 0.4 `evaluateAlternatives` fixes).** `impact`, `validateSnapshot`, `explainImpact`, and `iterateCausalPaths` keep their 0.1 code paths and return deep-equal 0.1 results. A call becomes lifecycle-aware only when it uses a tombstone, a change `kind`, a `generation` field, `lineage`, `evidence`, `lifecycle: true`, `strictApprovals: true`, or `danglingReferences: 'report'`. Only then are new result fields returned. In `evaluateAlternatives`, 0.4 fixes causal witnesses so disturbed edges in satisfied `any-of` groups do not hijack `via`/`origin`/`reasons` (including `reasons` on single-group changed nodes) and seeds reverse-ordered unresolved cycles from cycle members first (see [migration](MIGRATION.md)).
2. **Deletion (EG-08).** A deleted node is a root. Traversal claims everything downstream of deletions first, so those witnesses end at the deleted node. Edges into a tombstone are their own class. A confirmed absent prerequisite is `provenInvalid`; a version change is not.
3. **Restoration (EG-09).** A node that comes back has a higher `generation`. An edge approved against an earlier generation is `restoredInput` and its approval is invalid until `reverifyInputs`.
4. **Alternatives (EG-10).** Four disjoint node classes and one grounding step per fresh node.
5. **Lineage (EG-14b).** A tombstone records what the node depended on. Only a `restore` to exactly that version puts it back. Any other return is `lineage: 'unresolved'`, which every evaluator treats as "never a source" and only `rewireInputs` resolves.
6. **Evidence (EG-14).** On an incomplete manifest, `evaluateAlternatives` runs the grounding a second time over observed nodes only, and the proven-invalid fixed point starts at confirmed removals and passes through observed nodes only. With no evidence both are empty, which is the 0.2 answer.
7. **History (EG-13).** The ledger folds events over working snapshots from `src/lifecycle.js` and summarizes each point with the evaluators. Corrections are events; `knownAt` selects which ones a view sees.
8. **Explorer preview (EG-16).** A copy of the snapshot on screen gets a session of its own. Every edit is a call of the public library, so its rules about evidence, lineage and approvals hold in the copy. `problemOf` in `demo/preview.js` only puts a refusal into words; when a rule of the library changes, the oracle test in `test/eg-16-preview.test.js` fails until the words change too.

Design reasoning and rejected alternatives are in [architecture](ARCHITECTURE.md). Upgrade steps are in [migration](MIGRATION.md).

## Independent review

A separate reviewer agent, which did not write the code, attacked EG-08..EG-13 through the public contract with its own oracles. It reported one high, one medium and seven low findings; all nine are reproduced in `test/eg-review-regressions.test.js` or fixed in the docs.

| Finding | Severity | Outcome |
| --- | --- | --- |
| F1: an edge claiming a later generation than the tombstone matched the restored node, so a consumer was cleared without re-verification | high | fixed: the new generation is above every claim |
| F2: the standard shape clears a restoration once applied | medium | documented limit, pinned |
| F3: a snapshot with only tombstones lost its shape in `applyChanges` | low | fixed |
| F4: delete then restore turns a stale derived node into a source | low | documented limit in 0.2; fixed by EG-14b |
| F5: a deeply nested or cyclic event payload overflowed the stack | low | fixed: depth-bounded copy, `invalid event` |
| F6: appending to a deserialized ledger froze and aliased the caller's objects | low | fixed |
| F7: the impact summary classified an unreferenced tombstone differently per shape | low | fixed |
| F8: restoring at the largest safe generation overflowed | low | fixed: refused at the boundary |
| F9: two doc sentences omitted the generation fields from the lifecycle triggers | low | fixed |

A black-box audit found two more issues. First, `compareHistoryPoints` could report re-verification when evidence disappeared. `approvalReverified` requires a newly visible, effective check of each flagged input at its current version and generation. Other cleared flags, including withdrawn lapses, go in `approvalEvidenceRemoved`. Second, an unannotated snapshot holding a tombstone resolved to the 0.1 TypeScript overload. That overload now refuses nodes with lifecycle fields. An un-annotated edge with `consumedGeneration` still resolves to the 0.1 overload; it cannot produce `provenInvalid: true`, but the result has extra fields the 0.1 type does not list.

The fixes were not reviewed a second time.

### Review of EG-14b and EG-14, round 1

A reviewer from another model family reported five medium findings and one low. It found no wrong certificate or proof in its own oracles. All six were reproduced and fixed, and each is a group of tests in `test/eg-14-review-regressions.test.js`.

| Finding | Severity | Outcome |
| --- | --- | --- |
| R1-01: `unresolvedRestorations` left `evidence: 'observed'` on a node it marked, and every evaluator refused the result | medium | fixed: the mark ends the statement |
| R1-02: the evaluators accepted a tombstone record in the shape of another snapshot, and all functions accepted an empty one | medium | fixed: refused everywhere; the explorer converts or drops the record |
| R1-03: removing a node of unknown version wrote an empty record, which says "source" | medium | fixed: no record |
| R1-04: a stored ledger with an unknown event type was read as if the event did nothing; the migration accepted a ledger whose older views could not replay | medium | fixed: every stored event is checked, and the migration replays every timeline |
| R1-05: event properties and first array elements were read more than once | medium | fixed: read once; a test counts reads in every function |
| R1-06: unknown keys in a `coverage` statement were ignored; five lists of lifecycle triggers were incomplete | low | fixed |

The same mistakes were found in four more places and fixed with them: `applyDeletion` read `kind` twice, `replayCorrections` read the ledger twice, a ledger that somebody else froze was cached as trusted, and a 0.2 ledger with a key that 0.2 had ignored could migrate with a changed answer.

The reviewer's own scripts were run again on the fixed package and report none of the six findings. The fixes have not had a second review.

### Review of EG-15, round 1

An independent reviewer from another model family reported three high, two medium, and two low findings on `open-evidence-graph/ledger-file`. All seven were reproduced and fixed, with minimized regression tests added to `test/eg-15-ledger-file.test.js`.

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG15-R1-1: writer lock derived from unresolved path string allowed symlink or hard-link aliases to take two locks and lose acknowledged commits | high | fixed: resolve canonical real path via `fs.realpathSync` across all entry points and handle methods; refuse hard-linked ledger files (`nlink > 1`) with `invalid path` |
| EG15-R1-2: duplicate `commitId` retry acknowledged without `fsync`, so a retry after a failed `fsync` or crash between write and `fsync` could acknowledge unsynced bytes | high | fixed: call `fs.fsyncSync(fd)` before returning duplicate result and throw `ledger io error` on failure |
| EG15-R1-3: missing contiguous bytes inside earlier record `N-1` caused `remaining < frameLength` and reported `tornTail`, allowing recovery to drop intact acknowledged record `N` | high | fixed: scan leftover bytes for any later complete checksum-valid frame and validate partial payload prefix/UTF-8/control bytes and partial trailer before reporting `tornTail` |
| EG15-R1-4: unguarded `unlinkSync` on a stale recovery lock allowed two cleaners to race and delete a live writer's lock | medium | fixed: atomic `renameSync` to a unique claim path + `(dev, ino, token)` verification with `linkSync` restore if replaced; writers also re-verify lock `(dev, ino, token)` before writing/truncating |
| EG15-R1-5: 10 of 17 single-fault mutants survived `test/eg-15-ledger-file.test.js` | medium | fixed: added tests catching all 16 real-fault mutants plus 3 new mutants (19/19 caught); described `verify()`'s internal prefix cross-check accurately without overclaiming |
| EG15-R1-6: boundary-aligned truncation and zero-filled power-loss tails not documented under "What is not covered" | low | fixed: documented both limits, host `(sequence, headHash)` check, and manual operator recovery in `docs/ARCHITECTURE.md` |
| EG15-R1-7: `docs/MIGRATION.md` lacked a working stored-`HistoryLedger` conversion snippet and linked to a wrong repository URL | low | fixed: added working `revision`-stripping conversion snippet, noted `migration`-event exclusion, fixed link to `open-evidence-graph` |

### Review of EG-15, round 2

A second independent review reported three medium findings (plus two round-1 low findings already fixed in round 1). All three medium findings were reproduced and fixed, with minimized regression tests added to `test/eg-15-ledger-file.test.js`.

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG15-R2-1: `SIGKILL` in `createLedgerFile` between `linkSync` and `unlinkSync` left `nlink === 2` with sibling `.init.<hex>`, permanently refusing all entry points with `invalid path` and causing transient `invalid path` for concurrent readers | medium | fixed: allow `nlink === 2` only when the sole second link is a sibling `<basename>.init.<24-hex>` with identical `(dev, ino)` (or transient unlink finishing before re-stat), finish unlinking `.init.<hex>` under the writer lock in `recoverLedgerFile`/`append`, clean orphan `.init.<hex>` in `createLedgerFile`, keep refusing all other hard links and `.init.<hex>` as a direct path; added child-process `SIGKILL` tests at all 4 create steps and 25 concurrent-create polling runs |
| EG15-R2-2: automatic reclamation of `<realPath>.lock.recover` via rename-check-restore allowed a missing-lock window producing either an orphaned live recovery lock or a lost commit, and `force: true` did not cover a recycled cleaner PID | medium | fixed: removed automatic reclamation of `<realPath>.lock.recover` so cleaners remain strictly mutually exclusive; added explicit `clearStaleLedgerLock(path, { clearRecoveryLock: true })` for a dead recovery lock and extended `force: true` to clear both `.lock` and `.lock.recover` (documented as safe only when no writer or cleaner runs); added both interleavings and recycled-PID tests |
| EG15-R2-3: R1-4 cleaner-race test had a 50 ms timing race that flaked under load on Node 22.23.5; `recoverLedgerFile` lock re-check lacked a direct test; `verify()` prefix comparison was over-described | medium | fixed: replaced sleep with barrier-ordered handoff asserting one exact outcome (50/50 pass under load); added direct tests for `recoverLedgerFile` lock re-check before truncate, `safeRemoveInspectedLock` displaced-lock compare/restore, and raw control byte rejection (19/19 single-fault mutants caught); documented `verify()` prefix loop honestly as an internal self-consistency check |

A third review approved the round-2 fixes on 2026-12-24 with three low findings. It found no lost acknowledged commit in 182 kill points and 569 random kills.

| Finding | Severity | Status |
| --- | --- | --- |
| EG15-R3-1: concurrent `clearRecoveryLock: true` calls can still lose an acknowledged commit, and the docs did not say so | low | documented here, in the types, README and architecture; the risk stays |
| EG15-R3-2: `createLedgerFile` deletes a ledger that was given a reserved `.init.<24 hex>` name | low | the name pattern is documented as reserved |
| EG15-R3-3: three safety checks had no test that fails without them | low | fixed: `EG-15 R3-3 regression` |

### Self-review of EG-16

No independent reviewer has looked at EG-16 yet. A probe of the unchanged explorer and the browser check found these, all fixed and all kept as checks:

| Finding in the explorer before EG-16 | Severity |
| --- | --- |
| The focus fell back to the page after six actions: loading from the empty or the failed screen, the first and last revision, Clear, Compare on a large snapshot | medium |
| Text on a selected row, revision or filter was under 4.5:1; the edges of fields were under 3:1 | medium |
| The evidence of a node was only in the explanation, and unresolved lineage had no next step | medium |
| The reason in a list row and long ids were cut off | medium |
| WebKit scrolled the page sideways at 760 px and below, because of long names in the compare fields | medium |
| A comparison, a rejected what-if and a recovery were announced twice; the skip link led nowhere on the empty and failed screens | low |

While the preview was built, the browser check also caught a lost click (leaving a field redrew the list under the pointer) and a checkbox that switched itself back. Both are checks now.

### Independent reviews of 0.3.0 (fixed in 0.4.0)

Two independent reviewers attacked `7717a3a` from the perspective of a long-lived alternatives-shaped host ledger. Every confirmed HIGH, MEDIUM, and LOW finding was reproduced with failing tests first and fixed in `0.4.0` (`test/eg-review-04-regressions.test.js` and `scripts/browser-check.mjs`):

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG-OPUS-01: corrections before `reverify` or `coverage` (`observed`) silently approved/certified the corrected state | high | fixed: replay uses explicit `approved` and `observed` records or derives them from the as-recorded timeline for compact events, including 0.3 ledgers |
| EG-OPUS-02: applied version reversion (`1->2->1` or `1->2->lose->regain(1)`) cleared stale edges without `reverifyInputs` | high | fixed via opt-in `strictApprovals: true` and edge `lapsed: true` (default applied-reversion limit also documented) |
| EG-R1-01 / EG-OPUS-03: disturbed edge in a satisfied `any-of` group hijacked `via`, `origin`, `reasons`, `deletedUpstream`, and tombstone `affected` | high / medium | fixed: precompute `unsatisfiedGroups` and causal inputs before tombstone pull-in and witness traversal |
| EG-R1-02: `provenInvalid: true` entry could get `via` pointing to a `provenInvalid: false` node | high | fixed: compute `provenInvalidSet` first, guard BFS edges so non-`provenInvalid` nodes never claim `provenInvalid` nodes, and seed dangling `provenInvalid` roots before updates |
| EG-R1-03 / EG-OPUS-08: nodes downstream of an unresolved cycle declared earlier became orphan/disconnected roots; `via`+`origin` walk can loop on cycles | high / low | fixed: seed source SCCs (iterative Kosaraju) before downstream nodes; documented and tested host `seen`-set recipe for `origin` walks |
| EG-R1-04 / EG-OPUS-07: append latency > 250 ms at 2k/5k on cache-evicted, deserialized, and `ledger-file` paths | high / low | fixed: pinned head snapshot, LRU checkpoints, skip wasted intermediate checkpoints, single-pass clone/freeze, and SHA-256 verified prefix cache + incremental delta scan in `ledger-file` (all paths 32–162 ms at 2k/5k and 57–114 ms at 4k/10k) |
| EG-OPUS-04 / EG-R1-06: `verifyHistoryLedger` checked reconstruction only and returned `ok: true` on tampered replayable ledgers; accepted extra top-level keys | medium | fixed: rejected unknown top-level ledger keys; narrowed default docs/test title honestly; added browser-safe `computeLedgerDigest`, `{ integrity: true }`, and `verifyHistoryLedger(ledger, { expectedDigest, expectedHead })` |
| EG-OPUS-05: confirmed tombstone under `complete: true` dropped to `confirmed: false` after `coverage` `complete: false` | medium | fixed: added `preserveConfirmedAbsences: true` on `coverage` events, corrected `ARCHITECTURE.md` `'redundant'` wording, and tested `evidence: 'confirmedAbsent'` delete recipe |
| EG-OPUS-06: missing tests for stale `origin` in `evaluateAlternatives`, `coverage` `evidence: null` withdrawal, and cache bound | medium | fixed: added direct tests for stale `origin` and `evidence: null` withdrawal; documented cache bound (`1` pinned head + `16` LRU checkpoints, bound itself not directly white-box asserted) |
| EG-R1-05: clicking `#edit-complete` while a typed edit in `#edit-version` was pending silently discarded the edit | medium | fixed: flush pending typed edit on `#edit-complete` `change`, verified in Playwright Chromium and WebKit |
| EG-R1-07 / EG-OPUS-09: `migrateHistoryLedger(v2)` read top fields twice; no-op calls on deserialized ledgers returned caller's mutable object | medium / low | fixed: single-read `readLedgerFields`, frozen copy on deserialized no-ops, added v2 to read-count test |
| EG-R1-08: `demo/preview.js` trimmed whitespace node IDs and `problemOf` missed dangling `formerGroups` on restore | low | fixed: match exact declared ID before trimming; check `formerGroups` in `problemOf` |

### Independent review of 0.4.0, round 1 (attack-1)

An independent reviewer attacked the 0.4.0 candidate and reported four high and five medium findings. All nine were reproduced with failing tests first and fixed in `test/eg-review-04-regressions.test.js`:

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG-A1-01: `loseVisibility` under `strictApprovals` did not lapse already-stale edges (stale baseline, stale rewire, corrected reverify, tombstones), allowing false clearance on regain | high | fixed: `loseVisibility` lapses every edge (including tombstone former edges) whose `consumedVersion` is known and differs from `c.from`; tested in both `alternatives` and `versioned` shapes |
| EG-A1-02: skipping legacy 0.3 `reverify` after any correction left the older pre-reverify approval in place, causing false clearance when the input reverted | high | fixed: derive exact as-recorded approvals from `(revision - 1, sourceKnownAt)` with per-epoch lockstep tracking and `(revision, sourceKnownAt)` memoization (falling back to lapsing targeted edges if derivation fails); removed `'conservative'` wording |
| EG-A1-03: `versions.get(id) !== null` exclusion in `src/alternatives.js` turned affected unknown-version incomplete-manifest nodes into orphan `via: null, origin: null, reasons: []` roots | high | fixed: removed the exclusion and removed `version === null` exemptions from both test oracles (`eg-review-04-regressions` and `eg-08-oracle`) |
| EG-A1-04: `computeLedgerDigest` trusted unchecked `integrity.headDigest` after adopting or appending to a tampered stored ledger | high | fixed: track `cache.integrityVerified` (true only when this module computed the whole chain), always recomputing otherwise |
| EG-A1-05: docs claimed `{ integrity: true }` `'and/or'` external digest catches removed events and deliberate edits | medium | fixed: documented that `{ integrity: true }` detects accidental damage only and detecting dropped tails or deliberate edits requires external `{ expectedDigest, expectedHead }`; pinned both limits in tests |
| EG-A1-06: `JSON.stringify` comparison of `observed`/`approved` depended on JSON key order | medium | fixed: compare with `canonicalJson` in all three places; added sorted-key tests |
| EG-A1-07: compatibility statements missed single-group changed nodes with satisfied `any-of` groups and reverse-ordered cycles in `evaluateAlternatives` | medium | fixed: documented exact `evaluateAlternatives` exceptions in `MIGRATION.md`, `README.md`, `HANDOFF.md`, and `AGENTS.md`, and added direct test |
| EG-A1-08: 9 single-fault mutants survived and latency test relied on wall time (flaked under load) | medium | fixed: added direct tests for all listed behaviors and replaced flaky 250 ms wall-time checks with deterministic countable head-pin, checkpoint, and `ledger-file` prefix-cache assertions (19/19 mutants caught) |
| EG-A1-09: storing all `approved` inputs on every `reverify` grew ledgers O(V*K) (23.8 MB / 49 MB), and `strictApprovals` scanned all edges per update | medium | fixed: omit bulky `approved`/`observed` by default (deriving from as-recorded on corrected replay: 0.8 MB at 2k/5k, 1.6 MB at 4k/10k, 10 KB for 200 wide reverifies), added lazy incoming-edge index `ws.edgesByInput` (`strict` CPU within noise of plain), and published host-shaped benchmarks with and without `strictApprovals` |

### Independent review of 0.4.0, round 2 (attack-2)

A second independent review reported one high and one medium finding. Both were reproduced and fixed in `test/eg-review-04-regressions.test.js`:

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG-A2-01: nested replays inside `deriveAsRecordedEvent` passed `useCache = false`, causing `2^K` replay blowup on `K` interleaved `reverify`/correction pairs (including 0.3-written ledgers and `ledger-file`), while docs claimed one `O(E)` pass | high | fixed: thread `derivedMemo` keyed by `(revision, sourceKnownAt)` through nested replays, correction probes (carried into `nextCache` on success), and call-local memos in uncached verification; bounded `_replayStats.eventsReplayed` across 30 interleaved `reverify`/`coverage` rounds on kept, cold JSON, `verifyHistoryLedger`, and `ledger-file` paths; corrected complexity docs (`O(E)` per epoch and per kept-ledger correction append; `O(E * (C + 1))` across `C` distinct epochs on a cold replay) and published multi-correction benchmarks (`0–1 ms` CPU at 60 corrections, `17 ms` cold 0.3 40-correction open, `69 ms` CPU for 10th host correction at 2k/5k) |
| EG-A2-02: 4 safety behaviors from round 1 (`declare` and `rewire` edge-index updates under `strictApprovals`, replacement `reverify` derived at `sourceKnownAt` instead of `revision`, and `derivedApprovals` key including `sourceKnownAt`) had no failing test when mutated individually | medium | fixed: added regression tests covering `declare`/`rewire` indexing in both `alternatives` and `versioned` shapes, replacement `reverify` derivation at `sourceKnownAt`, and reading one `revision` at two `sourceKnownAt` values in both orders on one kept ledger; verified 4/4 single-fault mutants fail the suite |

### Independent review of 0.4.0, round 3 (attack-3)

A third independent review reported one medium and one low finding. Both were reproduced and addressed in `test/eg-review-04-regressions.test.js`, `src/history.js`, and the documentation:

| Finding | Severity | Outcome |
| --- | --- | --- |
| EG-A3-01: `verifyHistoryLedger` created a fresh empty `derivedMemo` on every uncached `pointAt(..., false)` call, making verification `O(R^2 * (C + 1))` with `C` corrections (54 s CPU at 1,100 events / 100 corrections; slower `LedgerFileHandle.verify()`), hidden by EG-A2-01's loose `<= 250_000` bound | medium | fixed: create one call-local `scratchMemo` in `verifyHistoryLedger` (and `migrateHistoryLedger`), kept separate from `L.cache.derivedApprovals`, and pass it through `pointAt` to every uncached `stateAt`; tightened EG-A2-01 verify bound to `<= 3 * R^2` (`16,412` replays for `R = 91`) and added `EG-A3-01` exact 3-way separation + `coverage` + `LedgerFileHandle.verify()` regression test; published `verifyHistoryLedger` (`3.4–3.7 s` CPU, `1.27–1.39 * R^2` replays at `C = 10..100`) and `LedgerFileHandle.verify()` (`431 ms` CPU at `C = 60`) figures in `docs/BENCHMARKS.md` |
| EG-A3-02: `docs/ARCHITECTURE.md` described only the bounded checkpoint cache and omitted `derivedApprovals`, an unbounded memo carried across appended ledgers after a correction (`O(reverifies * covered_inputs)`, up to `307 MB` at `P = 2` on 2k/5k) | low | documented `derivedApprovals` and its measured retention (`21–307 MB` across `P = 50..2` on 2k/5k, plus JSON round-trip release) in `docs/ARCHITECTURE.md`, `docs/BENCHMARKS.md`, and residual risks below |

## Residual risks and known limitations

- **The largest generation.** An edge or a tombstone may claim `Number.MAX_SAFE_INTEGER - 1`. A node that comes back then gets the largest safe integer, and the next call refuses that snapshot with `invalid node`. 0.2 did the same, and a test pins it. It needs a hand-written claim.

- **Linux.** The workflow passed on `ubuntu-latest` with Node `22.12.0`, `22` and `24` at `3ec04fd` (0.2.0), at `5f0d468` (EG-14b, EG-14) and at `78d06f9` (EG-15, EG-16). The first Linux run of EG-16 showed that a long option widens the page in WebKit there. Work on its Firefox failure then found that text typed just before the tab was closed was lost without a question; that was measured in Chromium and WebKit on macOS. Both are fixed and kept as checks.
- **No person with assistive technology has used the explorer.** The browser check reads names, roles, focus and live regions in Chromium, Firefox and WebKit. It cannot tell how a screen reader says them. Native Safari, Firefox on macOS and Windows, a phone and forced colors were not tested.
- **An edited copy can look convincing.** It is marked in the heading, a banner, every panel, the page title and the export. A screenshot of one panel still carries only its small tag.
- **Large copies are slow to edit.** Each edit evaluates the whole copy on the main thread: one to a few seconds at 20,000 nodes.
- **Evidence is the host's word.** The library checks that a statement does not contradict the node or the manifest. It cannot check that a dependency list marked `'observed'` is really the full one, or that a removal was really confirmed. A wrong statement gives a wrong certificate.
- **A change drops `'observed'`.** After an update on an incomplete manifest, the updated node and everything on it stay uncertified until the host states the evidence again. That is on purpose, and it is extra work for a host that reads in small steps.
- **The generation is the only proof that a node came back.** `applyChanges` and the ledger maintain it. A hand-written live node with the old generation erases it, and one snapshot cannot reveal that.
- **A node that 0.2 already restored looks like a source in a stored snapshot.** 0.3 cannot tell the two apart, and reads it as 0.2 did. `migrateToTombstoneSnapshot(graph, { unresolvedRestorations: true })` marks such nodes; the caller has to ask for it. A ledger does not have this gap: its migration marks them.
- **A migrated ledger does not rebuild lost dependencies.** The reviewer declares them with `rewire`, even where the older events would show them.
- **The standard shape records no approvals.** An applied update or restoration leaves nothing to flag in a standard snapshot or ledger (F2). Use the versioned or alternatives shape when approvals must be tracked.
- **`provenInvalid` is about the declared derivation, not the artifact's content.** It says the recorded inputs cannot all exist. It does not say the artifact is wrong.
- **Corrections are order-sensitive.** Each correction must leave a history that replays, so a dependent event has to be corrected before the event it depends on. The failure is a fixed `invalid correction` with no hint about which later event broke.
- **Ledger cost and file adapter limits.** `appendHistory` copies the event list (`O(E)` shallow array copy) and evaluates the head snapshot (`O(V + E)`). On a host-shaped graph with an `approval` node covering all `V - 1` nodes and periodic reverifies, stored JSON stays compact (`0.8 MB` at 2k/5k, `1.6 MB` at 4k/10k), and lazy incoming-edge indexing keeps `strictApprovals: true` CPU time within noise of plain mode (`29–31 ms` CPU per append on a kept ledger at 2k/5k, `83–95 ms` CPU at 4k/10k; re-parsing JSON costs `125–130 ms` / `350–370 ms` CPU). Always keep the returned `HistoryLedger` object (or reuse an open `LedgerFileHandle`, which caches its SHA-256 verified prefix and scans only newly appended bytes). `verifyHistoryLedger` reads every revision (one pass over the events, plus the distance from each correction back to its target, plus snapshot comparisons and up to `O(C²)` correction records compared for C corrections); for a fast reload check, compare `(ledger.events.length, computeLedgerDigest(ledger))` (`48 ms` CPU at 2k/5k, `91–93 ms` CPU at 4k/10k) against externally stored values. Optional local file persistence in `open-evidence-graph/ledger-file` (EG-15) refuses hard-linked ledger files (`nlink > 1`), and is intended for local single-host filesystems (not NFS/SMB/FUSE or disks that lie about `fsync`). Boundary-aligned whole-record truncation opens as `ok` at the earlier sequence unless the host compares `(sequence, headHash)` against an external record, and zero-filled tails after power loss report `corrupt` and require manual operator inspection and truncation to `validBytes`.
- **Unresolved feedback loops in `evaluateAlternatives`.** Under least-fixed-point grounding, a cycle with no grounded way in is flagged (`unresolvedCycle`) even with no change and all edges matching, whereas `validateSnapshot` calls those edges clean. Callers with intentional feedback loops must ground or break them. A host that follows `via` and then `origin.from` on a cyclic graph (such as mutually stale nodes `a <-> b`) must keep a `visited` set and stop on repeated nodes.
- **Proposed vs. applied reversion (`A2 -> A1`).** A proposed reversion in `validateSnapshot`/`evaluateAlternatives` always flags the edge as stale. Without `strictApprovals: true`, an applied reversion (`1 -> 2 -> 1`) clears the stale edge because only `consumedVersion` is stored on each edge; hosts that require lapsed approvals to stay invalidated until `reverifyInputs` or `rewireInputs` should enable `strictApprovals: true` on the snapshot or ledger.
- **Checkpoint cache bound (`MAX_CACHED_CHECKPOINTS = 16`) and `derivedApprovals` memo.** Snapshot caching in `src/history.js` is bounded to 1 pinned head snapshot plus at most 16 LRU historical checkpoints (directly asserted in `test/eg-review-04-regressions.test.js`). After a correction before an unrecorded `reverify` or `coverage` (`observed`) event, the cache also carries an unbounded `derivedApprovals` memo into appended ledgers (`O(reverifies_after_correction * covered_inputs)`, independent of correction count; measured `21–307 MB` on 2k/5k for a 1,999-input approval reverified every `P = 50..2` events after one correction). Round-tripping through `JSON.parse(JSON.stringify(ledger))` drops the memo.
- **`explainImpact` is exhaustive only for simple paths in the supplied snapshot**, and only when `truncated` is `false`. Raising the budgets on deep or dense graphs can still materialize a lot of path data; that is the caller's decision and is reported in `stats`.
- **Performance on 0.1 inputs.** On 20,000-node chains the four 0.1 functions measured between 5% faster and 15% slower than the 0.1 source, which is within the run-to-run noise of the machine used. See [benchmarks](BENCHMARKS.md).

## Next unresolved ticket

No ticket is open. The checks that EG-16 left to people and other machines are in the [roadmap](ROADMAP.md#open-tickets).
