# Incremental evaluation

`createIncrementalGraph(graph, options?)` wraps a snapshot in a mutable, private handle for repeated speculative evaluations and committed lifecycle edits without scanning unaffected parts of large graphs.

```js
import { createIncrementalGraph } from 'open-evidence-graph'

const handle = createIncrementalGraph(snapshot, { shape: 'alternatives' })
const preview = handle.evaluate([{ scope: 'weather', id: 'station', from: '1', to: '2' }])
handle.applyChanges([{ scope: 'weather', id: 'station', from: '1', to: '2' }])
handle.reverifyInputs({ id: 'model' })
```

## Contract

- **Exact parity:** After any sequence of `applyChanges`, `reverifyInputs`, and `rewireInputs`, `handle.evaluate(changes)` matches `impact`, `validateSnapshot`, or `evaluateAlternatives` on the equivalent snapshot produced by the public functions — deep-equal, with identical key order, 0.1 compatibility, and identical fixed error strings.
- **Atomic commits and speculative reads:** Every operation validates its inputs completely before mutating state. A thrown error leaves the handle unchanged. `evaluate(changes)` rolls back speculative updates before returning.
- **No aliasing:** Caller objects are read once and never mutated. Mutating a returned result or `snapshot()` cannot corrupt the handle. In lifecycle-aware alternatives mode, `grounding` elements are shared frozen records inside a fresh array to avoid per-call 100,000-object allocations.
- **Edgeless rewires:** A successful rewire can change the shape. The handle reports the new shape and uses its full evaluator. The factory retains the initial TypeScript return type, so versioned callers can read `evaluate().staleEdges` directly. After a shape change the optional `rewiredShape` reports the current evaluator and is undefined when the original shape is active. For code that switches shapes, pass the handle to a function accepting `IncrementalGraph` and narrow by its current `shape` before reading evaluator-specific fields. Full evaluations count the committed edges, including retained former dependencies.
- **Budgeted fallback:** Each evaluation tracks `{ mode, visitedNodes, visitedEdges }` in `handle.stats()`. When the affected region exceeds the visit budget, the handle falls back to the full evaluator and reports `mode: 'full'`.

## Algorithm notes

- **Standard and versioned:** Maintains sparse indices of standing bad edges, tombstones, dangling references, and unresolved lineage so traversals start only from active roots and proposed changes. Versioned snapshots cache pre-change `snapshotImpact` across speculative evaluations until the next commit.
- **Alternatives (cycles and `any-of`):**
  - **LFP grounding (DRed):** Uses the exact closed-form BFS discovery order `(depth, pos(via), declarationIndex)`. Over-deletes along support edges (all `all-of` inputs plus the chosen `any-of` winner), then re-derives using a min-heap ordered by `pos`. On commits, improved `any-of` inputs trigger targeted over-deletion of affected consumers whose old and new positions lie strictly later in `pos`.
  - **GFP and `unresolvedCycleNodes`:** Speculative evaluations propagate removals by alive counts; commits run removals followed by a local candidate closure over non-members and pruning to compute the exact new GFP.
  - **Incomplete manifests (`complete: false`):** Maintains a second LFP instance over `observed` nodes so `demonstrablyFresh`, `grounding`, `provenInvalidNodes`, and `incompleteCoverage` match `evaluateAlternatives` identically.
  - **Witnesses and `preserved`:** Recomputes witness BFS, Kosaraju source-SCC cycle seeding, and `preserved` strictly over the affected/candidate subsets in declaration order.
