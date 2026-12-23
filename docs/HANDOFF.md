# Open Evidence Graph — engineering handoff

**State:** Milestones EG-01 through EG-07 are implemented and hardened after cross-family adversarial review on branch `feat/eg-05-07` (based on `597447f3c96a775d81611e908668039f45ed71f9`). Zero runtime dependencies; modular ESM source under `src/` re-exported via [index.js](../index.js) with strict declarations in [index.d.ts](../index.d.ts). Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

**Reproduce and verify:**

~~~sh
npm test
node example.mjs
npm run bench
npm pack --dry-run
~~~

Local verification (`darwin` `arm64`, Node `v26.8.2`): `36/36` tests pass, `node example.mjs` exits `0`, `npm run bench` reproduces the 20,000-node chain measurements in [docs/TESTING.md](TESTING.md), and the isolated packed tarball smoke test + strict NodeNext TypeScript consumer (`typescript@~5.8.0`, `exactOptionalPropertyTypes: true`, 0.1.0 baseline mutability check, and runtime-shape literal check) exits `0`.

## Implemented and hardened milestones (`feat/eg-05-07`)

1. **EG-01..EG-04 (Baseline preserved):** `impact(graph, changes)` preserves plain-JSON runtime behavior, `'invalid graph'` on non-array `changes`, and mutable 0.1.0 TypeScript declarations (`GraphNode`, `Graph`, `Change`, `AffectedNode`, `ImpactResult`). Hardened to read `node.inputs` once, reject array-shaped records, and support deep-frozen inputs and prototype-key IDs.
2. **EG-05 (Versioned edges):** `validateSnapshot(graph, changes = [])` in `src/versioned.js`. Explains `staleEdges`, `unknownVersionEdges`, and pre-change `snapshotImpact` before propagating proposed changes. Marks all affected nodes `assessment: 'possibleImpact'`, `provenInvalid: false` (`causes` carries the direct vs. transitive evidence tier). Every root carries `via: null` so `via` always terminates at `null` within `snapshotImpact`/`affected`, with snapshot-root edges recorded in `origin: { kind: 'staleEdge' | 'unknownVersionEdge', from }`.
3. **EG-06 (Independent alternatives):** `evaluateAlternatives(graph, changes = [])` in `src/alternatives.js`. Supports `all-of` and `any-of` edge groups with O(V + E) iterative least-fixed-point grounding (`cycleSemantics: 'least-fixed-point-grounding'`), exact cycle diagnosis (`unresolvedCycleNodes = G_local* \ F_local*`), strict missing-coverage rules, terminating `via` forest, and seed `origin: { kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle', from }`. Verified against independent acyclic and cyclic brute-force oracles plus a 200-graph cyclic `via`-forest property test.
4. **EG-07 (Bounded explanations):** `iterateCausalPaths`, `explainImpact`, and `DEFAULT_EXPLAIN_LIMITS` in `src/explain.js`. Iterative simple-path DFS handles 20,000+ node chains without recursion, pre-prunes dead branches via O(V + E) reverse BFS when `targets` is supplied, pops immediately after the first non-path child at `depth >= maxDepth` (eliminating hub out-degree CPU amplification), rejects unknown/misspelled option keys eagerly, exposes `stats.examinedEdges`, and keeps `iterateCausalPaths.truncated === true` until `done === true` (including early `return()`/`throw()` before first `next()`).
5. **CI & packaging:** `.github/workflows/ci.yml` configures Node `22` and `24` on `push` to `main`, `pull_request`, and `workflow_dispatch` with tarball pack, isolated ESM consumer smoke test, and pinned `typescript@~5.8.0` NodeNext verification (`strict`, `exactOptionalPropertyTypes`, 0.1.0 mutability check, and generated runtime-shape literal check). `package.json` `"files"` includes `src` and excludes tests and `bench.mjs`.

## Residual risks & known limitations

- **Untested Node 22 / 24 runtime environments:** Local verification ran on Node `v26.8.2` (`darwin` `arm64`). `.github/workflows/ci.yml` runs on `push` to `main`, `pull_request`, and `workflow_dispatch`; Node `22` and `24` jobs are **configured, not yet executed** until a PR is opened or the workflow runs.
- **Unresolved feedback loops in `evaluateAlternatives`:** Under LFP grounding, every cycle with no external grounded escape is flagged in `affected` (`unresolvedCycle`) even with zero changes and all fresh edges, whereas `validateSnapshot` calls those edges clean. Callers with intentional feedback loops must ground or break them explicitly.
- **Proposed reversion (`A2 -> A1`) in `validateSnapshot`:** Reverting an input to an older consumed version still flags the snapshot edge as `stale` and marks downstream consumers `possibleImpact` because version labels do not prove idempotent content reversion.
- **Simple-path & partial-graph scope in `explainImpact`:** Exhaustiveness (`truncated: false`) applies only to simple paths in the supplied snapshot; non-simple walks are excluded by definition and `complete: false` snapshots make no claim about unobserved nodes.
- **Caller-raised budgets in `explainImpact`:** Default limits are bounded and hub out-degree amplification at `maxDepth` is eliminated, but raising `maxPaths`/`maxDepth`/`maxSteps` arbitrarily on deep chains or dense graphs can still materialize O(N²) path elements or O(`maxSteps * min(V, maxDepth + 1)`) examined edges.

## EG-08 (branch `feat/eg-08-first-class-tombstones`)

Deletion is a first-class change. See [architecture](ARCHITECTURE.md#deletion-and-tombstones-eg-08) and [migration](MIGRATION.md).

- Inputs: deletion change `{ scope, id, kind: 'delete', from }`, tombstone node `{ scope, id, state: 'deleted', ... }`, snapshot policy `danglingReferences: 'report'`.
- Shared parsing lives in `src/validation.js` (`validateChanges`, `parseTombstone`, `isTombstoneState`). `src/lifecycle.js` holds `applyDeletion` and `migrateToTombstoneSnapshot`.
- Each API keeps its 0.1 code path and returns 0.1 results for 0.1 inputs. Lifecycle fields are added only when a tombstone, a `kind`, or `'report'` is present.
- Verified locally on Linux, Node `v22.23.2` and `v24.23.0`: `64/64` tests (`36` unchanged in `index.test.js`, `28` in `test/`).

Known limits of EG-08:

- A snapshot cannot hold both a confirmed deletion and an unknown version. `version: null` needs `complete: false`, and an incomplete manifest reports every tombstone as unconfirmed.
- `provenInvalid` means the declared derivation cannot be reproduced. It does not say the artifact's content is wrong.
- A restored node is not modelled yet. A change of any kind that targets a tombstone is rejected.

## Next unresolved ticket

- **EG-09 | Restoration and reappearance:** Model restoring a deleted node separately from regaining visibility of an unobserved one. Restoring a source, even at the same version, must not reinstate an approval that the deletion invalidated.
