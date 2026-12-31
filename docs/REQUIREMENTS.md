# Product requirements

## Users and acceptance story

Data teams refresh reports after a dataset update. Build engineers identify downstream outputs affected by a changed source while preserving an explanation for each affected item.

A changed dataset feeds two plots and one shared report. Return each node once and provide one traceable cause. A disconnected appendix remains outside the observed impact set. A cycle must terminate.

## Reference behavior

- **EG-01** *(implemented; verified locally on Node v26.8.2)* — Reject cross-scope nodes and changes, stale from versions, unknown endpoints and duplicate node, input or change IDs.
- **EG-02** *(implemented; verified locally on Node v26.8.2)* — Changed roots have null predecessors. No-op changes do not propagate. A converging path must return the child once.
- **EG-03** *(implemented; verified locally on Node v26.8.2)* — Terminate on cycles and walk a 20,000-node chain without recursion. Preserve a valid shortest witness under ties.
- **EG-04** *(implemented; verified locally on Node v26.8.2)* — Return complete=false unchanged for partial input. An empty affected list on partial data proves nothing about missing nodes. Never mutate source records.

## Deliverables (EG-05 through EG-07)

### EG-05 | Versioned edges
*(Status: implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23))*

Add a separate snapshot validator for consumed input versions. Explain stale edges before propagating proposed changes.

Acceptance test — A report built against input A1 when the snapshot already contains A2 must be flagged even without a change list. Distinguish stale from unknown version.

### EG-06 | Independent alternatives
*(Status: implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23))*

Specify all-of and any-of edge groups in a new API. Define behavior of unresolved cycles before implementing.

Acceptance test — A second fresh alternative may preserve a derived item. Missing coverage must not count as a fresh alternative. Compare small acyclic graphs with a brute-force oracle.

### EG-07 | Bounded explanations
*(Status: implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23))*

Offer an optional causal path iterator with root, depth and output budgets.

Acceptance test — A diamond yields two distinct witnesses when requested. Stop deterministically on cycles and expose truncation explicitly. Never silently report a partial list as exhaustive.

### EG-08 | Deletion is a first-class change
*(Status: implemented; verified locally on Linux, Node v22.23.2 and v24.23.0)*

Express removal of a node as a typed change and a typed snapshot state. Never use a fake version. Keep every existing `{ scope, id, from, to }` call unchanged.

Acceptance tests —

- With `data -> plot -> report`, a confirmed deletion of `data` exposes both `plot` and `report`, each with an explicit deletion cause and a witness rooted at `data`. Impact is computed against the pre-delete snapshot.
- A tombstone is never listed as fresh. Edges into it are reported apart from stale and unknown-version edges.
- A surviving independent `any-of` alternative preserves its consumer. Deleting a prerequisite shared by every alternative affects every dependent.
- An incomplete manifest, or a node whose version is unknown, never asserts a confirmed deletion and never certifies a clean graph. (Since EG-14, single nodes and removals can carry their own evidence.)
- A deletion with a `to`, an empty `from`, or an unknown `kind` is rejected.
- A pre-tombstone snapshot (omitted node or sentinel version) migrates without guessing.
- Compare every case with an independent brute-force oracle on seeded random small graphs.

### EG-09 | Restoration is not regained visibility
*(Status: implemented; verified locally on Linux, Node v22.23.2 and v24.23.0)*

Model a deleted node coming back (`restore`, `reappear`) apart from a node whose version was unknown being observed again (`regainVisibility`).

Acceptance tests —

- Restoring a deleted source at the identical version string never reinstates an approval. The consumer stays affected with `approvalInvalidated: true` until it is explicitly re-verified against the restored lineage.
- The same holds for a reappearance, for a second deletion and return, and for a restoration that is only proposed.
- A surviving independent alternative keeps its consumer fresh; the restored input is not counted as one of its fresh inputs.
- Regaining visibility at the approved version invalidates nothing. At a different version the edge is stale, not restored.
- A restoration of a live node, a restoration with a `from`, and a visibility change on a complete manifest are rejected.

### EG-10 | Complex alternatives
*(Status: implemented; verified locally on Linux, Node v22.23.2 and v24.23.0)*

Harden `evaluateAlternatives` for mixed `all-of` and `any-of` groups, consumers that approved different versions of one input, overlapping alternatives, missing and unknown inputs, diamonds, and cycles.

Acceptance tests —

- A cycle cannot justify itself: every fresh node has a grounding chain that ends at a node with no dependencies.
- A surviving independent grounded path is reported in `preserved`.
- `possibleImpact` and `provenInvalid` are disjoint. A version change never proves anything invalid; a tombstone or missing prerequisite does only when no alternative survives.
- Every declared node is in exactly one of `fresh`, `possibleImpactNodes`, `provenInvalidNodes`, `uncertifiedNodes`.
- Compare with an independent oracle on seeded random graphs.

### EG-11 | Explorer
*(Status: implemented; model tests run in `npm test`; the rendered page is checked by `scripts/browser-check.mjs`, see EG-16)*

Ship a standalone local-first explorer under `demo/`: an interactive graph and a synchronized keyboard-accessible list, a "Why affected?" panel (shortest witnesses, surviving grounded alternatives, tombstones, restoration history), an as-of revision scrubber, explicit truncation banners, and every UI state (empty, loading, failure, partial, success, recovery). Desktop first, responsive, keyboard navigable, visible focus, ARIA labels, no colour-only meaning.

### EG-12 | Scale and bounds
*(Status: implemented; verified locally on Linux, Node v22.23.2 and v24.23.0)*

Acceptance tests —

- Chains of 20,000 nodes and more never overflow the stack in any API.
- A hub with 10,000 consumers and dense diamonds with about 10,000 edges are enumerated only within explicit budgets, and every cut is reported.
- Truncated output is deterministic.
- Two materially different designs for explanation and history were prototyped and measured; the losing one is documented.

### EG-13 | History ledger
*(Status: implemented; verified locally on Linux, Node v22.23.2 and v24.23.0)*

Acceptance tests —

- Reconstruct the snapshot and impact as of any revision.
- Compare two points in history.
- Replay corrections as appended events. An earlier as-recorded answer never changes.
- The checkpointed reconstruction of every revision equals a full from-scratch recomputation, bit for bit.

### EG-14b | Dependencies of a restored node
*(Status: implemented; see [testing](TESTING.md#what-was-run) for the environments)*

A derived node that is deleted and comes back must never look like a source.

Acceptance tests —

- With `data -> plot -> report`, `plot` is deleted and restored at the same version, through JSON. It has its edge to `data` again, and an edit of `data` reaches `plot` and `report`. In all three shapes.
- `data` changed, deleted, or deleted and restored while `plot` was absent: the edge that comes back is stale, deleted-input, or restored-input. Identical version strings with different generations do not match.
- Several changes in one batch, a second deletion and restoration, a self-reference, a cycle through the restored node.
- Without a usable record (0.2 snapshot, hand-written or migrated tombstone, another version, unknown deleted version) and after every `reappear`, the node has unresolved lineage. It is visible in the snapshot and in every result, is never fresh, and certifies no consumer.
- "It was a source" and "nobody recorded it" are different, and neither is guessed from an id. A removal of a node of unknown version records nothing.
- A record in another shape than the snapshot is refused by every function.
- A restored `any-of` member that is the only surviving alternative does not carry its consumer until re-verified, and an edit of its own input reaches the consumer afterwards.
- A ledger recorded by 0.2 keeps every answer byte for byte and is not trusted from the migration on. One with a view that cannot replay does not migrate.
- Compare random walks of deletions, returns, updates, re-verifications and rewirings with an independent model that keeps its own full history.

### EG-14 | Evidence about single nodes
*(Status: implemented; see [testing](TESTING.md#what-was-run) for the environments)*

A confirmed removal and an unrelated unknown version must coexist in one snapshot. `complete` keeps its meaning, and a snapshot without the new field gives the 0.2 result.

Acceptance tests —

- One incomplete snapshot holds an independently confirmed removal that proves its dependents invalid, a part that nobody could read, and an unaffected alternative that is certified and preserves its consumer. `impact`, `validateSnapshot`, `evaluateAlternatives`, `explainImpact`, `applyChanges` and the ledger read the same evidence.
- One node without evidence on the way withholds a certificate or a proof.
- Contradictory statements are rejected.
- A `delete` on an incomplete manifest fails with `unconfirmed deletion` unless the change carries the evidence. A lost version, a dangling reference, an unconfirmed tombstone, an unread partition, an unknown state after a comparison, and a possible move never become a deletion.
- A change to a node ends what was observed about it.
- Compare with an independent oracle that enumerates every completion of what was not seen: nothing certified is wrong in any completion, nothing proven invalid is valid in any, and whatever holds in all of them is reported.

### EG-15 | Local append-only ledger adapter
*(Status: implemented; see [testing](TESTING.md#what-was-run) for the environments)*

Deliver an optional local append-only ledger file adapter (`open-evidence-graph/ledger-file`) that alone may import `node:fs`, while keeping the main entry browser-safe and the in-memory API usable alone.

Acceptance tests —

- Each on-disk record carries a monotonic sequence number, its byte length, checksums (header + full-frame SHA-256), and the hash of the previous record. Commits follow write -> `fsync` -> acknowledge order. Files and lock files are created with owner-only permissions (`0o600`).
- A torn final commit record cut at every byte offset (`1 .. frameLen - 1`) is detected, refused by `openLedgerFile`/`load`/`append` (`torn ledger tail`), and ignored or truncated only by an explicit `recoverLedgerFile` call with a report of dropped bytes. Corruption anywhere else (including baseline record 0, bit flips in intact records, hash chain breaks, sequence gaps, invalid replay, or trailing garbage) refuses open and recovery (`corrupt ledger file`) without modifying the file.
- Optimistic concurrency (`expectedSequence`) plus an exclusive local writer lock: two real processes appending at the same sequence yield exactly one winner and one recoverable `sequence conflict`. A stale lock left by a killed process refuses silent theft (`ledger locked`) and has a safe, documented recovery (`clearStaleLedgerLock`, `recoverLedgerFile(..., { breakStaleLock: true })`).
- Duplicate commits (same `commitId`, same content) are idempotent even after a timeout following a successful `fsync`; same `commitId` with different content throws `commit conflict`.
- Deterministic replay across restarts: real child processes killed with `SIGKILL` at each write step recover cleanly across restart; every prefix `0..headSequence` equals a from-scratch recomputation from the baseline bit for bit.
- Fixed error messages never leak caller paths, commit IDs, scopes, node IDs, versions, or option keys. Unsupported environments (network file systems, disks that lie about `fsync`) are documented explicitly.

### EG-16 | Explorer review pass and editable preview
*(Status: implemented; verified in Playwright Chromium and WebKit on macOS and Linux and in Firefox on Linux; no native Safari and no real assistive technology)*

Review the explorer for keyboard use, focus, names, announcements, visible uncertainty and recovery. Show what EG-14 and EG-14b added. Add a safe local editable preview of a snapshot.

Acceptance tests —

- Every state passes axe-core (WCAG 2.2 A and AA rules, and best practices), in both themes, at 1440 px, 760 px and 320 px, without sideways scrolling and without cut text.
- Every tab stop shows the focus. No action drops the focus to the page. Each action is announced once.
- The evidence of a node and unresolved lineage are said in words, not only by color. Every node that is not certified has a next step.
- An edit changes a copy only. The result is recomputed by the library after each edit, the recorded session is unchanged, nothing is stored or sent, and a file is written only on an explicit export that marks it as an edited copy.
- An edit is refused exactly when the library refuses it, and the reason is next to the field. The last valid result stays on screen.
- Undo and redo walk through every state exactly. Reset can be undone. A discarded copy can be brought back until the page is reloaded.
- An edit never keeps evidence, an approval or a source status that it took the ground from.

### EG-17 | Review checklist planner and CLI
*(Status: implemented; verified locally)*

Deliver `planReview(graph, changes?, options?)` and `open-evidence-graph checklist` (`cli.js`) to turn projected impact into an upstream-first review plan without persisting approvals or deciding whether a human check succeeded.

Acceptance tests —

- Separate live affected items into `mustCheck`, `afterUpstream`, and `blocked`, ordering upstream items first (with larger `downstreamAffected` counts first among ready items, and cycles kept together in declaration order).
- Certify `afterUpstream` (`clearance: 'certified'`, `action: 'none'`) only when re-verifying the entire `mustCheck` frontier yields `fresh` on alternatives or no impact on a complete or fully observed versioned closure; absence from impact on a partial manifest never certifies.
- Keep `remainingIfChangedCount` as an explicit upper bound on remaining listed items outside `mustCheck`; handle deletions, restorations, unresolved lineage, strict reversions, satisfied alternative groups, and ungrounded cycles without requesting replacement of a certified or usable alternative.
- Accept optional `inferredEdges` separately from the graph: explicit dependencies take precedence, inferred shortcuts cannot promote or alter an explicit review, and items reachable only through guesses report `needsConfirmation: true` and are never certified.
- Enforce `maxPathNodes` (retaining both ends with `pathTruncated`) and `maxDownstreamWork` (reporting `null` counts and `truncated.downstream: true`) without dropping items; read caller fields once, keep prototype keys safe, and exit with status 2 and fixed error strings leaking no paths in the CLI.

### EG-18 | Incremental graph evaluator
*(Status: implemented; verified locally)*

Deliver `createIncrementalGraph(graph, options?)`, a browser-safe persistent mutable handle for repeated speculative `evaluate(changes)` calls and committed `applyChanges`, `reverifyInputs`, and `rewireInputs` edits without rescanning unaffected parts of large graphs.

Acceptance tests —

- Match `impact`, `validateSnapshot`, and `evaluateAlternatives` bit for bit (deep-equal, identical key order, 0.1 compatibility, lifecycle opt-in, and identical fixed error strings) across standard, versioned, and cyclic `any-of` alternatives graphs, including incomplete manifests with per-node `evidence` and `strictApprovals`.
- Maintain exact LFP grounding (DRed with closed-form BFS discovery order) and GFP `unresolvedCycleNodes` across lost/regained escapes, competing cycle members, and FIFO tie-breaks.
- Validate every operation atomically before mutating state so thrown errors leave the handle unchanged, roll back speculative evaluations before returning, read caller inputs once, and share no mutable structure with callers; reject mutators and evaluations after reaching `Number.MAX_SAFE_INTEGER` generation.
- Switch evaluators atomically on edgeless rewires that change snapshot shape, report `rewiredShape` and full committed-edge counts, and fall back to the full evaluator when the visit budget is exceeded (`stats().mode === 'full'`).

### EG-20 | Workspace dependency discovery
*(Status: implemented; verified locally)*

Deliver an optional Node-only subpath (`open-evidence-graph/discover`: `discoverGraph`, `confirmInferredEdges`) that scans a local directory read-only into a `versioned` snapshot while keeping `index.js` and `src/` browser-safe with zero `node:*` imports.

Acceptance tests —

- Scan Markdown (`.md`, `.markdown`, `.mdx`, `.mkd`), `package.json`, and `Makefile` (`GNUmakefile`, `makefile`, `*.mk`) read-only without symlinks, watchers, child processes, or network access, hashing raw bytes with SHA-256 and sorting POSIX relative IDs by code unit.
- Record explicit links in `graph` and `explicitEdges`, and keep heuristic mentions (ambiguous wikilinks, prose/front-matter/script/recipe filenames) strictly in `inferredEdges` outside `graph` so unconfirmed guesses never act as confirmed dependencies.
- Report missing targets, escaping paths, invalid encodings, malformed `package.json`, unfinished single-line Markdown syntax, unreadable entries, and unsupported syntax in `unresolved` without fabricating dangling edges, while honoring `maxFiles` and `maxFileBytes` in `truncated` and keeping `graph.complete` false whenever truncation, unreadable entries, or unresolved references occur.
- Promote or discard pairs only through `confirmInferredEdges` with strict validation, no bulk confirm-all, no mutation, and fixed error strings leaking no caller paths or option keys; scan a 200-Markdown-file synthetic workspace deterministically under 30 s and integrate directory inputs and `--confirmations` in `cli.js`.

### EG-21 | Onboarding README, tarball hygiene, and OG preview renderer
*(Status: implemented; verified locally)*

Harden package onboarding, tarball contents, packed documentation links, site metrics consistency, and reproducible social-preview rendering.

Acceptance tests —

- Keep `package.json` `private: true` with zero runtime dependencies, include all required entry points, `src/` modules, and docs in `npm pack`, and exclude `docs/HANDOFF.md` and `site/`.
- Verify every relative Markdown link inside the unpacked tarball resolves to a packed file.
- Keep `demo/serve.mjs` out of the first `README.md` setup block, place the `inputs: string[]` approval-persistence warning before the first JS example, and execute both the first JS example and the packed CLI snippet inside a clean empty directory.
- Keep `scripts/render-og.mjs` sandboxed (no `--no-sandbox`), verify `site/og.png` is a valid 1200x630 PNG, verify site function and test counts match `index.js` and `site/entity.json`, and verify `site/check.mjs` measures staged bytes against the documented 1 MiB budget.

### EG-22 | Two-folder comparison (`compareDirectories` and `compare` CLI)
*(Status: implemented; verified locally)*

Deliver `compareDirectories(oldDir, newDir, options?)` in `'open-evidence-graph/discover'` (never exported from browser-safe `'open-evidence-graph'`) and `open-evidence-graph compare <old-dir> <new-dir>` in `cli.js`.

Acceptance tests —

- Scan both directories read-only without mutating files or following symlinks, compare raw SHA-256 hashes to classify `changed`, `added`, `removed`, `possiblyMoved`, and `notCompared` (including paths unreadable, oversized, or symlinked in one or both folders), and compute an ordered review plan against `oldDir`'s graph.
- Model removed files strictly as `loseVisibility` (never an assumed deletion) and never create approvals, `restore`/`reappear` changes, or `complete: true` (`assumeComplete` is rejected with `invalid options` in API and exit 2 in CLI).
- Report unchanged derived files (`unchangedDerived`), surface new-folder-only links as `inferredEdges` requiring confirmation, apply `--confirmations`, merge `unread` entries from both scans without duplicates, never claim no file changed when any entry was not compared or a scan was truncated/unreadable, and print clear plain-language sections plus scan warnings in CLI text and exact JSON parity in `--json`.

### EG-23 | Unread file reporting and scanner honesty
*(Status: implemented; verified locally)*

Ensure workspace discovery and review planning never certify a folder when scanned files are unread, unreadable, truncated, or contain reported unsupported syntax, while explicitly stating parser boundaries (skipped dot-folders/`node_modules`, fenced code blocks, and prose filenames with spaces) in docs and `--help`.

Acceptance tests —

- Report every unparsed scanned entry in sorted `unread` (`'unsupported-format'`, `'not-text'`, `'symlink'`), enforce strict completeness so any `unread` entry keeps `graph.complete` false even under `{ assumeComplete: true }`, reject `graph.complete: true` beside truncation/unresolved/unread gaps in `confirmInferredEdges`, and preserve backward compatibility for saved results without `unread`.
- Decode UTF-8 BOM, UTF-16 BOM, and no-BOM UTF-16 text across Markdown, `package.json`, and Makefiles with strict fatal decoding while hashing raw bytes; scan whole buffers for NUL bytes and list invalid or undecodable files as `'not-text'`.
- Read `package.json` `imports`, `browser`, `style`, and `.` / `./` entries cleanly; emit explicit `make-rule` edges from Makefiles to generated files and report suffix rules, shell assignments (`!=`, `$(shell ...)`), recipe variable expansions (`$(VAR)` except automatic variables and `$$`), and unmatched expansions once per line as `unsupported-syntax`; handle list-indented Markdown fences, unclosed fences/comments, bare spaces in destinations, `file://` URLs (`outside-root`), YAML front-matter links, HTML `<a href>` / `<img src>` / `<source srcset>` links, nested label links, and Unicode prose filenames with linear-time bounded iterative parsing.
- Withhold `clearance: 'certified'` on explicit non-`mustCheck` items (and their non-`mustCheck` descendants) touched by changed/affected `inferredInputs`; in `cli.js`, add `--help` / `-h` (exit 0) stating skipped folders and `--assume-complete` boundaries, plain-language unread/zero-change/zero-dependent messages, `--changed` path normalization, BOM-tolerant JSON parsing, and fixed non-leaking hints on exit 2.

### EG-24 | 30-file real-world corpus and 5-minute onboarding verification
*(Status: implemented; verified locally)*

Commit a verified 30-file real-world corpus under `test/fixtures/real-files/` and verify that onboarding documentation enables 5-minute users to succeed on both single-folder (`checklist`) and two-folder (`compare`) tasks.

Acceptance tests —

- Maintain exactly 30 real files (`187,439` bytes) across ten formats pinned by SHA-256 in `manifest.json`, with program, source, and full upstream license texts (`CC0-1.0`, `MIT`, `Apache-2.0` + `NOTICE`) and 0 privacy leaks across raw and unpacked parts.
- Verify 0 wrong-and-certain answers across all 30 files under `discoverGraph`, `checklist` (default and `--assume-complete`), and `compare`, and publish the complete before/after verdict table in [docs/REAL-FILES.md](REAL-FILES.md).
- Keep `README.md` scannable with explicit parser scope, `compare` and `checklist` quickstarts (installed and clone), CLI flag reference and JSON shapes, plain-English output glossary, and discovery API shape notes.

## Requirement-to-test matrix

EG-01..EG-07: 36 tests live in [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) in the source repository (not packed in the consumer tarball):

| ID | Status | Verification tests (`index.test.js`, 36 tests) |
| --- | --- | --- |
| EG-01 | verified locally (Node v26.8.2) | `EG-01: reject stale, dangling, cross-scope and repeated changes`; `Trust boundary: error messages never leak caller IDs, scopes, or versions`; `Regression trust boundary: accessor-property inputs are read once and cannot smuggle duplicates`; `Regression trust boundary: non-array changes error messages and array-shaped record rejection` |
| EG-02 | verified locally (Node v26.8.2) | `EG-02: diamond records one shortest witness; unrelated node untouched`; `EG-02: multiple roots retain null witnesses` |
| EG-03 | verified locally (Node v26.8.2) | `EG-03: cycles terminate`; `EG-03: long chain is iterative (20,000 nodes)` |
| EG-04 | verified locally (Node v26.8.2) | `EG-04: unknown coverage survives no-op`; `EG-04: frozen inputs are never mutated and prototype-key IDs are safe` |
| EG-05 | verified locally (Node v26.8.2); CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23) | `EG-05 acceptance: report built against A1 when snapshot has A2 is stale with empty change list`; `EG-05: explains stale edges before proposed changes and propagates downstream transitively`; `EG-05: distinguishes stale from unknownVersion across all missing-version reasons`; `EG-05: rejects invalid boundaries including missing version on complete:true and change on unknown version`; `EG-05: 20,000-node versioned chain is iterative without recursion`; `EG-05 oracle: matches independent reachability oracle on 60 random versioned graphs`; `Prototype-key node IDs and frozen inputs work across EG-05, EG-06, and EG-07`; `Regression EG-05: via chains terminate at null within affected for mutually stale, self-stale, and cyclic snapshots` |
| EG-06 | verified locally (Node v26.8.2); CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23) | `EG-06 acceptance: fresh alternative in any-of preserves derived item when coverage is complete`; `EG-06 acceptance: missing coverage (complete:false or unknown input version) MUST NOT count as fresh alternative`; `EG-06: unresolved cycles cannot self-justify freshness; grounded escapes resolve cycles`; `EG-06: rejects invalid groups (empty inputs, duplicates, conflicting versions, bad mode)`; `EG-06: 20,000-node alternatives chain is iterative without recursion`; `EG-06 oracle: matches independent brute-force recursive oracle on 100 small acyclic graphs`; `EG-06 oracle: matches independent finite derivation-tree proof-search oracle on 80 cyclic graphs`; `Regression EG-06: via chains terminate at null within affected for pure cycles, self-loops, and random cyclic graphs` |
| EG-07 | verified locally (Node v26.8.2); CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23) | `EG-07 acceptance: diamond yields two distinct simple causal witnesses when requested`; `EG-07 acceptance: stops deterministically on cycles (simple paths only) without false truncation`; `EG-07 acceptance: exposes truncation explicitly for every budget and never falsely truncates exact fit`; `EG-07: handles 20,000-node chain iteratively without stack overflow`; `EG-07: rejects invalid options eagerly`; `EG-07 oracle: matches independent recursive simple-path enumerator on 60 random cyclic graphs`; `Zero-budget boundaries and no-op changes behave deterministically in EG-07`; `Regression EG-07: maxDepth pops after first witness so examinedEdges stays bounded regardless of hub out-degree`; `Regression EG-07: targets prune dead branches so exact fit does not falsely report maxDepth`; `Regression EG-07: iterator return()/throw() before first next() and truncated while !done` |

`npm test` runs 419 tests in twenty-three files. `index.test.js` is unchanged since 0.1.

| ID | Status | Test file | Tests |
| --- | --- | --- | --- |
| EG-08 | verified locally (Linux, Node v22.23.2, v24.23.0) | [`test/eg-08-deletion.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-08-deletion.test.js): `EG-08 Gate 1.1` to `Gate 1.4`, three `EG-08 acceptance:` tests, edge classes, proven-invalid rules, incomplete manifests, migration, compatibility. [`test/eg-08-oracle.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-08-oracle.test.js): four oracle sweeps, 1,200 graphs | 24 + 4 |
| EG-09 | verified locally (Linux, Node v22.23.2, v24.23.0) | [`test/eg-09-restoration.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-09-restoration.test.js): four `EG-09 acceptance:` tests (restore and reappear, versioned and alternatives), proposed restorations, repeated incarnations, regained visibility, contracts | 13 |
| EG-10 | verified locally (Linux, Node v22.23.2, v24.23.0) | [`test/eg-10-alternatives.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-10-alternatives.test.js): eight named topologies, two oracle sweeps, 1,100 graphs | 10 |
| EG-11 | model verified locally; pages: see EG-16 | [`test/eg-11-demo.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-11-demo.test.js): scenarios, deterministic view-model, truncation banners, explanation data, server allowlist | 24 |
| EG-12 | verified locally (Linux, Node v22.23.2, v24.23.0) | [`test/eg-12-stress.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-12-stress.test.js): 25,000-node chain, 10,000-edge fan-out, dense diamonds, truncation determinism, 20,000-node ledger | 5 |
| EG-09, EG-13 | verified locally | [`test/eg-review-regressions.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-review-regressions.test.js): one test per finding of the independent review and the black-box audit | 9 |
| EG-14 | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-14-evidence.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-14-evidence.test.js): two `EG-14 acceptance:` tests; what a certificate needs; certified nodes do not pass a disturbance on; contradictions; removals with and without evidence; lost access, dangling references and unconfirmed tombstones; changes that end evidence; ledger; explorer; 20,000-node chain; three oracle tests, 3,300 graphs | 14 |
| EG-14b | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-14b-lineage.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-14b-lineage.test.js): three `EG-14b acceptance:` tests (one per shape); input changed, deleted or restored meanwhile; batches; deleted twice; no usable record; source or unknown; `rewireInputs`; migration; cycles; `any-of`; remembered approvals; contradictions; 0.2 ledgers from `test/fixtures/history-v1.json`; the explorer; two oracle tests, 1,100 random walks, comparison after migration | 23 |
| EG-14b, EG-14 | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-14-review-regressions.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-14-review-regressions.test.js): the six findings of the first independent review; record shape in every function; stored and migrated ledgers; one read per property in every function | 11 |
| EG-13 | verified locally (Linux, Node v22.23.2, v24.23.0; macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-13-history.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-13-history.test.js): as-of reconstruction, append-only, corrections, comparison, all event types, malformed/unreplayable ledger rejection, 180 random ledgers compared bit for bit with a from-scratch replay, approval comparisons against a 480-history oracle, repeated wide checks under a 128 MiB heap limit | 18 |
| 0.4 hardening | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-review-04-regressions.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-review-04-regressions.test.js): compact correction-safe `reverify` and `coverage` (`observed`) via memoized `(revision, sourceKnownAt)` and per-epoch lockstep derivation (including 30 interleaved corrections across kept, cold JSON, `verifyHistoryLedger` bounded to `<= 3 * R^2` with a separate shared call-local scratch memo, and `ledger-file` `openLedgerFile`/`verify()`, replacement `reverify` at `sourceKnownAt`, and dual-`sourceKnownAt` memo keys), `strictApprovals` lapsed approvals (including `loseVisibility`, lazy incoming-edge index, and `declare`/`rewire` indexing in both shapes), causal witnesses & `provenInvalid` priority & source-SCC cycle seeding (300-graph oracle + unknown-version incomplete-manifest case + changed single-group case), chained SHA-256 `computeLedgerDigest` (verified-chain guard) / `{ integrity: true }` accidental-damage limits / `{ expectedDigest, expectedHead }` tamper detection, `canonicalJson` key-order independence, `preserveConfirmedAbsences`, `coverage` `evidence: null` withdrawal, single-read & no-aliasing, countable head-pin / checkpoint-bound / `ledger-file` prefix-cache checks (23/23 mutants caught across rounds 1 and 2), and `demo/preview.js` edge cases | 25 |
| EG-15 | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-15-ledger-file.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-15-ledger-file.test.js): browser-safety of core/src; framing, hash chain, permissions and write->fsync->ack; torn final record at every byte offset (`1..frameLen-1`, including multi-byte UTF-8); corruption at every byte offset, earlier-record splice ranges, raw control bytes, and checksum-valid body tampering; optimistic concurrency and idempotent `commitId` with `fsync` before duplicate ack; two-process races including symlink aliases and hard-link refusal; `SIGKILL` at all four `createLedgerFile` steps (including `after-link` `nlink === 2` recovery + 25 concurrent-create polls) and all six append steps + restart; stale lock clearing, barrier-ordered two-cleaner races, non-auto-reclaimed recovery-lock checks, explicit `clearRecoveryLock`/`force` recovery, displaced-lock restore, and token re-check before append write, recovery truncate, and release; 40 seeded random ledgers prefix-verified bit for bit; restore/lineage/evidence across restart; trust boundary, edge cases, and stored-ledger conversion | 20 |
| EG-16 | verified locally (macOS arm64, Node v22.12.0, v22.23.5, v24.22.3) | [`test/eg-16-preview.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-16-preview.test.js): three `EG-16 acceptance:` tests; the copy against the view it came from in every scenario, revision and shape; drafts; keystrokes as one step; every other problem; evidence, approvals and lineage under edits; undo, redo, reset and the 100-step limit; 20,000 nodes; export; no storage, network or markup; the two scenarios; next steps; one oracle test, 1,500 random edits compared with the library's own refusals | 18 |
| EG-16, EG-11 | verified in Playwright Chromium 138 and WebKit 18.5 (macOS arm64) | [`scripts/browser-check.mjs`](https://github.com/phil8-li/open-evidence-graph/blob/main/scripts/browser-check.mjs): axe in 33 states, layout, tab walks, focus after each action, announcements, recovery, and the preview | 20 per browser |
| EG-17 | verified locally | [`test/eg-17-checklist.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-17-checklist.test.js): frontier-wide conditional clearances, standard-shape prioritization, incomplete-closure observation, deletion/restoration/lineage/strict reversions, satisfied groups and cycles, incomplete-alternative stale promotion, inferred-only `needsConfirmation` and shortcut non-promotion, `maxPathNodes`/`maxDownstreamWork` budgets, single-read/fixed-error/CLI no-leak checks, exhaustive grounding and update/deletion oracles | 17 |
| EG-18 | verified locally | [`test/eg-18-incremental.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-18-incremental.test.js): cyclic `any-of` escape loss/regain, competing-escape depth and FIFO tie-breaks, differential stress across edits and speculative changes, all-shape lifecycle/witness parity, atomic errors and closed options, prefix avoidance, GFP pruning, `strictApprovals` tombstone lapse, single-read checks, incomplete manifests with `evidence`/`confirmedAbsent`, `MAX_SAFE_INTEGER` generation guard, edgeless-rewire shape switching and committed-edge counts, benchmark guards | 15 |
| EG-20 | verified locally | [`test/eg-20-discover.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-20-discover.test.js): Markdown links/references/images/wikilinks and open-syntax/line-boundary checks, `package.json` entrypoints/deep `exports`/workspaces/scripts, `Makefile` rules/virtual targets/recipes, dot-dir/symlink/binary skips and budgets, `confirmInferredEdges` validation and immutability, fixed errors, browser-safe core check, 200-Markdown-file acceptance test, incomplete-scan and unreadable-entry non-certification, CLI limit and unresolved reporting | 26 |
| EG-21 | verified locally | [`test/eg-21-packaging.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-21-packaging.test.js): tarball allowlist/exclusions and zero-dep `private: true`, unpacked Markdown relative-link check, `README.md` setup separation / `inputs: string[]` warning / empty-dir JS and CLI runs, sandboxed `scripts/render-og.mjs` and 1200x630 `site/og.png`, site count parity, verification-cost doc check, staged-byte budget and baseline check | 10 |
| EG-22 | verified locally | [`test/eg-22-compare.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-22-compare.test.js): two-folder SHA-256 comparison, unchanged derived outputs, changed Make recipes, removed files as `loseVisibility` (never deletion), possible moves, added/new-only inferred links, confirmations, Make target/file transitions, `notCompared` (one or both folders oversized/unreadable/symlinked), merged `unread`/`unresolved`/`truncated`, equal/empty folders, single-read/frozen/fixed-error checks, read-only check, real-file river comparison, CLI text/JSON/error checks | 21 |
| EG-23 | verified locally | [`test/eg-23-scan-honesty.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-23-scan-honesty.test.js): `unread` kinds (`unsupported-format`, `not-text`, `symlink`) and strict completeness, `confirmInferredEdges` saved-result parity and completeness guard, fatal UTF-8/UTF-16/BOM decoding and full-buffer NUL check, `package.json` `imports`/`browser`/`style`/`.`, `Makefile` `make-rule`/self-rule/suffix/shell-assignment/recipe-variable/recipe-wildcard/conditional-shell/expansion checks, `inferredInputs` certification withholding and iterative propagation, Markdown list-fence/unclosed-block/bare-space/front-matter/`file://`/HTML/nested/Unicode/linear-time checks, CLI `--help`/unread/zero-change/path-spelling/BOM/fixed-hint checks | 54 |
| EG-24 | verified locally | [`test/eg-24-real-files.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-24-real-files.test.js): 30-file manifest byte/SHA-256 integrity, provenance and upstream license presence, zero-leak scan across raw and unpacked parts, whole-corpus links and exact `unread` list, public Makefile/README/`package.json` unresolved and `imports` checks, 0 wrong-and-certain answers across all 30 files via API and CLI, real `river/` vs `river-v2/` comparison | 9 |

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes. *(Migration notes are in [docs/MIGRATION.md](MIGRATION.md).)*
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims. *(Published in [docs/BENCHMARKS.md](BENCHMARKS.md) via `bench.mjs` and `prototypes/experiment.mjs`.)*
