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
*(Status: implemented; verified locally on Node v26.8.2; Node 22/24 CI matrix configured, not yet executed)*

Add a separate snapshot validator for consumed input versions. Explain stale edges before propagating proposed changes.

Acceptance test — A report built against input A1 when the snapshot already contains A2 must be flagged even without a change list. Distinguish stale from unknown version.

### EG-06 | Independent alternatives
*(Status: implemented; verified locally on Node v26.8.2; Node 22/24 CI matrix configured, not yet executed)*

Specify all-of and any-of edge groups in a new API. Define behavior of unresolved cycles before implementing.

Acceptance test — A second fresh alternative may preserve a derived item. Missing coverage must not count as a fresh alternative. Compare small acyclic graphs with a brute-force oracle.

### EG-07 | Bounded explanations
*(Status: implemented; verified locally on Node v26.8.2; Node 22/24 CI matrix configured, not yet executed)*

Offer an optional causal path iterator with root, depth and output budgets.

Acceptance test — A diamond yields two distinct witnesses when requested. Stop deterministically on cycles and expose truncation explicitly. Never silently report a partial list as exhaustive.

### EG-08 | Deletion is a first-class change
*(Status: implemented; verified locally on Node v22.23.2 and v24.23.0)*

Express removal of a node as a typed change and a typed snapshot state. Never use a fake version. Keep every existing `{ scope, id, from, to }` call unchanged.

Acceptance tests —

- With `data -> plot -> report`, a confirmed deletion of `data` exposes both `plot` and `report`, each with an explicit deletion cause and a witness rooted at `data`. Impact is computed against the pre-delete snapshot.
- A tombstone is never listed as fresh. Edges into it are reported apart from stale and unknown-version edges.
- A surviving independent `any-of` alternative preserves its consumer. Deleting a prerequisite shared by every alternative affects every dependent.
- An incomplete manifest, or a node whose version is unknown, never asserts a confirmed deletion and never certifies a clean graph.
- A deletion with a `to`, an empty `from`, or an unknown `kind` is rejected.
- A pre-tombstone snapshot (omitted node or sentinel version) migrates without guessing.
- Compare every case with an independent brute-force oracle on seeded random small graphs.

## Requirement-to-test matrix

All 36 tests live in [`index.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/index.test.js) in the source repository (not packed in the consumer tarball):

| ID | Status | Verification tests (`index.test.js`, 36 tests total) |
| --- | --- | --- |
| EG-01 | verified locally (Node v26.8.2) | `EG-01: reject stale, dangling, cross-scope and repeated changes`; `Trust boundary: error messages never leak caller IDs, scopes, or versions`; `Regression trust boundary: accessor-property inputs are read once and cannot smuggle duplicates`; `Regression trust boundary: non-array changes error messages and array-shaped record rejection` |
| EG-02 | verified locally (Node v26.8.2) | `EG-02: diamond records one shortest witness; unrelated node untouched`; `EG-02: multiple roots retain null witnesses` |
| EG-03 | verified locally (Node v26.8.2) | `EG-03: cycles terminate`; `EG-03: long chain is iterative (20,000 nodes)` |
| EG-04 | verified locally (Node v26.8.2) | `EG-04: unknown coverage survives no-op`; `EG-04: frozen inputs are never mutated and prototype-key IDs are safe` |
| EG-05 | verified locally (Node v26.8.2); CI Node 22/24 configured, not yet executed | `EG-05 acceptance: report built against A1 when snapshot has A2 is stale with empty change list`; `EG-05: explains stale edges before proposed changes and propagates downstream transitively`; `EG-05: distinguishes stale from unknownVersion across all missing-version reasons`; `EG-05: rejects invalid boundaries including missing version on complete:true and change on unknown version`; `EG-05: 20,000-node versioned chain is iterative without recursion`; `EG-05 oracle: matches independent reachability oracle on 60 random versioned graphs`; `Prototype-key node IDs and frozen inputs work across EG-05, EG-06, and EG-07`; `Regression EG-05: via chains terminate at null within affected for mutually stale, self-stale, and cyclic snapshots` |
| EG-06 | verified locally (Node v26.8.2); CI Node 22/24 configured, not yet executed | `EG-06 acceptance: fresh alternative in any-of preserves derived item when coverage is complete`; `EG-06 acceptance: missing coverage (complete:false or unknown input version) MUST NOT count as fresh alternative`; `EG-06: unresolved cycles cannot self-justify freshness; grounded escapes resolve cycles`; `EG-06: rejects invalid groups (empty inputs, duplicates, conflicting versions, bad mode)`; `EG-06: 20,000-node alternatives chain is iterative without recursion`; `EG-06 oracle: matches independent brute-force recursive oracle on 100 small acyclic graphs`; `EG-06 oracle: matches independent finite derivation-tree proof-search oracle on 80 cyclic graphs`; `Regression EG-06: via chains terminate at null within affected for pure cycles, self-loops, and random cyclic graphs` |
| EG-07 | verified locally (Node v26.8.2); CI Node 22/24 configured, not yet executed | `EG-07 acceptance: diamond yields two distinct simple causal witnesses when requested`; `EG-07 acceptance: stops deterministically on cycles (simple paths only) without false truncation`; `EG-07 acceptance: exposes truncation explicitly for every budget and never falsely truncates exact fit`; `EG-07: handles 20,000-node chain iteratively without stack overflow`; `EG-07: rejects invalid options eagerly`; `EG-07 oracle: matches independent recursive simple-path enumerator on 60 random cyclic graphs`; `Zero-budget boundaries and no-op changes behave deterministically in EG-07`; `Regression EG-07: maxDepth pops after first witness so examinedEdges stays bounded regardless of hub out-degree`; `Regression EG-07: targets prune dead branches so exact fit does not falsely report maxDepth`; `Regression EG-07: iterator return()/throw() before first next() and truncated while !done` |

EG-08 tests live in [`test/eg-08-deletion.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-08-deletion.test.js) (24 tests) and [`test/eg-08-oracle.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-08-oracle.test.js) (4 oracle sweeps, 1,200 graphs). `index.test.js` is unchanged.

| ID | Status | Verification tests |
| --- | --- | --- |
| EG-08 | verified locally (Node v22.23.2, v24.23.0) | `EG-08 Gate 1.1` to `Gate 1.4` (the four failures reproduced on 0.1); `EG-08 acceptance: data -> plot -> report; deleting data exposes both downstream witnesses with a deletion cause`; `EG-08 acceptance: validateSnapshot evaluates a proposed deletion against the pre-delete snapshot`; `EG-08 acceptance: a surviving any-of alternative preserves its consumer; a deleted shared prerequisite affects every dependent`; `EG-08: validateSnapshot reports deleted, dangling, stale and unknown edges in disjoint lists`; `EG-08: provenInvalid needs a confirmed absent prerequisite on every alternative`; `EG-08: a tombstone on an incomplete manifest is reported unconfirmed and never proves anything`; `EG-08 migration: a pre-tombstone snapshot upgrades without guessing`; `EG-08 compatibility: 0.1-shaped calls return exactly the 0.1 result keys`; `EG-08 oracle: ...` (four sweeps) |

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes. *(Migration notes are in [README.md](../README.md).)*
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims. *(Published in [docs/TESTING.md](TESTING.md) via `bench.mjs`.)*
