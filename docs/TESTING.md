# Verification

Run these commands in a clean clone with Node.js 22.12 or later. No installation is needed to test the core.

~~~sh
npm ci                 # installs nothing: there are no dependencies
npm test               # 198 tests, about 15 to 30 s
node example.mjs
npm run bench
npm pack --dry-run
npm pack
node demo/serve.mjs    # explorer at http://127.0.0.1:4173/
~~~

Optional deeper runs:

~~~sh
EG_ORACLE_SCALE=40 node test/eg-08-oracle.test.js   # 48,000 oracle graphs instead of 1,200
node --expose-gc prototypes/experiment.mjs          # the two-prototype experiment
~~~

Install the tarball in an empty ESM project, run the package-name smoke test, and verify declarations with a strict NodeNext TypeScript consumer (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"exactOptionalPropertyTypes": true`, plus 0.1.0 baseline mutability compatibility and non-tautological runtime-shape literal checks against `index.d.ts`). The exact script is the last step of [`.github/workflows/ci.yml`](https://github.com/phil8-li/open-evidence-graph/blob/main/.github/workflows/ci.yml). Inspect packed files for unintended data, absolute paths, and private imports.

## What was run

| Environment | Result |
| --- | --- |
| 0.2.0: Linux x64, Node `v22.23.2` | `npm ci`, `npm test` (138/138), `node example.mjs`, `node bench.mjs`, `npm pack --dry-run`, `npm pack`, the CI consumer step (tarball install, smoke test, runtime-shape check, `tsc` strict NodeNext with `typescript@~5.8.0`), and a second unrelated ESM consumer |
| 0.2.0: Linux x64, Node `v24.23.0` | `npm test` (138/138), `node example.mjs`, the CI consumer step |
| macOS arm64, Node `v26.8.2` | EG-01..EG-07 only, before this work (36/36) |
| 0.2.0: Linux x64, Node `v22.12.0` (official binary, checksum verified) | `npm test` (138/138), `node example.mjs` |
| 0.2.0: GitHub Actions, `ubuntu-latest`, Node `22.12.0`, `22`, `24` | push workflow passed at `3ec04fd` on 2026-12-23 |
| 0.3.0: macOS arm64, Node `v22.12.0`, `v22.23.5`, `v24.22.3` | every step of `ci.yml` on a clean clone: `npm ci`, `npm test` (198/198), `node example.mjs`, and the packed consumer (core + `open-evidence-graph/ledger-file`) with strict TypeScript |
| 0.3.0: GitHub Actions | not run; the branch is not pushed |
| Explorer in a browser | 0.2.0: headless Chrome screenshots only. 0.3.0: a pasted EG-14 snapshot, a pasted 0.2 ledger and the restore scenario in headless Playwright Chromium and WebKit, by text checks and screenshots. Playwright Firefox did not start on that machine. No screen reader and no native Safari run |

## Acceptance cases

- **EG-01..EG-04:** A changed dataset feeds two plots and one shared report. Return each node once with one traceable shortest witness (`via` always terminates at `null` within `affected`). A disconnected appendix remains outside the impact set. Cycles terminate; 20,000-node chains walk iteratively without recursion; `complete: false` survives no-ops; inputs are never mutated.
- **EG-05:** A report built against input `A1` when the snapshot already contains `A2` is flagged as `stale` even with an empty change list. Stale edges are explained before proposed changes. `stale` is distinguished from `unknownVersion`, and `possibleImpact` is distinguished from proven invalidity (`provenInvalid: false`, with `causes` carrying the evidence tier). Every `via` chain terminates at `null` within `snapshotImpact`/`affected`, with snapshot-root edges reported in `origin`.
- **EG-06:** A second demonstrably fresh alternative (`complete: true`, matching `consumedVersion`, unaffected, finitely grounded) in an `any-of` group preserves a derived item. Missing coverage (`complete: false` or unknown input version) never counts as a fresh alternative. Unresolved cycles cannot self-justify freshness. Every `via` chain terminates at `null` within `affected`, with seed edges reported in `origin`.
- **EG-07:** A diamond yields two distinct simple causal witnesses when requested. Cycles stop deterministically (simple paths only). Truncation is explicit (`truncated: true`, `reasons: [...]`), exact budget fits without `targets` are not falsely flagged, `targets` prunes dead branches, `maxDepth` pops on the first non-path child, `iterateCausalPaths` stays `truncated: true` until `done` is `true` (including early `return()`/`throw()` before first `next()`), and 20,000-node chains walk iteratively.

- **EG-08:** With `data -> plot -> report`, deleting `data` exposes `plot` (`deletedInput`) and `report` (`deletedUpstream`) with witnesses rooted at `data`, computed against the pre-delete snapshot. The post-delete tombstone snapshot gives the same answer. A tombstone is never fresh. Edges into it are `deletedInputEdges`, never stale or unknown. A surviving `any-of` alternative preserves its consumer; a deleted shared prerequisite affects every dependent. An incomplete manifest refuses a deletion and proves nothing. All four failures reproduced on 0.1 are pinned as `EG-08 Gate 1.1` to `Gate 1.4`.

- **EG-09:** A source is deleted and then restored, or reappears, at the identical version string. Its consumer's edge is byte-for-byte what it was when approved, and is reported as `restoredInput` with `versionMatches: true` and `approvalInvalidated: true`. Re-verifying a different node does not clear it. `reverifyInputs` on the consumer does. Regaining visibility at the approved version clears the unknown edge and invalidates nothing.
- **EG-10:** Named topologies: mixed `all-of` and `any-of` on one node, consumers that approved different versions of one input, overlapping alternatives, missing and unknown inputs, diamonds, and cycles. A two-node cycle with nothing stale is not fresh. A cycle with one grounded way in is fresh, and its grounding chain leads out of the cycle. Every node is in exactly one of four classes.
- **EG-11:** Each built-in scenario produces a deterministic view-model. The stress scenarios report what was cut. The explanation shown for a selected node equals the library's output. The demo server refuses anything outside its allowlist.
- **EG-12:** 25,000-node chains run in every API without recursion. A hub with 10,000 consumers is evaluated in linear time and explained in three steps when a target is given. Dense diamonds with 9,960 edges return exactly the path budget and say so. Truncated output is identical on repeated runs.
- **EG-13:** A ledger reconstructs the snapshot and impact of every revision. Appending never changes an earlier as-recorded answer. A correction is appended, changes only views with a later `knownAt`, and is refused when it would leave a history that cannot replay.
- **EG-14b:** `data -> plot -> report`; `plot` is deleted and restored at the same version, with a JSON round trip after every step. The edge to `data` is back as it was approved, and an edit of `data` reaches `plot` and `report`. What happened to `data` meanwhile shows on that edge. A return without a usable record is unresolved, in the snapshot and in every result, until `rewireInputs`.
- **EG-14:** One incomplete snapshot: `retired` is confirmed absent, `dark` was not read, `mirror` was observed. `strict` needs `retired` and is proven invalid. `dash` can use `mirror`, is fresh and preserved. `blind` needs `dark` and is possible impact. `footnote` was declared but not observed and is uncertified. Without the evidence fields the same snapshot certifies and proves nothing, as in 0.2.
- **EG-15:** Optional subpath `open-evidence-graph/ledger-file` creates an owner-only (`0o600`) append-only file with monotonic sequences, byte lengths, header and full-frame SHA-256 checksums, and a `previousHash` chain, calling `fsync` before acknowledging. Cutting the final commit record at every byte offset (`1..frameLen-1`) is refused by `openLedgerFile`/`load`/`append` (`torn ledger tail`) and recovered only by explicit `recoverLedgerFile`. Bit flips at every byte offset of an intact record, baseline corruption, earlier-record corruption, hash-chain breaks, sequence gaps, invalid replay, and trailing garbage refuse both open and recovery (`corrupt ledger file`) without modifying disk. Two real child processes racing at the same `expectedSequence` yield exactly one winner and one recoverable `sequence conflict`; real child processes killed with `SIGKILL` at every write step recover cleanly across restart with idempotent `commitId` retry; 40 seeded random multi-commit ledgers match from-scratch recomputation bit for bit on every prefix.

## Oracle & property verification

`npm test` runs 198 tests in fourteen files: 36 in [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) (EG-01..EG-07, unchanged since 0.1) and 162 under [`test/`](https://github.com/phil8-li/open-evidence-graph/blob/main/test) (EG-08..EG-15). Test files are in the source repository and are not included in the consumer tarball.

- **EG-08 oracle (`test/eg-08-oracle.test.js`):** an independent reference that shares no code or algorithm with `src/`. It enumerates every subset of nodes to find fixed points (least fixed point = intersection of all closed subsets, greatest = union of all consistent ones), uses a Floyd-Warshall matrix for reachability and shortest distance, and plain recursion for simple paths. Four seeded sweeps cover 1,200 graphs of at most 6 nodes:
  - 400 complete manifests with tombstones, deletions, updates, `all-of`/`any-of` groups, and cycles;
  - 300 graphs with dangling references in report mode, on complete and incomplete manifests;
  - 300 incomplete manifests, with and without tombstones;
  - 200 0.1-shaped graphs, which must gain no lifecycle fields.

  Each graph is checked in all three snapshot shapes: fresh, affected, preserved, proven-invalid and unresolved-cycle sets; all four edge lists; per-entry causes; `via` termination; shortest deletion witnesses; the exact simple-path set from `explainImpact`; and equality between the pre-delete evaluation and the post-delete tombstone snapshot. Each sweep asserts minimum counts of the interesting cases so a generator change cannot silently hollow it out. `EG_ORACLE_SCALE=40 npm test` runs a 40x deeper sweep (48,000 graphs).
  - **Edge cases found while building it, kept as regression tests:** a cycle through a tombstone alternative stays an unresolved cycle and is not proven invalid (`EG-08: provenInvalid needs a confirmed absent prerequisite on every alternative`); a recorded tombstone with no affected consumer is history, not an affected entry (`EG-08: a recorded tombstone is listed as affected only while it explains an affected consumer`).
- **EG-08 compatibility:** a differential fuzz ran 300,000 generated 0.1-shaped calls, including malformed inputs, against the 0.1 source and this tree. Every result and every error message was identical. The script needs a checkout of the 0.1 source and is not part of `npm test`.

- **EG-09 and EG-10 oracle (`test/eg-10-alternatives.test.js`):** a second subset-enumeration oracle, written separately from the EG-08 one, that adds generations, restorations and reappearances. Over 500 seeded graphs it checks the fresh and proven-invalid sets, the four-class partition, `approvalInvalidated` on every affected entry, that no preserved node is carried by an unapproved input, and every grounding step (the edge is approved now, the input is fresh, the depth is one more than the input's, and the chain ends at a node with no dependencies). Over 600 more graphs it checks that evaluating a proposed restoration agrees with applying it and evaluating the result.
- **EG-13 equivalence (`test/eg-13-history.test.js`):** a from-scratch replay written in the test from the public helpers `applyChanges` and `reverifyInputs` and plain object edits. It keeps no checkpoints and shares nothing with `src/history.js`. For 120 random ledgers (about 1,500 revisions, with corrections, coverage changes, restorations, rewiring and visibility changes, at checkpoint intervals 1, 2, 3, 5 and 64) the serialized snapshot of every revision, as recorded and as corrected, is identical to the replay. Reading revisions in a scrambled order, and through a JSON round trip, gives the same bytes. For 60 more ledgers, the as-recorded answer of every revision is compared with the answer the shorter ledger gave when that revision was the head.
- **EG-14b oracle (`test/eg-14b-lineage.test.js`):** a model that shares nothing with `src/` and never stores a tombstone. It keeps the dependencies of every version of every node, and numbers incarnations itself. 800 random walks of batched updates, deletions, restorations and reappearances, re-verifications and rewirings, with a JSON round trip after each step, are compared with it at 9,600 points: the fresh set and the unresolved set must match exactly. 300 more walks in the versioned and standard shapes check that an edit of any live node reaches everything that really depends on it, by the model's own record, or that the lost lineage is exposed on the way.
- **EG-14b, 0.2 ledgers:** `test/fixtures/history-v1.json` was written by the packed 0.2.0 (`test/fixtures/make-history-v1.mjs`). It holds three ledgers and the 109 answers 0.2.0 gave for every `(revision, knownAt)`. After the migration each one is identical as serialized JSON.
- **EG-14b compatibility:** a differential run compared 390,000 generated calls that use no new field with the packed 0.2.0 (179,566 results and 210,434 errors). No difference. The script needs the 0.2.0 tarball and is not part of `npm test`.
- **EG-14 oracle (`test/eg-14-evidence.test.js`):** for a small incomplete snapshot it builds every world that agrees with it (each thing that was not seen may be gone, at another version, or built from something else) and judges each world as fully known, with its own two fixed points. Over 1,500 seeded graphs, `fresh` and `provenInvalidNodes` must equal what holds in every world, in both directions, and so must `provenInvalid` in `validateSnapshot`. 800 more graphs check that an incomplete manifest without evidence says nothing and that one with evidence on every node agrees with a complete one. 1,000 more check that proposing changes and applying them give the same certificates and proofs.
- **Fault injection for EG-14b and EG-14:** 39 deliberate faults were put into `src/` one at a time (20 for EG-14b, 19 for EG-14) and the suite was run against each. It caught 38. The other one changes no output: `evaluateAlternatives` keeps the projected generation of a proposed restoration on an internal record that it does not return (`validateSnapshot` returns it, and the same fault there is caught). After the first independent review, 19 more faults, each of which undoes one part of a fix, were all caught.
- **Independent review of EG-14b and EG-14 (`test/eg-14-review-regressions.test.js`):** each of the six findings of round 1 as a minimized test, followed by the same mistake elsewhere. Two of them are sweeps. One puts five kinds of dependency record on a tombstone in each of the three shapes and calls every function that reads a snapshot. The other wraps every input in a proxy that counts reads, calls the 16 functions that take a snapshot or a ledger, and allows one read per property. On the reviewed commit, 10 of the 11 tests fail; the other one checks that the explorer still works after the fix.
- **EG-15 prefix equivalence and crash tests (`test/eg-15-ledger-file.test.js`):** 40 seeded random multi-commit ledgers (seed `20261223`, all three shapes, all event types including corrections, over 200 prefixes) are replayed via `replayPrefix` and compared bit for bit against independent from-scratch recomputation via `createHistoryLedger` + `appendHistory`. Torn-tail recovery sweeps every byte offset `1..frameLen-1` of the final record; corruption sweeps every byte offset of an intact record; real child processes are `SIGKILL`ed at all six write steps and restarted; two-process optimistic concurrency races run across 6 rounds.
- **EG-12 stress (`test/eg-12-stress.test.js`):** exact step counts, not timings, wherever possible. One wall-clock bound is asserted (bounded enumeration of dense diamonds under 2 s; it takes about 5 ms).
- **Fault injection:** 21 deliberate faults were put into `src/` one at a time (9 for EG-08, 12 for EG-09..EG-13) and the suite was run against each. It caught 18. Two of the three misses are equivalent mutants in EG-08 that change no output (a redundant edge label and a redundant seed). The third was a real gap: two ledgers appended from the same parent sharing one checkpoint cache. That is now pinned as `EG-13 regression: ledgers forked from one parent never read each other's checkpoints`, and the suite catches the fault.

- **Independent review (`test/eg-review-regressions.test.js`):** a separate reviewer agent attacked the public contract with its own oracles and reported nine findings, one of them a high-severity false clearance. Each is a minimized test or a documented limit; the table is in [handoff](HANDOFF.md#independent-review). The reviewer also reported no failure in 180,000 `evaluateAlternatives` graphs, 80,000 seeds each for `validateSnapshot` and `impact`, about 70,000 explanation cases, 900 random ledgers with 1.68 million `(revision, knownAt)` views, and 90,000 mutated calls. Those runs are the reviewer's, with scripts outside this repository; they are not part of `npm test` and were made before the fixes.

EG-01..EG-07 (`index.test.js`):

- **EG-05 oracle & property checks:** Independent fixed-point reachability oracle across 60 random synthetic versioned graphs plus a 200-graph cyclic `via`-forest termination/membership property test.
- **EG-06 oracles & property checks:**
  - Independent recursive boolean DAG evaluator across 100 random small acyclic graphs with mixed `all-of`/`any-of` groups, stale edges, unknown versions, and changes.
  - Independent finite simple derivation-tree proof-search oracle + brute-force GFP oracle across 80 random small cyclic graphs verifying exact LFP freshness and `unresolvedCycleNodes = G_local* \ F_local*`.
  - 200-graph cyclic `via`-forest termination/membership property test.
- **EG-07 oracle:** Independent recursive simple-path enumerator across 60 random small cyclic directed graphs verifying exact simple-path set equality.

## Benchmarks

Sizes, runtime, memory, environment and limitations are in [docs/BENCHMARKS.md](BENCHMARKS.md), together with the two-prototype experiment.

## Negative test requirements

- Reject cross-scope nodes and changes, stale `from` versions, unknown endpoints, malformed or array-shaped records, and duplicate node, input, group-input, or change IDs.
- Reject non-array `changes` (`'invalid graph'` in `impact` for 0.1.0 parity; `'invalid change'` in EG-05..EG-07 APIs).
- Reject missing current `node.version` when `complete: true`, and reject proposed changes targeting a node with unknown current version (`version: null` when `complete: false`).
- Reject empty `group.inputs`, invalid group modes, and conflicting `consumedVersion` for the same input across groups on the same node.
- Reject invalid `explainImpact` options (negative, non-integer, or non-finite budgets; duplicate or unknown `roots`/`targets`; non-changed root IDs in `roots`; unknown/misspelled option keys).
- Read caller properties once into normalized local structures so getter/accessor inputs cannot smuggle duplicates after validation.
- Never leak caller IDs, scopes, option keys, or version strings in `Error` messages.
- Test deep-frozen inputs (`Object.freeze`) and prototype-key IDs (`__proto__`, `constructor`, `toString`, `hasOwnProperty`).

- Reject a deletion with a `to`, an empty `from` or an unknown `kind`; a deletion on an incomplete manifest (`unconfirmed deletion`); any change that targets a tombstone except `restore` and `reappear`; a restoration of a live node or with a `from`; a visibility change on a complete manifest or on the standard shape.
- Reject a tombstone with a version or dependencies, an unknown `state`, a negative or non-integer `generation`, a `restoration` on generation 0, and a `consumedGeneration` that differs between two groups of one node.
- Reject a re-verification against an input that is deleted, undeclared, of unknown version, or not an input of the consumer.
- Reject a `lineage` other than `'unresolved'`, an unresolved node that declares dependencies, former dependencies on a live node, a tombstone with both `formerInputs` and `formerGroups`, and a record in another shape than the snapshot, empty or not, in every function. Reject a `history@1` ledger with `ledger needs migration`, a `migration` event from a caller, and a correction of one.
- Reject evidence that contradicts the node or the manifest, evidence on a change other than a deletion, any value other than `'confirmedAbsent'` there, a deletion with `from: null` when the version is known or without evidence, and a `coverage` event that names an unknown node, a node twice, a statement that does not fit it, or a key other than `id` and `evidence`.
- Reject an unknown event type or key, an event that does not apply to the state before it, a correction of a correction, a correction that leaves a history that cannot replay, and an altered stored ledger (`invalid ledger`): an unknown event type or key, a correction that holds a migration or another correction, and a 0.2 ledger in which any view does not replay or that has a key 0.2 did not know.
- In `open-evidence-graph/ledger-file`: reject invalid paths (empty, NUL byte, directory), existing file on create (`ledger file exists`), missing file (`ledger file not found`), torn final records on open/load/append (`torn ledger tail`), any other corruption on open and recovery (`corrupt ledger file`), mismatched `expectedSequence` (`sequence conflict`), reused `commitId` with different content (`commit conflict`), lock timeouts (`ledger locked`), clearing an active lock without `force: true` (`lock active`), invalid prefix sequences (`invalid sequence`), unknown or malformed option keys (`invalid options`), sparse array holes, and cyclic payloads — all with fixed error strings leaking no caller values or paths.

## Before a release

Replay previous examples. Compare expected JSON outputs and errors, including unknown states. Test frozen input and repeated calls. Report operating system, Node version and test count. Mark untested environments explicitly. Run at least one independent oracle or property test for each new algorithm. Include one minimized regression for every bug found.
