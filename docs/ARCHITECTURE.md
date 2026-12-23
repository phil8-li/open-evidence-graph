# Architecture

## Contract

[Declarations](../index.d.ts) describe all public input and output types. The pure entry point is [index.js](../index.js), which re-exports modular implementations under [src/](../src/). Start with [the runnable consumer](../example.mjs).

### Core impact propagation (`impact`, EG-01..EG-04)

`impact(graph, changes)` validates a single scoped snapshot and change preconditions. It reverses the input edges and performs iterative multi-source breadth-first traversal. Each affected node has one shortest predecessor `via`, with `null` for changed roots. Ties follow change order then node declaration order. Follow `via` backwards to reconstruct one shortest cause; the walk always stays within `affected` and terminates at `null`.

Expected O(nodes + edges + changes) time and space. All dependencies are mandatory. Cycles are allowed and terminate. Transitive reachability signals possible impact only. Input versions belong to one trusted snapshot. Missing nodes are rejected even in partial graphs unless the snapshot opts in to `danglingReferences: 'report'`. Deletions are first-class changes; see [Deletion and tombstones](#deletion-and-tombstones-eg-08).

### Versioned edges and snapshot validation (`validateSnapshot`, EG-05)

`validateSnapshot(graph, changes = [])` inspects consumed input versions recorded on dependency edges **before** propagating proposed changes.

- Each node declares `inputs: readonly { id: string; consumedVersion?: string | null | undefined }[]`.
- `node.version` must be a non-empty string when `complete === true`. When `complete === false`, `node.version` may be `null` or `undefined` to represent an unobserved current version in an incomplete snapshot.
- `input.consumedVersion` may be a non-empty string, or `null`/`undefined` when the derived artifact did not record the input version it was built against.
- Malformed values (empty/whitespace strings, non-strings, non-array `changes` rejected with `'invalid change'`, dangling node IDs, duplicate node or input IDs, cross-scope nodes/changes, duplicate change IDs, or a proposed change targeting a node with unknown current version) are rejected before returning results.
- Every edge is classified into one of three disjoint states:
  - `fresh`: both `consumedVersion` and upstream `currentVersion` are known strings and `consumedVersion === currentVersion`.
  - `stale`: both are known strings and `consumedVersion !== currentVersion` (observed version mismatch).
  - `unknownVersion`: either `consumedVersion`, upstream `currentVersion`, or both are absent (`null`/`undefined`), with explicit `reason` (`missingConsumedVersion`, `missingCurrentVersion`, or `missingBothVersions`).
- **Phase 1 (Snapshot validation before proposed changes):** `staleEdges`, `unknownVersionEdges`, and `snapshotImpact` are computed strictly from the current snapshot before applying `changes`. A derived node with a stale or unknown-version input is flagged even when `changes` is empty or contains only no-op changes, and its downstream consumers are marked transitively in `snapshotImpact`.
- **Phase 2 (Proposed changes):** effective changes (`from !== to`, validated against known current versions) are combined with snapshot findings to produce `affected`.
- **Terminating `via` forest & seed `origin`:** Every root of the BFS forest (changed root or snapshot-seeded root) has `via: null`, and every transitive descendant has `via` pointing to an earlier node in `snapshotImpact`/`affected`. Following `via` backwards is guaranteed to stay inside the result array and terminate at `null` even on mutually stale or self-stale graphs. When a root was seeded by a snapshot edge rather than a proposed change, `origin` records `{ kind: 'staleEdge' | 'unknownVersionEdge', from }`; otherwise `origin` is `null`.
- **Possible impact vs. proven invalidity:** static dependency and version mismatches never prove that a derived output's semantic value changed. Every affected entry carries the safety invariants `assessment: 'possibleImpact'` and `provenInvalid: false`, while `causes` carries the evidence tier distinguishing direct findings (`'staleEdge'`, `'unknownVersionEdge'`, `'proposedChange'`) from `'transitive'` reachability.

#### Documented ambiguous cases (EG-05)

1. **Downstream propagation from an already-stale node with `changes = []`:** If `data` is at `A2`, `plot` consumed `data@A1` (stale), and `report` consumed `plot@P1` while `plot` is currently `P1` (fresh direct edge), `plot` is seeded as a snapshot root (`via: null`, `origin: { kind: 'staleEdge', from: 'data' }`, `causes: ['staleEdge']`), and `report` is included in `snapshotImpact` and `affected` with `via: 'plot'`, `origin: null`, and `causes: ['transitive']` because refreshing `plot` may alter `plot`. `data` itself is not affected.
2. **Proposed reversion to a previously consumed version (`A2 -> A1`):** If `plot` consumed `A1`, the snapshot holds `A2`, and a proposed change moves `data` from `A2` back to `A1`, Phase 1 still flags `data -> plot` as `stale` in the snapshot and Phase 2 still flags `plot` for review because version labels do not guarantee idempotent content reversion.
3. **Missing current node version in `complete: true` vs. `complete: false`:** Claiming `complete: true` while omitting a node's current `version` is contradictory and rejected (`invalid node`). Callers with unobserved current versions must set `complete: false`, which yields explicit `unknownVersion` edges rather than silent assumptions.

### Independent alternatives (`evaluateAlternatives`, EG-06)

`evaluateAlternatives(graph, changes = [])` models conjunctive (`all-of`) and disjunctive (`any-of`) dependency groups on each node (`groups: readonly { mode: 'all-of' | 'any-of'; inputs: readonly { id: string; consumedVersion?: string | null | undefined }[] }[]`).

- A node requires **all** of its declared `groups` to be satisfied.
- An `all-of` group is satisfied iff **every** input in the group is locally version-fresh (`consumedVersion === upstream.version`, both known strings) and its upstream node is demonstrably fresh.
- An `any-of` group is satisfied iff **at least one** input in the group is locally version-fresh and its upstream node is demonstrably fresh.
- Empty `group.inputs`, duplicate input IDs within a single group, conflicting `consumedVersion` values for the same `(node, input)` pair across groups on the same node, or non-array `changes` (`'invalid change'`) are rejected.
- **Terminating `via` forest & seed `origin`:** Every affected root (changed root, snapshot-seeded root, or unresolved-cycle seed) has `via: null` and every BFS descendant has `via` pointing to an earlier node in `affected`. Following `via` backwards always stays within `affected` and terminates at `null`. Snapshot- and cycle-seeded roots record `origin: { kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle', from }`; `proposedChange` roots and transitive nodes have `origin: null`. Safety invariants `assessment: 'possibleImpact'` and `provenInvalid: false` hold on every affected entry while `reasons` carries the evidence tier.

#### Semantics for unresolved cycles (defined before implementation)

Demonstrable freshness is defined by **least fixed-point (LFP) grounding** (`F*`), never by optimistic greatest fixed-point (GFP) assumptions:

- Define the monotone freshness operator `T(F)` on node sets `F ⊆ V`: `v ∈ T(F)` iff `v ∉ Changed`, `v.version` is known, and every group `g` of `v` is satisfied using only locally version-fresh edges from nodes in `F`.
- **When `complete === true`:** `F*` is the unique least fixed point of `T` starting from `F_0 = ∅`. A node belongs to `F*` iff it has a **finite acyclic grounded derivation** whose leaves are unchanged source nodes (`groups: []`) and whose edges are all locally version-fresh.
  - **Self-referential cycle with no fresh grounded escape** (e.g. `a: any-of(b)`, `b: any-of(a)`, or `a: any-of(b, src)` where `src` changed): neither `a` nor `b` enters `F*`. A cycle cannot self-justify freshness.
  - **Cycle with a fresh grounded escape** (e.g. `a: any-of(b, src)`, `b: all-of(a)` where `src` is unchanged and fresh): `src ∈ F_1`, `a ∈ F_2`, `b ∈ F_3`, so the cycle is grounded and resolved (`a, b ∈ F*`).
- **Exact cycle diagnosis (`unresolvedCycleNodes`):** Let `G_local*` be the greatest fixed point of `T` (starting from `V`) and `F_local*` be the least fixed point of `T` (starting from `∅`), both evaluated locally without requiring `complete`. Then `unresolvedCycleNodes = G_local* \ F_local*`. On acyclic graphs `G_local* === F_local*`, so `unresolvedCycleNodes` is always empty; on cyclic graphs it isolates exactly those nodes that would be falsely marked fresh without LFP grounding.
- **Incomplete coverage rule (`complete === false`):** Missing coverage must never count as a fresh alternative. When `complete === false`, `F* = ∅`, so no untouched branch in an `any-of` group can preserve a disturbed node. Unrelated, undisturbed, structurally grounded nodes remain outside `affected`, while `complete: false` is preserved on the output (consistent with EG-04).
- Both `F*` and `G*` are computed with iterative O(V + E) worklist algorithms (Dowling–Gallier unit propagation / reverse propagation) with zero recursion.

### Bounded causal explanations (`iterateCausalPaths` and `explainImpact`, EG-07)

`iterateCausalPaths(graph, changes, options?)` and `explainImpact(graph, changes, options?)` enumerate **simple causal paths** (no repeated node on any path) from selected changed roots using an **iterative** depth-first search stack (no call-stack recursion, safe for 20,000+ node chains).

- **Budgets and selection:**
  - `roots?: readonly string[] | undefined` — optional ordered subset of effective changed roots to inspect (validated against effective changed roots).
  - `targets?: readonly string[] | undefined` — optional set of target node IDs to emit paths for (validated against graph nodes). When supplied, an iterative O(V + E) reverse BFS precomputes target-reaching nodes to prune dead branches, and the stack stops extending a path once all requested targets are already on the current simple path.
  - `maxRoots?: number | undefined` (default `64`) — maximum number of selected roots explored.
  - `maxDepth?: number | undefined` (default `64`) — maximum edge count from a root (`0` emits only `[root]`). At `depth >= maxDepth`, the walker records `'maxDepth'` on the first non-path child and pops immediately instead of scanning the remaining out-degree.
  - `maxPaths?: number | undefined` (default `256`) — maximum total paths emitted.
  - `maxSteps?: number | undefined` (default `10000`) — maximum iterative DFS node expansions.
  - All numeric budgets must be finite non-negative safe integers (`>= 0`). Unknown/misspelled option keys are rejected eagerly with `'invalid options'`.
- **Explicit truncation:** Every cut-off condition records a canonical reason in `reasons` (`'maxRoots' | 'maxDepth' | 'maxPaths' | 'maxSteps' | 'consumerStopped'`) and sets `truncated: true`.
  - Without `targets`, hitting an exact budget boundary when no additional paths/roots/steps remain does **not** falsely mark `truncated: true`.
  - With `targets`, reverse-reachability pruning eliminates dead branches; on cyclic multi-target graphs, a branch whose remaining target is reachable only through nodes already on the current simple path may still conservatively report truncation when cut off by `maxDepth` or `maxSteps` (soundness: `truncated: false` is always exhaustive).
  - On `iterateCausalPaths`, `truncated` is always `true` while `done` is `false` (meaningful as an exhaustiveness check only once `done` is `true`). Stopping iteration early via `break`, `return()`, or `throw()` (including before the first `next()`) sets `done = true` and records `'consumerStopped'`.
- **Cycles & stats:** Encountering a node already on the current path skips that edge (`stats.cyclesSkipped++`) and terminates deterministically without triggering false truncation. `stats` reports `{ visitedSteps, emittedPaths, cyclesSkipped, examinedEdges }`. Total DFS edge examinations are bounded by O(`maxSteps * min(V, maxDepth + 1)`), independent of node out-degree.

### Deletion and tombstones (EG-08)

A deletion is not a version. 0.1 could only express it with a fake `to` string, by omitting the node, or by downgrading the manifest to `complete: false`. Each workaround gave a wrong answer: a deleted node certified `fresh`, an `unresolved edge` failure, or a snapshot that can certify nothing. EG-08 adds two typed inputs and keeps every 0.1 call unchanged.

**Inputs**

- Deletion change: `{ scope, id, kind: 'delete', from, tombstoneAt? }`. It has no `to`. `from` must equal the node's current version. `kind: 'update'` is an optional explicit spelling of the 0.1 change. Any other `kind` is rejected.
- Tombstone node, valid in all three snapshot shapes: `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }`. It has no `version` and no dependencies (`inputs` and `groups` are absent or empty). `state: 'live'` is an optional explicit spelling of an ordinary node. Any other `state` is rejected.
- Snapshot opt-in `lifecycle: true`, and snapshot policy `danglingReferences: 'reject' | 'report'`. The default `'reject'` is the 0.1 contract: an edge to an undeclared node fails the call with `unresolved edge`. `'report'` records the edge instead.
- `tombstoneAt` is an opaque caller label. The library never reads a clock and never interprets it.

**Lifecycle-aware calls.** A call is lifecycle-aware when the snapshot holds a tombstone, sets `lifecycle: true` or `danglingReferences: 'report'`, or any change carries `kind`. `lifecycle: true` is the explicit opt-in for a snapshot that holds no tombstone yet. Only lifecycle-aware calls return the fields below. Every other call returns a result deep-equal to 0.1. This was checked differentially against the 0.1 source on 300,000 generated calls, including malformed inputs.

**Pre-delete semantics.** A proposed deletion is evaluated against the snapshot as it stands, before any edge is removed. With `data -> plot -> report`, deleting `data` reaches `plot` (`deletedInput`) and `report` (`deletedUpstream`). `applyDeletion` then replaces the node with a tombstone in place and keeps the consumers' declared edges, so evaluating the post-delete snapshot reaches the same consumers. The oracle suite asserts this pre/post equality on every generated deletion.

**Witnesses root at deleted nodes.** Traversal runs in two phases. Phase 1 starts from deleted nodes (proposed deletions in change order, then recorded tombstones in declaration order) and claims their whole downstream closure. Phase 2 starts from updates and snapshot seeds and claims only what no deletion reaches. So any entry a deletion can explain has a `via` chain that is a shortest path from a deleted node. In `explainImpact`, a node being deleted starts a path and never appears inside one.

**A tombstone is listed as affected only while it explains something.** A proposed deletion is a change root and is always listed, as in 0.1. A recorded tombstone is listed only as the root of an affected consumer's witness. Once every consumer is preserved or has dropped the reference, the tombstone is history: it stays in `tombstones` and `deletions`, never in `fresh`, and no longer in `affected`.

**Edge classes.** Every declared edge falls in exactly one class:

| Class | Upstream node | Reported in |
| --- | --- | --- |
| fresh | live, versions match | nowhere |
| stale | live, versions differ | `staleEdges` |
| unknown version | live, a version is absent | `unknownVersionEdges` |
| deleted input | tombstone | `deletedInputEdges` |
| dangling | not declared (`'report'` only) | `danglingReferences` |

**Possible impact versus proven invalid.** A version change never proves that a derived artifact is wrong, so it stays `assessment: 'possibleImpact'`. A confirmed absent prerequisite is different: the recorded derivation can no longer be reproduced. An entry is `provenInvalid` when the manifest is complete and every declared way of grounding it needs a node that is deleted or missing.

- `validateSnapshot`: every input is mandatory, so the proof is downstream reachability from deleted nodes and from consumers of missing nodes.
- `evaluateAlternatives`: a least fixed point. An `all-of` group fails when one input is absent or proven invalid. An `any-of` group fails only when every alternative is. A cycle cannot prove itself invalid, just as it cannot prove itself fresh.

**Incomplete manifests assert nothing.** With `complete: false`:

- a deletion change is refused with `unconfirmed deletion`, after malformed-input checks;
- a recorded tombstone is accepted but reported `confirmed: false`, and nothing is `provenInvalid`;
- a dangling reference resolves to `unobserved`, not `missingNode`;
- `fresh` and `preserved` stay empty, as in 0.1.

A node whose current version is unknown (`version: null`) stays an `unknownVersionEdge`. Lost access is never reported as deletion.

**Helpers.** `applyDeletion(graph, deletions)` and `migrateToTombstoneSnapshot(graph, options)` return new normalized snapshots and never mutate or alias their inputs. Migration converts declared deletions and sentinel versions. It returns references it cannot resolve instead of guessing that they were deleted.

**Rejected alternatives.**

- `to: null` as the deletion marker. One missing property would turn an update into a deletion, and TypeScript consumers under `exactOptionalPropertyTypes` could not tell the two apart.
- A separate `tombstones` array beside `nodes`. It loses declaration order, which decides witness ties, and splits one ID namespace across two lists.
- Always returning the new fields. `impact` results are compared with strict deep equality by existing consumers and by this repository's tests, so new keys on 0.1 calls would be a breaking change.

## Reuse assessment

Before implementing EG-05..EG-07, we evaluated both generic JavaScript graph containers and domain-specific impact/rebuild tools against this repository's synthetic acceptance case (scoped revision checks, stale vs. unknown edge versions, `all-of`/`any-of` LFP grounding, bounded simple-path witnesses with explicit truncation, immutable inputs, zero required runtime dependencies).

### Generic JavaScript graph libraries

Metadata below reflects `latest` versions queried from `https://registry.npmjs.org` on 2026-12-22:

| Package | Version (`latest`) | Published | License | Repository / Homepage | Runtime deps | Fit vs. synthetic acceptance case |
| --- | --- | --- | --- | --- | --- | --- |
| `@dagrejs/graphlib` | `4.1.0` | `2026-12-10` | MIT | https://github.com/dagrejs/graphlib#readme | none | Directed/multigraph structures and classic algorithms (`alg.preorder`, `alg.dijkstra`, `alg.findCycles`, `alg.tarjan`). No scoped revision preconditions, no stale vs. unknown edge-version semantics, no `all-of`/`any-of` LFP grounding, no bounded simple-path witness iterator with explicit truncation, and mutable graph instances. Suitable as an optional layout/SCC adapter, not a drop-in core. |
| `dependency-graph` | `1.0.0` | `2023-12-06` | MIT | https://github.com/jriecken/dependency-graph#readme | none | Provides `DepGraph` with `dependantsOf` and topological order. Treats all edges as mandatory, throws on cycles by default (`circular: true` disables cycle detection without grounding), has no versioned edges, no `any-of` groups, no shortest witness `via`, and no bounded path budgets. |
| `graphology` | `0.26.0` | `2025-01-26` | MIT | https://github.com/graphology/graphology#readme | `events` (`^3.3.0`) | Rich graph ecosystem with separate traversal/path packages. Introduces a runtime dependency (`events`), uses mutable graph objects, and still requires custom domain logic for scoped snapshots, unknown coverage (`complete: false`), versioned edges, LFP grounding, and exact truncation accounting. |
| `ngraph.graph` | `20.1.2` | `2026-02-14` | BSD-3-Clause | https://github.com/anvaka/ngraph.graph#readme | `ngraph.events` (`^1.4.0`) | Minimal evented graph container aimed at force-directed visualization. No traversal algorithms, no revision/version checks, no grounding or bounded witness enumeration, and introduces a runtime dependency plus BSD-3-Clause notice overhead. |

### Domain-specific rebuild / impact tools

| Tool | License | Repository | Fit vs. synthetic acceptance case |
| --- | --- | --- | --- |
| `dbt` (`state:modified+`) | Apache-2.0 | https://github.com/dbt-labs/dbt-core | Selects modified SQL models and downstream dependents by comparing dbt manifests. Coupled to dbt projects and manifest schemas; not a pure zero-dependency JS library and does not model `any-of` LFP grounding or bounded simple-path witnesses. |
| `Nx` (`nx affected`) | MIT | https://github.com/nrwl/nx | Computes affected monorepo projects/tasks from git diffs and workspace graphs. Coupled to git/filesystem workspaces rather than pure in-memory JSON snapshots with explicit `complete: false` and `unknownVersion` semantics. |
| `Bazel` (`bazel query 'rdeps(...)'`) | Apache-2.0 | https://github.com/bazelbuild/bazel | High-scale reverse-dependency queries over build targets (`BUILD` files). Requires a Bazel workspace/daemon and models mandatory build inputs without `stale` vs. `unknownVersion` snapshot validation or `any-of` alternative preservation. |
| `DVC` (`dvc status` / `dvc repro`) | Apache-2.0 | https://github.com/iterative/dvc | Detects stale data/ML pipeline stages from on-disk hashes and `dvc.yaml`. Filesystem/git-coupled CLI tool rather than an embeddable, side-effect-free JSON library. |

**Decision:** Keep the `open-evidence-graph` core at zero runtime dependencies and pure immutable JSON-in/JSON-out ESM functions. General-purpose graph containers (`@dagrejs/graphlib`, `graphology`) solve mutable graph storage and layout well, while domain tools (`dbt`, `Nx`, `Bazel`, `DVC`) couple impact tracking to specific build or data runtimes. Over 90% of this package's value is its standalone domain semantics (strict scope/version boundary validation, explicit `complete: false` and `unknownVersion` propagation, LFP vs. GFP cycle grounding, and exact truncation reporting). Callers needing visualization or layout can convert `graph.nodes` into `@dagrejs/graphlib` or `graphology` at an optional adapter boundary without forcing runtime dependencies into the core.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text, option keys, and caller identifiers out of all `Error` messages. Fail the whole call on invalid input. Read caller properties once into normalized local structures, use prototype-safe `Map` and `Set` structures (never plain objects indexed by caller IDs), reject array-shaped records, and never mutate caller inputs. New adapters must live behind optional entry points and pass the core tests without their dependencies.

## Residual risks and known trade-offs

1. **Unexecuted Node 22 / 24 CI matrix:** All local verification runs used Node.js `v26.8.2` (`darwin` `arm64`). `.github/workflows/ci.yml` configures Node `22` and `24` (with tarball pack, isolated ESM smoke test, legacy 0.1.0 TS consumer check, `exactOptionalPropertyTypes` check, and non-tautological runtime-shape literal verification), but those CI jobs have not yet executed in GitHub Actions.
2. **Permanent review flags on ungrounded feedback loops (`evaluateAlternatives`):** Under the specified LFP grounding semantics, every `all-of` or `any-of` cycle with no external grounded escape is reported in `affected` (`unresolvedCycle`) even with zero changes and all locally fresh edges, whereas `validateSnapshot` reports the same edges clean. Callers with legitimate cyclic feedback loops must break or ground them explicitly.
3. **Proposed reversion (`A2 -> A1`) in `validateSnapshot`:** Reverting an input back to a version previously consumed by a downstream artifact still flags the snapshot edge as `stale` (Phase 1) and the downstream artifact as `possibleImpact` (Phase 2), because version strings do not guarantee idempotent content reversion.
4. **Scope of `explainImpact` exhaustiveness:** `truncated: false` guarantees exhaustiveness only over simple paths (no repeated vertices) within the supplied graph snapshot; non-simple walks are excluded by definition, and `complete: false` snapshots make no claim about unobserved nodes or edges.
5. **Caller-raised budgets in `explainImpact`:** Default limits (`DEFAULT_EXPLAIN_LIMITS`) are safe, and `maxDepth` early-pop removes hub out-degree amplification, but callers who explicitly raise `maxPaths`, `maxDepth`, and `maxSteps` to large values on deep chains or dense graphs can still materialize O(N²) total path elements or O(`maxSteps * min(V, maxDepth + 1)`) examined edges.
