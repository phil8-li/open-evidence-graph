# Open Evidence Graph

Trace which derived artifacts require review when versioned inputs change.

Data teams refresh reports after a dataset update. Build engineers identify downstream outputs affected by a changed source while preserving traceable explanations, snapshot staleness checks, alternative-source preservation, and explicit truncation bounds.

## Run locally

Node.js 22.12+ or 24. Zero runtime dependencies. No accounts, paid APIs, or model calls. The `private` npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate ESM project with `npm install /absolute/path/to/open-evidence-graph-0.1.0.tgz`. Import using the package name. No npm registry availability is implied.

~~~js
import {
  evaluateAlternatives,
  explainImpact,
  impact,
  iterateCausalPaths,
  validateSnapshot,
} from 'open-evidence-graph'

const node = (id, inputs = []) => ({ id, inputs, scope: 'demo', version: '1' })
const graph = {
  scope: 'demo',
  complete: true,
  nodes: [node('data'), node('plot', ['data']), node('report', ['plot'])],
}
console.log(impact(graph, [{ scope: 'demo', id: 'data', from: '1', to: '2' }]))
~~~

## Public API

- **`impact(graph, changes)` (EG-01..EG-04):** Validates a single scoped snapshot and change preconditions, reverses input edges, and runs iterative multi-source BFS. Returns `{ complete, affected: [{ id, via }] }` with `via: null` on changed roots and shortest-witness ties broken by change order then node declaration order. Following `via` backwards always stays within `affected` and terminates at `null`.
- **`validateSnapshot(graph, changes = [])` (EG-05):** Validates consumed input versions on edges **before** propagating proposed changes. Separates `staleEdges` (observed version mismatch) from `unknownVersionEdges` (absent consumed or current version), explains pre-change `snapshotImpact` even with `changes = []`, combines snapshot findings with proposed changes into `affected`, and marks every affected item as `assessment: 'possibleImpact'` with `provenInvalid: false` (while `causes` carries the direct vs. transitive evidence tier). Every root (changed or snapshot-seeded) carries `via: null` so following `via` always terminates at `null` within `snapshotImpact`/`affected`; snapshot-seeded roots carry the triggering upstream edge in `origin: { kind: 'staleEdge' | 'unknownVersionEdge', from }`.
- **`evaluateAlternatives(graph, changes = [])` (EG-06):** Evaluates conjunctive (`all-of`) and disjunctive (`any-of`) dependency groups using iterative O(V + E) **least-fixed-point grounding** (`cycleSemantics: 'least-fixed-point-grounding'`). A demonstrably fresh alternative in an `any-of` group preserves a derived node only when coverage is complete (`complete: true`) and the alternative has a matching consumed version and finite grounded derivation. Unresolved cycles cannot self-justify freshness and are isolated in `unresolvedCycleNodes`. Every affected root carries `via: null` (with `origin: { kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle', from }` when edge- or cycle-seeded) so following `via` always terminates at `null` within `affected`.
- **`iterateCausalPaths(graph, changes, options?)` & `explainImpact(graph, changes, options?)` (EG-07):** Iterative simple-path DFS enumerator and bounded collector with `roots`, `targets`, `maxRoots`, `maxDepth`, `maxPaths`, and `maxSteps` budgets (defaults exported as `DEFAULT_EXPLAIN_LIMITS`; unknown option keys are rejected eagerly). Stops deterministically on cycles (simple paths only), handles 20,000+ node chains without recursion, pre-prunes non-reaching branches when `targets` is supplied, and explicitly reports `{ truncated, reasons, omittedRoots, stats }` (with `truncated: true` on `iterateCausalPaths` until `done` is `true`, and `consumerStopped` recorded on early `break`, `return()`, or `throw()`).

- **Deletion as a first-class change (EG-08):** Every API above accepts a deletion change `{ scope, id, kind: 'delete', from }` (no `to`) and a tombstone node `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }`. A deletion is evaluated against the pre-delete snapshot, so every former consumer is reached and labelled `deletedInput` or `deletedUpstream`, with witnesses rooted at the deleted node. Edges into a tombstone are reported as `deletedInputEdges`, separately from `staleEdges` and `unknownVersionEdges`. A tombstone is never `fresh`; a surviving `any-of` alternative still preserves its consumer. A consumer whose mandatory prerequisite is confirmed absent is `provenInvalid`; a version change stays `possibleImpact`. An incomplete manifest refuses a deletion (`unconfirmed deletion`) and never proves anything. `applyDeletion(graph, deletions)` and `migrateToTombstoneSnapshot(graph, options)` produce tombstone snapshots. See [migration](docs/MIGRATION.md).

## Semantics & guarantees

- **Immutability & prototype safety:** Caller inputs are read once into local structures and never mutated (verified with deep-frozen inputs and accessor-property regressions). All internal lookups use `Map` and `Set`.
- **Trust boundary:** Invalid boundaries fail the entire call without leaking caller IDs, scopes, option keys, or version strings in `Error` messages.
- **Explicit unknowns:** `complete: false` is preserved unchanged; missing coverage never proves freshness or exhaustiveness.
- **Complexity:** `impact`, `validateSnapshot`, and `evaluateAlternatives` run in O(V + E + C) iterative time and space. `explainImpact` runs O(V + E) validation (plus optional reverse-BFS pruning when `targets` is given) followed by bounded DFS visiting at most `maxSteps` nodes, emitting at most `maxPaths` paths, and examining at most O(`maxSteps * min(V, maxDepth + 1)`) edges (independent of hub out-degree, because `maxDepth` pops after the first non-path child).

## Migration notes (0.1.0 baseline -> EG-05..EG-07)

- `impact(graph, changes)` preserves the EG-01..EG-04 runtime and TypeScript contracts (including mutable 0.1.0 baseline types and `'invalid graph'` on non-array `changes`) for plain JSON object inputs and outputs.
- **Trust-boundary hardening:** Array-shaped records (`Array.isArray(record)` with extra properties) are now rejected with `'invalid graph'`, `'invalid node'`, or `'invalid change'` rather than treated as plain JSON objects.
- EG-05 (`validateSnapshot`), EG-06 (`evaluateAlternatives`), and EG-07 (`iterateCausalPaths`, `explainImpact`, `DEFAULT_EXPLAIN_LIMITS`) are additive named exports from `'open-evidence-graph'`.
- **EG-08:** every `{ scope, id, from, to }` call returns a result deep-equal to the previous release. Lifecycle fields appear only when a call uses a tombstone, a change `kind`, `lifecycle: true`, or `danglingReferences: 'report'`. `kind`, `state`, `lifecycle`, and `danglingReferences` are now reserved keys. Details and old-snapshot fixtures: [docs/MIGRATION.md](docs/MIGRATION.md).

## Start contributing

Read [AGENTS.md](https://github.com/phil8-li/open-evidence-graph/blob/main/AGENTS.md), [handoff](docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md), [migration](docs/MIGRATION.md) and [roadmap](docs/ROADMAP.md). See the [API declarations](index.d.ts). [MIT](LICENSE).
