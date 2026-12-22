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

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes. *(Migration notes are in [README.md](../README.md).)*
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims. *(Published in [docs/TESTING.md](TESTING.md) via `bench.mjs`.)*
