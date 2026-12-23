# Verification

Run these commands in a clean clone with Node.js 22.12+ or 24 (`.github/workflows/ci.yml` configures both `22` and `24` on `push` to `main`, `pull_request`, and `workflow_dispatch`; CI has not yet executed). No installation is needed to test the core.

~~~sh
npm test
node example.mjs
npm run bench
npm pack --dry-run
npm pack
~~~

Install the tarball in an empty ESM project, run the package-name smoke test, and verify declarations with a strict NodeNext TypeScript consumer (`"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"exactOptionalPropertyTypes": true`, plus 0.1.0 baseline mutability compatibility and non-tautological runtime-shape literal checks against `index.d.ts`). Inspect packed files for unintended data, absolute paths, and private imports.

## Acceptance cases

- **EG-01..EG-04:** A changed dataset feeds two plots and one shared report. Return each node once with one traceable shortest witness (`via` always terminates at `null` within `affected`). A disconnected appendix remains outside the impact set. Cycles terminate; 20,000-node chains walk iteratively without recursion; `complete: false` survives no-ops; inputs are never mutated.
- **EG-05:** A report built against input `A1` when the snapshot already contains `A2` is flagged as `stale` even with an empty change list. Stale edges are explained before proposed changes. `stale` is distinguished from `unknownVersion`, and `possibleImpact` is distinguished from proven invalidity (`provenInvalid: false`, with `causes` carrying the evidence tier). Every `via` chain terminates at `null` within `snapshotImpact`/`affected`, with snapshot-root edges reported in `origin`.
- **EG-06:** A second demonstrably fresh alternative (`complete: true`, matching `consumedVersion`, unaffected, finitely grounded) in an `any-of` group preserves a derived item. Missing coverage (`complete: false` or unknown input version) never counts as a fresh alternative. Unresolved cycles cannot self-justify freshness. Every `via` chain terminates at `null` within `affected`, with seed edges reported in `origin`.
- **EG-07:** A diamond yields two distinct simple causal witnesses when requested. Cycles stop deterministically (simple paths only). Truncation is explicit (`truncated: true`, `reasons: [...]`), exact budget fits without `targets` are not falsely flagged, `targets` prunes dead branches, `maxDepth` pops on the first non-path child, `iterateCausalPaths` stays `truncated: true` until `done` is `true` (including early `return()`/`throw()` before first `next()`), and 20,000-node chains walk iteratively.

- **EG-08:** With `data -> plot -> report`, deleting `data` exposes `plot` (`deletedInput`) and `report` (`deletedUpstream`) with witnesses rooted at `data`, computed against the pre-delete snapshot. The post-delete tombstone snapshot gives the same answer. A tombstone is never fresh. Edges into it are `deletedInputEdges`, never stale or unknown. A surviving `any-of` alternative preserves its consumer; a deleted shared prerequisite affects every dependent. An incomplete manifest refuses a deletion and proves nothing. All four failures reproduced on 0.1 are pinned as `EG-08 Gate 1.1` to `Gate 1.4`.

## Oracle & property verification

`npm test` runs 64 tests: 36 in [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) (EG-01..EG-07, unchanged) and 28 under [`test/`](https://github.com/phil8-li/open-evidence-graph/tree/main/test) (EG-08). Test files are in the source repository and are not included in the consumer tarball.

- **EG-08 oracle (`test/eg-08-oracle.test.js`):** an independent reference that shares no code or algorithm with `src/`. It enumerates every subset of nodes to find fixed points (least fixed point = intersection of all closed subsets, greatest = union of all consistent ones), uses a Floyd-Warshall matrix for reachability and shortest distance, and plain recursion for simple paths. Four seeded sweeps cover 1,200 graphs of at most 6 nodes:
  - 400 complete manifests with tombstones, deletions, updates, `all-of`/`any-of` groups, and cycles;
  - 300 graphs with dangling references in report mode, on complete and incomplete manifests;
  - 300 incomplete manifests, with and without tombstones;
  - 200 0.1-shaped graphs, which must gain no lifecycle fields.

  Each graph is checked in all three snapshot shapes: fresh, affected, preserved, proven-invalid and unresolved-cycle sets; all four edge lists; per-entry causes; `via` termination; shortest deletion witnesses; the exact simple-path set from `explainImpact`; and equality between the pre-delete evaluation and the post-delete tombstone snapshot. Each sweep asserts minimum counts of the interesting cases so a generator change cannot silently hollow it out. `EG_ORACLE_SCALE=40 npm test` runs a 40x deeper sweep (48,000 graphs).
  - **Oracle strength:** nine deliberate faults were injected into `src/` one at a time. The oracle caught seven. The two it missed are equivalent mutants (a redundant edge label and a redundant seed) that do not change any output.
  - **Edge cases found while building it, kept as regression tests:** a cycle through a tombstone alternative stays an unresolved cycle and is not proven invalid (`EG-08: provenInvalid needs a confirmed absent prerequisite on every alternative`); a recorded tombstone with no affected consumer is history, not an affected entry (`EG-08: a recorded tombstone is listed as affected only while it explains an affected consumer`).
- **EG-08 compatibility:** a differential fuzz ran 300,000 generated 0.1-shaped calls, including malformed inputs, against the 0.1 source and this tree. Every result and every error message was identical. The script needs a checkout of the 0.1 source and is not part of `npm test`.

EG-01..EG-07 (`index.test.js`):

- **EG-05 oracle & property checks:** Independent fixed-point reachability oracle across 60 random synthetic versioned graphs plus a 200-graph cyclic `via`-forest termination/membership property test.
- **EG-06 oracles & property checks:**
  - Independent recursive boolean DAG evaluator across 100 random small acyclic graphs with mixed `all-of`/`any-of` groups, stale edges, unknown versions, and changes.
  - Independent finite simple derivation-tree proof-search oracle + brute-force GFP oracle across 80 random small cyclic graphs verifying exact LFP freshness and `unresolvedCycleNodes = G_local* \ F_local*`.
  - 200-graph cyclic `via`-forest termination/membership property test.
- **EG-07 oracle:** Independent recursive simple-path enumerator across 60 random small cyclic directed graphs verifying exact simple-path set equality.

## Benchmark observations

Reproducible via [`bench.mjs`](https://github.com/phil8-li/open-evidence-graph/blob/main/bench.mjs) (`npm run bench`, repository-only script not packed in the consumer tarball) on synthetic 20,000-node linear chains (single-process cold run):

- **Environment:** macOS (`darwin` `arm64`, 15 CPUs), Node.js `v26.8.2`, `36/36` tests passing.
- **Untested environments:** Node.js `22.12+` and `24` were not installed locally on this machine; `.github/workflows/ci.yml` configures both on `ubuntu-latest` (`push` to `main`, `pull_request`, `workflow_dispatch`), configured and not yet executed.
- **Measurements (`N = 20,000` nodes, `19,999` edges):**
  - `impact`: `15.57 ms`, heap delta `14.03 MB`, `20,000` affected nodes.
  - `validateSnapshot`: `25.78 ms`, heap delta `36.28 MB`, `19,999` affected nodes (`1` stale edge).
  - `evaluateAlternatives`: `73.14 ms`, heap delta `9.83 MB`, `20,000` affected nodes (`0` fresh).
  - `explainImpact` (`targets: ['19999']`, `maxDepth: 20000`, `maxPaths: 1`, `maxSteps: 20005`): `18.66 ms`, heap delta `32.49 MB`, `1` path of depth `19,999`, `examinedEdges=19,999`.
- **Limitations:**
  - In `explainImpact`, requesting all intermediate prefixes on a 20,000-node chain without `targets` and with a large `maxPaths` would materialize O(N²) total path elements across emitted arrays; callers on deep chains should pass `targets` or keep `maxPaths` bounded.
  - Worst-case dense graphs have exponentially many simple paths; default limits (`maxRoots: 64`, `maxDepth: 64`, `maxPaths: 256`, `maxSteps: 10000`) bound work to at most `maxSteps` expansions and O(`maxSteps * min(V, maxDepth + 1)`) examined edges (independent of hub out-degree) and report truncation explicitly.

## Negative test requirements

- Reject cross-scope nodes and changes, stale `from` versions, unknown endpoints, malformed or array-shaped records, and duplicate node, input, group-input, or change IDs.
- Reject non-array `changes` (`'invalid graph'` in `impact` for 0.1.0 parity; `'invalid change'` in EG-05..EG-07 APIs).
- Reject missing current `node.version` when `complete: true`, and reject proposed changes targeting a node with unknown current version (`version: null` when `complete: false`).
- Reject empty `group.inputs`, invalid group modes, and conflicting `consumedVersion` for the same input across groups on the same node.
- Reject invalid `explainImpact` options (negative, non-integer, or non-finite budgets; duplicate or unknown `roots`/`targets`; non-changed root IDs in `roots`; unknown/misspelled option keys).
- Read caller properties once into normalized local structures so getter/accessor inputs cannot smuggle duplicates after validation.
- Never leak caller IDs, scopes, option keys, or version strings in `Error` messages.
- Test deep-frozen inputs (`Object.freeze`) and prototype-key IDs (`__proto__`, `constructor`, `toString`, `hasOwnProperty`).

## Before a release

Replay previous examples. Compare expected JSON outputs and errors, including unknown states. Test frozen input and repeated calls. Report operating system, Node version and test count. Mark untested environments explicitly. Run at least one independent oracle or property test for each new algorithm. Include one minimized regression for every bug found.
