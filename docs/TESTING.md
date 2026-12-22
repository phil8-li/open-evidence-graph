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

## Oracle & property verification

All 36 tests live in [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) in the source repository (not included in the consumer tarball):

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
