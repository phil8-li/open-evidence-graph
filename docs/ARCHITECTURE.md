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
- **Incomplete coverage rule (`complete === false`):** Missing coverage must never count as a fresh alternative. When `complete === false` and no node carries evidence (EG-14), `F* = ∅`, so no untouched branch in an `any-of` group can preserve a disturbed node. Unrelated, undisturbed, structurally grounded nodes remain outside `affected`, while `complete: false` is preserved on the output (consistent with EG-04).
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

- Deletion change: `{ scope, id, kind: 'delete', from, tombstoneAt? }`. It has no `to`. `from` must equal the node's current version. `kind: 'update'` is an optional explicit spelling of the 0.1 change. EG-09 adds four more kinds. Any other `kind` is rejected.
- Tombstone node, valid in all three snapshot shapes: `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }`. It has no `version` and no dependencies (`inputs` and `groups` are absent or empty). `state: 'live'` is an optional explicit spelling of an ordinary node. Any other `state` is rejected.
- Snapshot opt-in `lifecycle: true`, and snapshot policy `danglingReferences: 'reject' | 'report'`. The default `'reject'` is the 0.1 contract: an edge to an undeclared node fails the call with `unresolved edge`. `'report'` records the edge instead.
- `tombstoneAt` is an opaque caller label. The library never reads a clock and never interprets it.

**Lifecycle-aware calls.** A call is lifecycle-aware when the snapshot holds a tombstone, sets `lifecycle: true` or `danglingReferences: 'report'`, uses a `generation` field (EG-09), `lineage: 'unresolved'` (EG-14b) or `evidence` (EG-14), or any change carries `kind`. `lifecycle: true` is the explicit opt-in for a snapshot that holds no tombstone yet. Only lifecycle-aware calls return the fields below. Every other call returns a result deep-equal to 0.1. This was checked differentially against the 0.1 source on 300,000 generated calls, including malformed inputs.

**Pre-delete semantics.** A proposed deletion is evaluated against the snapshot as it stands, before any edge is removed. With `data -> plot -> report`, deleting `data` reaches `plot` (`deletedInput`) and `report` (`deletedUpstream`). `applyDeletion` then replaces the node with a tombstone in place and keeps the consumers' declared edges, so evaluating the post-delete snapshot reaches the same consumers. The oracle suite asserts this pre/post equality on every generated deletion.

**Witnesses root at deleted nodes and follow causal edges only.** Traversal runs in phases, after `provenInvalidSet` and each affected node's `unsatisfiedGroups` are computed:

- In `evaluateAlternatives`, a tombstone is pulled into `affected`, a `via` edge `(u -> next)` is traversed, and an `origin` or edge `reason` is chosen **only** from causal inputs (non-satisfied inputs in an unsatisfied group of the node, or any non-satisfied input on an unobserved incomplete-manifest node whose groups are all locally satisfied). So a disturbed edge inside a satisfied `any-of` group never hijacks `via`, `origin`, or `deletedUpstream`.
- A non-`provenInvalid` node never claims a `provenInvalid` node, and on a complete manifest direct dangling-reference consumers claim remaining `provenInvalid` nodes before non-invalidating updates. So every `provenInvalid: true` entry has a `via` chain that stays inside `provenInvalid` nodes.
- Phase 1 starts from deleted nodes (proposed deletions in change order, then recorded tombstones in declaration order). Phase 2 starts from updates and snapshot seeds. Phase 3 finds source strongly connected components (iterative Kosaraju, O(V + E)) of any remaining affected nodes so true cycle members are seeded before downstream nodes.
- Following `via` always stays inside `affected` and terminates at `null`. A host that continues from a `via: null` root by following `origin.from` (for example on mutually stale cyclic nodes `a <-> b`) must track a `visited` set and stop when it sees a repeated node. In `explainImpact`, a node being deleted starts a path and never appears inside one.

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

**Incomplete manifests assert nothing by themselves.** With `complete: false`, and no evidence on single nodes ([EG-14](#evidence-about-single-nodes-eg-14)):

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

### Restoration and reappearance (EG-09)

A node that was deleted can come back. The risk is a false clearance: the consumer's edge still says `consumedVersion: '1'`, the node is back at version `'1'`, and a version comparison alone would call the edge fresh. But the approval was recorded against something that was then deleted. Nobody has checked the consumer against what came back.

**Incarnations.** Every node has a `generation`, a non-negative integer that defaults to 0. A tombstone keeps the generation of the incarnation that was deleted. A node that comes back gets that generation plus one and a `restoration` label (`'restore'` or `'reappear'`). Every edge may record the generation it was approved against in `consumedGeneration`, which also defaults to 0.

**Edge class.** An edge whose `consumedGeneration` differs from its input's current `generation` is a `restoredInput` edge. It is never fresh and never stale. It is reported in `restoredInputEdges` with `versionMatches` (the version strings may be identical) and `approvalInvalidated: true`. The consumer is affected with cause `restoredInput` and `approvalInvalidated: true`, as `possibleImpact`: the prerequisite exists again, so nothing is proven invalid, but nothing is approved either.

**Only re-verification reinstates an approval.** `reverifyInputs(graph, { id, inputs? })` sets the consumer's edges to the current version and generation of the named inputs. It refuses an input that is deleted, undeclared, or of unknown version: there is nothing to verify against.

**Three ways to come back, kept apart.**

| Change | Target | Generation | Approvals recorded earlier |
| --- | --- | --- | --- |
| `kind: 'restore'` | tombstone | +1, `restoration: 'restore'` | invalidated |
| `kind: 'reappear'` | tombstone | +1, `restoration: 'reappear'` | invalidated |
| `kind: 'regainVisibility'` | live node, version unknown | unchanged | kept if the version still matches, stale if it moved |

`restore` says the same thing was brought back (for example from a backup). `reappear` says something now exists under the id of a deleted node and claims no continuity. Both invalidate approvals; the label is carried so a reviewer can tell them apart. `regainVisibility` and `loseVisibility` only exist on an incomplete manifest, because only there can a version be unknown. Lost access was never a deletion, so getting it back is not a restoration.

**Proposed restorations.** A `restore` or `reappear` change is evaluated against the snapshot that still holds the tombstone. The tombstone stops being a deletion root and becomes a change root (`restoredNode`). Each consumer gets a projected `restoredInput` edge with `proposed: true`, so the call already reports which approvals the restoration will invalidate. Nothing is `provenInvalid` because of that node any more.

**The new generation is above every claim.** A node that comes back gets a generation above the tombstone's and above every `consumedGeneration` that any edge into it records. So no existing edge can match the new incarnation, whatever the tombstone or the edges said before. An independent review found the earlier rule (tombstone generation plus one) could be matched by an edge that already claimed a later generation; that case is pinned as a regression.

**Limits.**

- The generation is the proof. `applyChanges` and the history ledger maintain it. A caller who writes a live node by hand, with the generation of the deleted incarnation, has erased the evidence that a deletion happened; the library cannot detect that from one snapshot.
- The standard shape (`inputs: string[]`) records no approvals. A proposed restoration flags its consumers in that call; once applied, nothing in a standard snapshot can remember that they need re-verification, and `reverifyInputs` refuses the shape. The same is true of a version update. Use the versioned or alternatives shape when approvals must outlive the call.

### Dependencies of a node that comes back (EG-14b)

In 0.2 a tombstone had no dependencies, so `restore` brought a derived node back with `inputs: []`. That is how a source looks. A stale plot could be deleted, restored, and certified `fresh`, and an edit of its data no longer reached it.

**The tombstone remembers.** `applyDeletion`, `applyChanges` and ledger events write the node's dependencies on the tombstone as `formerInputs` (standard and versioned shapes) or `formerGroups` (alternatives), exactly as they were approved, with versions, generations and group modes. They are a record, not edges: no traversal, no evaluation and no witness follows them. An empty list says that the node was a source. No field says that nobody recorded it. The two are never confused, and neither is inferred from an id. A removal of a node whose version was not known (`from: null`) leaves no record: nobody saw what that version was built from, and an empty list would call it a source.

**The record has the shape of the snapshot.** A restoration turns it into live edges, so every function refuses a record in another shape with `invalid node`: `formerGroups` outside the alternatives shape, `formerInputs` in it, ids in a versioned snapshot, or edges in a standard one. An empty record under the wrong key is refused too. A tombstone without a record fits every shape. An adapter that converts a snapshot to another shape has to convert the record or drop it.

**What a return does.**

| Change | Record on the tombstone | Dependencies afterwards |
| --- | --- | --- |
| `restore` to exactly the deleted version | present | the recorded ones, unrefreshed |
| `restore` to another version | any | `lineage: 'unresolved'`: that version may have been built from something else |
| `restore`, deleted version unknown | any | `lineage: 'unresolved'` |
| `restore` | absent (0.2 snapshot, hand-written, migrated) | `lineage: 'unresolved'` |
| `reappear` | any | `lineage: 'unresolved'`: no continuity is claimed |

Because the edges come back unrefreshed, whatever happened to an input in the meantime shows on them: a changed input gives a stale edge, a deleted input a deleted-input edge, an input that was deleted and restored a restored-input edge. Nothing is approved again. Consumers of the returned node still need re-verification, as in EG-09.

**Unresolved lineage.** `lineage: 'unresolved'` on a live node means "what this node depends on is not known". The node declares no dependencies. It is always affected (`possibleImpact`, cause `unresolvedLineage`), it is listed in `unresolvedLineageNodes`, it is never fresh, and both fixed points refuse to ground anything on it. So an `all-of` consumer is not certified through it, even after that consumer is re-verified; an independent `any-of` alternative still preserves its consumer. `impact` and `explainImpact` start a witness at it, because any upstream change could reach it unseen. It can also be set by hand on any live node whose dependencies the host does not know.

**One way to resolve it.** `rewireInputs(graph, { id, inputs | groups })`, or a ledger `rewire` event, states the dependencies. An empty list states that the node is a source. Re-verification, an update, or a second deletion and restoration do not resolve it. Deleting an unresolved node leaves no record, because an empty one would call it a source.

**A reappeared node with no declared dependencies** is unresolved and not a source, even when the node deleted under that id was a source. `reappear` claims no continuity, so nothing known about the old node says anything about the new one, and calling it a source would be a guess that clears its consumers. The former dependencies stay on the tombstone, and in the ledger, for a reviewer to read before the change is applied. They are not copied to the new node.

**The new generation is above remembered claims too.** An approval on a tombstone can be reinstated later. So the generation of a returning node is also above every `consumedGeneration` that a tombstone remembers for it.

**A proposed restoration** still reports only the returning node and its consumers. Apply the change to see the state of its own dependencies.

**Rejected alternatives.**

- An opt-in flag. The old behaviour is a false clearance, so a caller who does not know about the flag would keep getting it.
- Keeping live edges on a tombstone. Every traversal would have to skip them, and a tombstone would become stale when its former input moves.
- Reinstating the edges for any `restore`. A restored version 2 was not necessarily built from what version 1 was built from.
- Refusing a restoration without a record. The node does exist again. Refusing to record that would push hosts back to editing snapshots by hand.

### Evidence about single nodes (EG-14)

`complete` speaks for the whole manifest. One partition that could not be read made it `false`, and then nothing else could be said: a removal that its owner had confirmed was `confirmed: false`, and an alternative that had been checked was not certified. In 0.3 a node can also speak for itself, and `complete` keeps its meaning.

**The field.** One optional field, `evidence`, with one value per situation:

| `evidence` | On | Says |
| --- | --- | --- |
| `'observed'` | a live node | its version **and its full dependency list** were seen |
| `'unobserved'` | a live node without a version, incomplete manifest | nothing about it was seen, not even whether it still exists |
| `'confirmedAbsent'` | a tombstone | the removal was confirmed independently of the manifest |
| absent | any node | no statement; only `complete` counts |

`'unobserved'` changes no result: a node without a version is already unknown. It lets a host say that the gap is known, and it can contradict.

**The rule on an incomplete manifest.** A conclusion holds only if everything it rests on was observed.

- *Certified.* A node is `fresh` when it is observed and has a grounded derivation in which every node is observed and every edge is approved. It is `preserved` when, besides that, another input was disturbed. For an `any-of` group one such alternative is enough, whatever happened to the unseen ones.
- *Proven invalid.* A tombstone with `'confirmedAbsent'` is `confirmed: true`, and so is a proposed deletion that carries the evidence. The proof passes from there only through observed nodes. A node that was not observed is possible impact even when it declares the deleted input, because its declared list may not be what it was built from. An undeclared reference is not seen, not missing.
- *Everything else* stays `possibleImpact` or `uncertified`, as before. What happened to one input of a certified node neither affects that node nor passes through it.

**Changes.** A `delete` on an incomplete manifest needs `evidence: 'confirmedAbsent'` on the change itself; otherwise the whole call fails with `unconfirmed deletion`. It is the only value and the only kind that accepts evidence. So a lost version, an unread partition, a possible move, or "unknown after" from a comparison of two partial bundles can never be written as a removal by accident. With the evidence, `from` may be an explicit `null` for a node whose version was not known when it was removed. Without that, a host that lost sight of a node and then learned of its removal would have to invent a version.

**A change to a node ends what was observed about it.** An update, a regained version, a restoration, a reappearance, and a rewiring all drop `'observed'`: a new version is known, but nobody said that its dependency list was seen. `loseVisibility` turns it into `'unobserved'`. `reverifyInputs` keeps it, because an approval changes no fact about the node. A snapshot states the new evidence as a field; a ledger states it with a `coverage` event, `{ type: 'coverage', complete, evidence: [{ id, evidence }] }`, where `null` withdraws a statement and any other key in an item is refused. `migrateToTombstoneSnapshot` with `unresolvedRestorations` also ends `'observed'` on the nodes it marks, because their dependency list is then not known.

**Contradictions are refused** with `invalid node`: `'observed'` without a version or with an unresolved lineage, `'confirmedAbsent'` on a live node, `'unobserved'` with a version or on a complete manifest, and either live value on a tombstone. While a manifest stays `complete: true`, `'observed'` and `'confirmedAbsent'` change no answer; however, if a long-lived ledger later loses access to an unrelated partition (`coverage` with `complete: false`), tombstones without `'confirmedAbsent'` drop to `confirmed: false` unless the host either sets `evidence: 'confirmedAbsent'` on every confirmed `delete` change or passes `preserveConfirmedAbsences: true` on the `coverage` event that transitions `complete` from `true` to `false`.

**Checked against every completion.** The test oracle builds every world that agrees with a small snapshot: each thing that was not seen may be gone, at another version, or built from something else. A certificate or a proof is given exactly when it holds in all of them. A library that refused to say anything would fail that test as well.

**Compared with partition coverage.** The other design put `coverage: [{ partition, complete }]` on the graph and a `partition` on every node.

| | Evidence per node | Coverage per partition |
| --- | --- | --- |
| A removal confirmed inside an unread partition | the tombstone says so | needs an exception to the partition's `complete: false` |
| A node seen inside an unread partition | the node says so | needs the same exception |
| Undeclared references | not seen, whatever the rest says | need a partition to be judged by, which they do not have |
| Size | one field per node that has something to say | a list, a field on every node, and rules for partitions without nodes and nodes without a partition |
| A fully read partition | each of its nodes is marked | one entry |

Partitions are how a host reads its sources. The library needs only what follows for each node, and a host that has partitions can mark the nodes of a fully read one in a loop. So the smaller shape was chosen. A comparison tool's `partitionIncomplete` maps to "no evidence" on the nodes of that partition.

**Rejected alternatives.** `complete: true` with exceptions would change what an existing field promises. A free-text or structured proof on the node would be stored but could not be checked; the host keeps the proof and states the conclusion. Accepting `'observed'` for the version alone would certify a node whose newest input nobody had listed.

### Complex alternatives and grounding (EG-10)

`evaluateAlternatives` already used least-fixed-point grounding (EG-06). EG-10 makes the result checkable on topologies where intuition fails: mixed `all-of` and `any-of` groups on one node, alternatives that share inputs, consumers that approved different versions of one input, missing and unknown inputs, diamonds, and cycles.

**Four disjoint classes.** In a lifecycle-aware call every declared node is in exactly one list:

| List | Meaning |
| --- | --- |
| `fresh` | grounded: a finite derivation from nodes with no dependencies, over approved edges |
| `possibleImpactNodes` | needs review; not proven invalid |
| `provenInvalidNodes` | every declared way of grounding it needs a confirmed absent node |
| `uncertifiedNodes` | live, not affected, not certified; only an incomplete manifest has any |

A version change, a stale edge, an unknown version, an unresolved cycle, or a restored input can only put a node in `possibleImpactNodes`. Only a tombstone, a proposed deletion, or a node missing from a complete manifest can put a node in `provenInvalidNodes`, and only when no alternative survives. On an incomplete manifest, `fresh` and `provenInvalidNodes` hold only what the evidence of single nodes supports (EG-14).

**A cycle cannot justify itself.** `grounding` holds one step `{ id, via, groupIndex, depth }` per fresh node. `via` is the input whose grounding completed the node, and it was grounded strictly earlier. So following `via` always descends and ends, after `depth` steps, at a node with no dependencies. A node on a cycle is fresh only when its chain leaves the cycle. Two nodes that only support each other have no chain, are not fresh, and are reported as `unresolvedCycle` with `possibleImpact`. The dual holds for invalidity: a cycle cannot prove itself invalid.

**A surviving independent path is surfaced.** `preserved` lists each fresh node that has a disturbed input, the group that still holds, and the fresh inputs that carry it. A restored or deleted alternative is never listed among `freshInputs`.

**Conflicting approvals.** Two consumers may have approved different versions of one input; each edge is judged on its own. Within one node the same input cannot be approved at two versions or two generations in different groups; that is rejected as `invalid group`, as in 0.1.

### History ledger (EG-13)

A snapshot says what is true now. A ledger says how it got there, and can answer for any earlier revision.

**Shape.** A ledger is plain, deeply frozen JSON: `{ format, checkpointInterval, shape, baseline, events }`. The baseline is revision 0. Event `n` produces revision `n`. Events are `change`, `reverify`, `declare`, `rewire`, `coverage`, and `correction`. `appendHistory` returns a new ledger; the old one is unchanged. A batch is all or nothing: an event that does not apply to the state before it throws and nothing is appended.

**Two time axes.** `reconstructAsOf(ledger, revision, { knownAt })` reads revision `revision` using the corrections recorded at or before `knownAt`.

- A correction is an appended event that names the revision it corrects and gives a replacement event, or `null` to void it. The corrected event is never edited or removed.
- `knownAt` defaults to the revision itself: "as recorded". That answer depends only on events up to that revision, so it can never change as the ledger grows.
- `knownAt: head` reads the same revision "as corrected today".

This is how corrections are replayed without rewriting history. `replayCorrections` appends corrections and reports, for each revision from the first corrected one, the as-recorded and as-corrected impact side by side.

**Corrections must leave a history that replays.** Each correction gets its own revision, so the timeline it produces must be valid on its own. Voiding a deletion while a later event restores that node is refused with `invalid correction`; correct the restoration first, then the deletion, in one call.

**Strict approvals (`strictApprovals: true`, 0.4).** By default, each edge stores only `consumedVersion` and `consumedGeneration`, so an applied reversion (`1 -> 2 -> 1`, or `1 -> 2 -> loseVisibility -> regainVisibility(1)`) clears a stale edge once the version label returns. Hosts that require an approval never to return without `reverifyInputs` or `rewireInputs` set `strictApprovals: true` on the snapshot or pass `createHistoryLedger(baseline, { strictApprovals: true })`. Under `strictApprovals`, any `update`, `loseVisibility` of a version that differs from `consumedVersion` (catching already-stale baselines, stale rewires, or corrected reverifies before the version is forgotten), or `regainVisibility` at a version differing from `consumedVersion` marks edges targeting the moved node (including `formerInputs`/`formerGroups` on tombstones) with `lapsed: true` via a lazy incoming-edge index (`O(in-degree)` per change). Evaluators classify a `lapsed: true` edge as `stale` with `lapsed: true` and set `approvalInvalidated: true` even when `consumedVersion === currentVersion`. Clean `loseVisibility -> regainVisibility` at an unchanged approved version never lapses the edge.

**Correction-safe `reverify` and `coverage` (0.4).** Stored `reverify` and `coverage` events stay compact (omitting `approved`/`observed` by default so repeated reverifies of a wide approval node stay O(1) in event size). When an earlier revision is later corrected, replay derives what each later `reverify` approved or what each later `coverage` (`observed`) saw from that event's own as-recorded timeline `(revision - 1, sourceKnownAt)`. Replay memoizes each derived value per `(revision, sourceKnownAt)` across the whole top-level operation — including nested replays, correction probes (carried into the returned ledger's cache on success), and one call-local scratch memo in `verifyHistoryLedger` (kept separate from `L.cache.derivedApprovals` so cached-vs-scratch verification stays independent) — while a lockstep tracker advances within each correction epoch. That keeps replay `O(E)` within one epoch and per correction append on a kept ledger, `O(E * (C + 1))` across `C` distinct correction epochs on a cold deserialized replay (worst-case `O(E^2)`, never exponential `O(2^C)`). For both 0.4 and legacy 0.3 ledgers, `verifyHistoryLedger` replays one pass plus the distances from corrections to their targets. Comparing the growing correction lists can also serialize O(C²) records for C corrections, even when each targets the preceding change. If derivation is not possible, `reverify` marks its targeted edges `lapsed: true` and `coverage` drops `'observed'`. Explicit caller-supplied `approved` or `observed` arrays remain supported and are compared with key-order-independent `canonicalJson`.

**Reconstruction and cache.** Events are replayed on a private working copy, in place, from the pinned head snapshot or the nearest LRU cached checkpoint. A checkpoint is taken every `checkpointInterval` revisions (skipping intermediate checkpoints that would be evicted before the same replay finishes). The snapshot cache is bounded to 1 pinned head snapshot plus at most 16 LRU historical checkpoints per ledger, is not part of the ledger JSON, and never changes a result. Once a ledger has a correction before an unrecorded `reverify` or `coverage` (`observed`) event, the cache also holds `derivedApprovals`, an unbounded memo of derived records per `(revision, sourceKnownAt)` that is carried into each appended ledger so subsequent reads and corrections stay fast. For an approval node covering many inputs, retained heap in `derivedApprovals` grows as `O(reverifies_after_correction * covered_inputs)` and does not grow with the number of corrections (measured on 2,000 nodes and 5,000 events with one correction of event 1 and a 1,999-input approval reverified every `P` events: `21 MB` at `P = 50`, `68 MB` at `P = 10`, `128 MB` at `P = 5`, and `307 MB` at `P = 2`, up from `7–8 MB` before the correction; see [benchmarks](BENCHMARKS.md)). A host that needs to release this retained memo after a heavy correction can round-trip the ledger through `JSON.parse(JSON.stringify(ledger))`. A ledger built by appending starts from a copy of its parent's checkpoints and derived memo; two ledgers appended from the same parent do not share later entries.

**Verification and browser-safe integrity (`computeLedgerDigest`, 0.4).** Without `ledger.integrity` or verification options, `verifyHistoryLedger(ledger)` checks schema (rejecting unknown top-level keys), stored event validity, and every revision against an independent replay (below); it cannot detect silent tampering that leaves a replayable ledger (such as modifying a version, dropping the tail, or swapping independent events and renumbering). Creating a ledger with `{ integrity: true }` embeds a pure-JS FIPS 180-4 SHA-256 chain (`src/digest.js`, zero `node:*` imports) that detects **accidental damage** (in-place edits to the baseline or events without updating the chain) only — it does not by itself detect a deliberate edit that pops the last event with its digest or removes the `integrity` block. To detect removed events or deliberate edits in browser or Node hosts, store `{ head: ledger.events.length, digest: computeLedgerDigest(ledger) }` apart from the ledger JSON and pass `{ expectedDigest, expectedHead }` to `verifyHistoryLedger(ledger, options)`. `computeLedgerDigest(ledger)` uses a cached `headDigest` only when this module computed the entire chain, and otherwise recomputes it over the actual baseline and events.

**Independent replay (EG-19).** `verifyHistoryLedger` reads every revision, as recorded and as corrected today, the way `reconstructAsOf` does, cached states included. It compares each snapshot with one from `src/verify-ledger.js`, a second implementation of the event rules that imports nothing from `history.js`, `lifecycle.js` or `validation.js`. A defect in the code that writes and reads ledgers then shows as a mismatch, unless both implementations have it. Keep it that way: do not share a rule between them, and change both when a rule changes.

- Replay takes one pass over events plus the distances back to correction targets. Verification also compares snapshots and the full list of applied corrections at each correction. Both replays continue from the revision before instead of starting at the baseline. The second one keeps immutable node records and an undo step per event, so a correction rewinds and replays from its target.
- A damaged cached state shows in exactly the views it would be served to.
- Equal snapshots have equal impact, because the evaluators are pure functions. So impact is not compared. Every node is evaluated when it changes, and the whole head once, to be sure that each state can be analysed.
- Up to 64 revisions, every view is also reconstructed without a cache, as in 0.4.
- A stored `approved` or `observed` list is taken as recorded. An altered one is found by a digest, not by replay.

**Impact as of a revision.** Each point carries one summary for any snapshot shape: `affected`, `possibleImpact`, `provenInvalid`, `fresh` (`null` for shapes that cannot certify freshness), `tombstones`, and `approvalInvalidated`. `compareHistoryPoints` diffs two points: nodes added, deleted, restored, changed in version or dependencies, and the impact that appeared, was resolved, or persisted. Node deltas describe nodes present at the destination. If voiding a `declare` leaves an id absent at the destination, the deltas omit it. If the id is declared again, the comparison uses its state at each point. For example, declaring A at version 1, voiding that declaration and declaring A at version 2 puts A in `versionChanged` when comparing revisions 1 and 3. `nodes.deleted` requires a live node at the start and a tombstone at the destination.

**Cleared approval flags.** For `approvalReverified`, every previously flagged input must still have a live, unlapsed edge matching its known version and generation, at least as recent as the flagged incarnation. Each needs a matching `reverify` that entered the destination view through a later revision or a newly visible correction. Separate checks can cover different inputs. A voided check, an input skipped because it was unavailable, or a check superseded by a rewire supplies no evidence. Compact events use the same as-recorded derivation as replay. The comparison reuses cached correction records and retains only the latest check per input for each consumer. Nested correction replay still uses the memo described above. All other cleared flags go in `approvalEvidenceRemoved`, including backward comparisons. For example, if B consumed A at version 0 while A was already at 1, voiding a strict update to 2 withdraws the lapse but leaves B stale.

**Stored ledgers.** A ledger survives `JSON.stringify` and `JSON.parse`. A deserialized ledger is not trusted, and neither is a frozen one that this module did not build. Each call copies it and checks every top-level key and every stored event by the rules of `appendHistory`: a known type, known keys, and an ordinary event inside a correction. No-op calls (`appendHistory(deserialized, [])`, `replayCorrections(deserialized, [])`, `migrateHistoryLedger(deserializedV2)`) return a frozen copy that shares no structure with the caller's object. Whether an event applies is checked when a view replays it. `verifyHistoryLedger` replays all of them.

**Ledgers recorded by 0.2 (EG-14b).** The format is now `open-evidence-graph/history@2`, because the same events replay differently: a deletion records dependencies and a restoration reinstates them. A `history@1` ledger is refused with `ledger needs migration` until `migrateHistoryLedger(ledger)` is called. The migration edits nothing. It appends one event, `{ type: 'migration', from: 'open-evidence-graph/history@1' }`, at the next revision, and the two time axes do the rest:

- A view with `knownAt` before the migration replays the old events by the 0.2 rule. It gives the same bytes that 0.2 gave, plus `recordedUnder: 'open-evidence-graph/history@1'`, so nobody reads it as an answer of the current rules.
- A view that knows about the migration replays the same events, but every node that came back without dependencies has `lineage: 'unresolved'`. This covers nodes in the old baseline that 0.2 had already restored. Versions, edges and generations are the same as in the old view; only the marks differ.

Before it returns, the migration replays every timeline that a view can read. That is one per correction, because an event that a later correction voided is still part of the earlier answers. It also refuses `lineage`, `formerInputs`, `formerGroups` and `evidence` in anything 0.2 recorded. 0.2 stored such keys in an event and ignored them, so reading them now would change an answer it gave.

The migrated view does not rebuild the lost dependencies from the older events, although for some nodes it could. A `reverify` event recorded after the restoration was given for a node that showed no inputs. Replaying it onto rebuilt edges would turn it into an approval that nobody gave.

### Append-only ledger file adapter (EG-15)

`open-evidence-graph/ledger-file` ([ledger-file.js](../ledger-file.js), [ledger-file.d.ts](../ledger-file.d.ts)) is an optional Node-only entry point. It alone imports `node:fs`, `node:crypto`, and `node:path`. The main entry ([index.js](../index.js)) and [src/](../src/) stay pure, synchronous, and browser-safe with zero `node:*` imports.

**On-disk frame layout (`open-evidence-graph/ledger-file@1`).** Each record on disk is a self-delimiting binary frame:

| Offset | Size | Field |
| --- | --- | --- |
| `0..3` | 4 bytes | ASCII magic `"EGLF"` |
| `4..7` | 4 bytes | Frame format version (`uint32be`, currently `1`) |
| `8..15` | 8 bytes | Monotonic `sequence` (`uint64be`: `0` for baseline, `1..N` for commits) |
| `16..19` | 4 bytes | UTF-8 JSON payload byte length `L` (`uint32be`, `1..64 MiB`) |
| `20..23` | 4 bytes | Header checksum: first 4 bytes of `SHA-256(bytes 0..19)` |
| `24..24+L-1` | `L` bytes | UTF-8 JSON body (`format`, `kind`, `sequence`, `previousHash`, payload) |
| `24+L..24+L+31` | 32 bytes | Record checksum and hash: `SHA-256(bytes 0..24+L-1)` |

Record `0` (`kind: 'baseline'`) stores `previousHash` as 64 zeroes and holds the validated `history@2` baseline snapshot, `shape`, and `checkpointInterval`. Each commit record (`kind: 'commit'`, `sequence >= 1`) chains `previousHash` to the previous record's 32-byte SHA-256 hash, stores `commitId` (or `null`), `contentHash` (`SHA-256` of canonicalized JSON over the normalized event inputs), `fromRevision`, `toRevision`, and `events`.

**Write order, path identity, and permissions.** Every entry point resolves symlinks with `fs.realpathSync` before deriving lock file names, so two processes reaching one ledger through different symlink aliases serialize on the same lock. Hard-linked ledger files (`nlink > 1`) are refused with `invalid path` because hard links can live in different directories and cannot share a sibling lock file, with one narrow exception: if `createLedgerFile` is killed between `linkSync` and `unlinkSync` of its sibling temp file (`<realPath>.init.<24-hex>`), leaving `nlink === 2` where the sole other link is that sibling temp file with the exact same `(dev, ino)`, read entry points and `clearStaleLedgerLock` accept the ledger path (while continuing to refuse opening the `.init.<hex>` temp path itself or any other hard link), and `recoverLedgerFile` (`mode: 'truncate'`) or the next `append` finishes unlinking `<realPath>.init.<24-hex>` under the writer lock and enforces `nlink === 1` before mutating the file. Creation cleans up any stale single-link `<realPath>.init.<24-hex>` orphans under the lock, writes record `0` to a sibling temp file with owner-only mode `0o600`, calls `fchmod` + `fsync`, verifies lock ownership, links it atomically into place (failing with `ledger file exists` if the target or a symlink already exists), immediately unlinks the temp link, and best-effort `fsync`s the parent directory. Every `append` validates inputs, resolves the canonical path, acquires the exclusive local lock file (`<realPath>.lock`, created with `O_CREAT | O_EXCL` and mode `0o600`, carrying `{ format, pid, token, createdAt }` and `fsync`ed), re-reads and verifies the ledger file from the open descriptor, validates `commitId` idempotency (calling `fsync` before acknowledging a duplicate so retries after a crash or failed `fsync` never acknowledge unsynced bytes) and `expectedSequence`, validates events with `appendHistory`, re-checks its own lock `(dev, ino, token)`, finishes any unfinished-create `.init.<hex>` unlink, enforces `nlink === 1` immediately before writing, writes the full frame at `validBytes`, calls `fsync`, unlocks (verifying its own `(dev, ino, token)`), and then acknowledges.

**Handle-local verified prefix cache (0.4).** Each `LedgerFileHandle` caches its last verified `(dev, ino, validBytes, prefixSha256, ledger, records, commitIndex)`. On `load()` and `append()` (under the writer lock), the handle reads the file descriptor and checks `sha256(buf[0..validBytes]) === prefixSha256`. When unchanged, it reuses the verified state directly (0 events replayed); when another process appended new commits, it scans and replays only the newly appended bytes; if any single byte in the prefix changed or shrank, it falls back to a full scan from byte 0. Explicit `verify()` always performs a full cold scan from byte 0.

**Recovery rules.**

- **Torn final commit record.** If the final commit record (`sequence >= 1`) was cut short at any byte offset `1 .. frameLength - 1` (while matching the expected header prefix, header checksum where present, canonical JSON commit prefix, valid UTF-8 without raw control bytes, valid partial trailer prefix where present, and with no later complete checksum-valid frame anywhere in the leftover bytes), `openLedgerFile` and all handle methods refuse with `torn ledger tail` and never silently drop or append over it. `inspectLedgerFile` reports `status: 'tornTail'` with `validBytes`, `droppedBytes`, and `droppedOffset`. Only an explicit `recoverLedgerFile(filePath, { mode: 'truncate' | 'ignore' })` call drops or ignores it and reports what was dropped (`'truncate'` re-checks lock ownership, finishes any unfinished-create `.init.<hex>` unlink, truncates to `validBytes`, and `fsync`s under the writer lock; `'ignore'` is read-only and leaves disk untouched).
- **Corruption anywhere else.** Empty files, a torn or corrupt baseline record `0`, damage or missing bytes inside an earlier record `N-1` (even when its declared length reaches past EOF while a later intact frame follows), any bit flip in an intact record (including the final record, caught by the 4-byte header checksum or 32-byte frame SHA-256), any broken `previousHash` chain, any sequence mismatch or gap, invalid UTF-8/JSON/schema, duplicate `commitId` on disk, invalid event replay, or trailing non-frame garbage all refuse both `openLedgerFile` and `recoverLedgerFile` with `corrupt ledger file`. Recovery never modifies a corrupt file and never repairs by guessing.

**Concurrency and stale locks.** Optimistic concurrency (`expectedSequence`) pairs with the exclusive local lock file derived from the canonical real path. When two processes append concurrently at the same `expectedSequence` (including through symlink aliases), the lock serializes them: one commits at `expectedSequence + 1` and the other reloads and sees `sequence conflict`, after which it can reload via `load()` and retry. If a writer is killed (`SIGKILL`) while holding `<realPath>.lock`, later writers time out with `ledger locked` rather than stealing the lock silently. `clearStaleLedgerLock` (and `recoverLedgerFile(..., { breakStaleLock: true })`) serializes concurrent cleaners by acquiring `<realPath>.lock.recover` with `O_CREAT | O_EXCL` and **never** reclaims `<realPath>.lock.recover` automatically; keeping cleaners strictly mutually exclusive ensures that an inspected stale writer lock cannot be replaced by a live writer under a concurrent cleaner. While holding `<realPath>.lock.recover`, the cleaner atomically renames the inspected `<realPath>.lock` to a unique temporary claim path, re-verifies that the moved file still has the exact inspected `(dev, ino, token)` and stale state, unlinks the claim path only when it matches, and restores the lock via `linkSync` if it changed. An active lock refuses with `lock active`, and writers re-verify their own lock `(dev, ino, token)` before writing, truncating, or releasing. If a cleaner itself is killed leaving `<realPath>.lock.recover` behind, default `clearStaleLedgerLock` and `recoverLedgerFile(..., { breakStaleLock: true })` fail with `ledger locked`; explicit operator recovery is either:
- `clearStaleLedgerLock(path, { clearRecoveryLock: true })` once no cleaner is running (reclaims a dead or expired `<realPath>.lock.recover`, refuses with `lock active` if either lock's PID appears alive, and then clears a stale `<realPath>.lock`). Two processes that use this option at the same time can lose an acknowledged commit, so a person runs it, never automatic start-up code. Or
- `clearStaleLedgerLock(path, { force: true })` (or manual deletion of `<realPath>.lock` and `<realPath>.lock.recover`) **only after all writers and cleaners have stopped** (removes both locks unconditionally, including after OS PID recycling).

**Idempotency.** Re-sending the same `commitId` with canonically identical events `fsync`s the open ledger descriptor and returns `{ committed: false, duplicate: true }` with the original commit metadata without appending a second record, even after a timeout, failed `fsync`, crash between write and `fsync`, or later commits moving the head. If `fsync` fails on the duplicate retry, `append` throws `ledger io error` and does not acknowledge. Re-using a `commitId` with different events always fails with `commit conflict`.

**Deterministic prefix replay.** `replayPrefix(maxSequence)` replays records `0..maxSequence` from disk and returns the exact state and `HistoryLedger` for that prefix. `verify()` validates every record's frame headers, checksums, `previousHash` chain, sequences, and schemas on disk during scanning, then runs an internal self-consistency check of the in-memory history engine (comparing incremental per-commit replay, batch prefix replay, and full-ledger as-recorded reconstruction at every prefix `0..headSequence`, since commit records store events rather than cached snapshots) and calls `verifyHistoryLedger`.

**What is not covered.**

- Network file systems (NFS, SMB, FUSE) where `O_CREAT | O_EXCL` atomicity, atomic `rename`, or `fsync` durability may not hold across hosts.
- Disks, controllers, virtualization layers, or OS write caches that report `fsync` complete before bytes reach non-volatile media.
- Multi-host concurrency: lock ownership and PID liveness checks (`kill(pid, 0)`) are local to one host.
- Hard-linked ledger files (`nlink > 1`): refused with `invalid path` because hard links can live in different directories and cannot share a sibling lock file (only an unfinished `createLedgerFile` sibling `<realPath>.init.<24-hex>` with the same `(dev, ino)` is accepted and unlinked under the writer lock).
- Whole-record truncation at an exact record boundary: because each frame is self-delimiting with no external footer, a file truncated cleanly at a record boundary opens as `status: 'ok'` at the earlier sequence with no error signal. Hosts that must detect whole-record rollback or truncation should record the latest acknowledged `(sequence, headHash)` in a separate store and compare it against `load()` or `inspectLedgerFile()` on open.
- Reserved names: `createLedgerFile` deletes unfinished siblings named `<file name>.init.<24 lowercase hex digits>` without reading them. Do not give a ledger such a name; creating a ledger with the shorter name would delete it.
- Zero-filled tails after power loss: some file systems allocate blocks and zero-fill an incomplete write after power loss instead of shortening the file. Trailing `0x00` bytes do not match `"EGLF"`, so `inspectLedgerFile` reports `status: 'corrupt'` (`invalidHeader`) and both `openLedgerFile` and `recoverLedgerFile` refuse the file rather than guessing. Manual operator recovery: confirm with `inspectLedgerFile` that `validBytes > 0` and `corruptOffset === validBytes`, verify that every byte from `validBytes` to `totalBytes` is `0x00` (from an unacknowledged write), back up the file, truncate the working copy to `validBytes`, and run `openLedgerFile` + `verify()`.
- OS PID recycling after a crash if an unrelated live process reuses the dead writer's PID in `<realPath>.lock` or a dead cleaner's PID in `<realPath>.lock.recover`: operator recovery uses `clearStaleLedgerLock(path, { force: true })` (or manual deletion of both lock files), which is safe **only when no writer or cleaner is running**.
- POSIX permission enforcement on Windows (where mode `0o600` does not set NTFS ACLs; the host must configure directory ACLs).
- An adversary with owner-level write access who rewrites the entire file and recomputes every SHA-256 checksum and hash link.

### Explorer demo and scale bounds (EG-11, EG-12)

`demo/` is a standalone local-first explorer: one HTML page, browser ESM that imports this package directly, and a static server bound to `127.0.0.1`. It has no build step and no network access. It shows a graph and a synchronized, keyboard-accessible list; a "Why affected?" panel with shortest witnesses, surviving grounded alternatives, tombstones and restoration history; and an as-of revision scrubber over a ledger. See [`demo/README.md`](../demo/README.md).

The library never recurses and never enumerates without a budget. The explorer never draws or lists without one either, and shows a banner whenever it cut something.

### Editable preview (EG-16)

`demo/preview.js` holds the preview and has no DOM. `demo/edit-panel.js` draws its fields.

- **A copy, not a branch of the history.** The preview clones the snapshot that a view shows, in the alternatives shape, and builds a session of its own. The recorded session is only read. A test compares it, as JSON, before and after.
- **The library makes every edit.** A version edit is `applyChanges`, a dependency edit is `rewireInputs`, "Approve current" is `reverifyInputs`, and evidence, completeness and new nodes are ledger events on a throwaway ledger. So an edited `observed` node stops being observed, a returned node has the lineage that EG-14b gives it, and typing an approved version never approves a new incarnation. The page adds only words: `problemOf` explains why an edit cannot apply, and a test over random edits checks that it refuses exactly what the library refuses.
- **Drafts.** An invalid value of a field is kept beside the last valid copy. When another edit makes it valid, it applies, because the field already shows it.
- **Undo** keeps up to 100 states. States share every node that did not change. Keystrokes in one field are one step. Reset is a step too.
- **No silent output.** Nothing is stored, the link in the address bar stays the link of the recorded view, and `exportCopy` returns text that only the Export button turns into a file. The file carries a note, and the explorer shows it as an edited copy when it is pasted again.

Considered and not done: recording edits as real ledger events (a guess would look like a record), editing raw JSON in the page (a mistake cannot be shown at its field), and changing an id (an id is an identity; add a node instead).

### Bounds

| Operation | Bound |
| --- | --- |
| `impact`, `validateSnapshot`, `evaluateAlternatives` | O(V + E + C) time and space, iterative |
| `explainImpact`, `iterateCausalPaths` | at most `maxSteps` visits, `maxPaths` witnesses, `maxDepth` depth, `maxRoots` roots; O(V + E) pruning when `targets` is given |
| `reconstructAsOf` | O(V + E) plus at most `checkpointInterval` events replayed; at most 16 cached checkpoints |

Two designs were prototyped for explanation and history before choosing. The rejected one, unpruned breadth-first path enumeration with one full snapshot copy per revision, is kept in `prototypes/prototype-b.mjs` so the comparison can be re-run. Measurements and the decision are in [docs/BENCHMARKS.md](BENCHMARKS.md).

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

**Re-evaluation for EG-08..EG-13 (registry queried 2026-12-23).** `@dagrejs/graphlib@4.1.0` is still the closest general library: MIT, no runtime dependencies, published 2026-12-10, 496,465 bytes unpacked in 59 files. This package's `src/` is about 127 kB in 7 files. Graphlib offers a mutable `Graph` container and classic algorithms (`topsort`, `tarjan`, `findCycles`, `dijkstra`, `preorder`). For the new tickets:

| Need | Graphlib | Outcome |
| --- | --- | --- |
| Tombstones, deletion and restoration changes, generations | none; nodes are opaque labels | written here |
| `all-of` / `any-of` grounding, proven-invalid fixed point | none | written here |
| Bounded simple-path witnesses with explicit truncation | none; `alg` functions are unbounded | written here |
| Append-only ledger, as-of views, corrections | none | written here |
| Cycle detection for diagnostics | `alg.findCycles`, `alg.tarjan` | not needed: unresolved cycles fall out of the two fixed points in O(V + E) |
| Layered layout for the explorer | not in graphlib (that is `@dagrejs/dagre`) | the demo uses a small longest-path layering, bounded to the nodes it draws |

Adopting it would add a dependency four times the size of the code it would serve, replace `Map`-based adjacency with a mutable container that the immutability guarantees would have to wrap, and remove none of the domain logic. The decision is unchanged: not adopted in the core, and not needed by the demo. A caller who wants graphlib algorithms can load `graph.nodes` into a `Graph` in a few lines.

**Decision:** Keep the `open-evidence-graph` core at zero runtime dependencies and pure immutable JSON-in/JSON-out ESM functions. General-purpose graph containers (`@dagrejs/graphlib`, `graphology`) solve mutable graph storage and layout well, while domain tools (`dbt`, `Nx`, `Bazel`, `DVC`) couple impact tracking to specific build or data runtimes. Over 90% of this package's value is its standalone domain semantics (strict scope/version boundary validation, explicit `complete: false` and `unknownVersion` propagation, LFP vs. GFP cycle grounding, and exact truncation reporting). Callers needing visualization or layout can convert `graph.nodes` into `@dagrejs/graphlib` or `graphology` at an optional adapter boundary without forcing runtime dependencies into the core.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text, option keys, and caller identifiers out of all `Error` messages. Fail the whole call on invalid input. Read caller properties once into normalized local structures (a test counts the reads of every property in every function), use prototype-safe `Map` and `Set` structures (never plain objects indexed by caller IDs), reject array-shaped records, and never mutate caller inputs. New adapters must live behind optional entry points and pass the core tests without their dependencies.

## Residual risks and known trade-offs

1. **CI covers one operating system:** The push workflow passed on `ubuntu-latest` with Node `22.12.0`, `22` and `24` at `3ec04fd` on 2026-12-23. It passed again for EG-14b and EG-14 at `5f0d468` on the same day. It does not run on macOS or Windows. Later commits have only the local runs listed in [testing](TESTING.md#what-was-run) until they are pushed.
2. **Permanent review flags on ungrounded feedback loops (`evaluateAlternatives`):** Under the specified LFP grounding semantics, every `all-of` or `any-of` cycle with no external grounded escape is reported in `affected` (`unresolvedCycle`) even with zero changes and all locally fresh edges, whereas `validateSnapshot` reports the same edges clean. Callers with legitimate cyclic feedback loops must break or ground them explicitly.
3. **Proposed reversion (`A2 -> A1`) in `validateSnapshot`:** Reverting an input back to a version previously consumed by a downstream artifact still flags the snapshot edge as `stale` (Phase 1) and the downstream artifact as `possibleImpact` (Phase 2), because version strings do not guarantee idempotent content reversion.
4. **Scope of `explainImpact` exhaustiveness:** `truncated: false` guarantees exhaustiveness only over simple paths (no repeated vertices) within the supplied graph snapshot; non-simple walks are excluded by definition, and `complete: false` snapshots make no claim about unobserved nodes or edges.
5. **Caller-raised budgets in `explainImpact`:** Default limits (`DEFAULT_EXPLAIN_LIMITS`) are safe, and `maxDepth` early-pop removes hub out-degree amplification, but callers who explicitly raise `maxPaths`, `maxDepth`, and `maxSteps` to large values on deep chains or dense graphs can still materialize O(N²) total path elements or O(`maxSteps * min(V, maxDepth + 1)`) examined edges.
