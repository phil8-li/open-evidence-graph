# Review checklist

`planReview(graph, changes = [], options = {})` projects the changes on a private snapshot. It lists every **live** item still affected on that snapshot, not the input that changed unless it too needs review. It never persists an approval or decides whether a human check succeeded. See the [example](../example.mjs).

```sh
open-evidence-graph checklist snapshot.json --changed edition
open-evidence-graph checklist snapshot.json --changes changes.json --json
```

The first file contains the graph. `--changed` can be repeated; each proposes a different version label. Use a JSON array of actual change records with `--changes` for exact versions, deletions or restorations. Invalid input exits with status 2.

## Reading the plan

- **mustCheck**: local failures (including missing inputs and unresolved lineage), plus alternative inputs worth rechecking when their other paths are blocked. Follow `action`: for example, replace a missing prerequisite or rewire unresolved lineage rather than approving it. This is an ordered recommendation, not a minimum set.
- **afterUpstream**: if **every** first check succeeds with no output version change, default `reverifyInputs` on those consumers would remove the recorded impact. `clearance: 'certified'` requires `fresh` for alternatives or no impact on a versioned graph with complete coverage or an entirely observed upstream closure. Certified items have `action: 'none'`, even if another alternative was deleted. String inputs do not record approvals; their initial version matches are assumed for ordering only. A result marked `uncertified` is **not certified**. In particular, absence from the impact set on a partial manifest is insufficient.
- **blocked**: even those approvals would not remove the issue. A cycle without a grounded alternative cannot certify itself.

`remainingIfChangedCount` is an upper bound on remaining items **from this list** outside the first checks. An unchanged alternative can reduce the number to zero. New impact can fall outside this bound, so recompute whenever a version changes. `downstreamAffected` counts distinct other affected items reachable through causal edges, not paths. Satisfied alternative groups do not explain impact. Cycles are ordered together in declaration order, otherwise upstream first with larger downstream counts first among ready items, then declaration order. Tiers take priority over this order.

`shortestPath` runs from an input with a failing edge or unresolved lineage to the item. Only unreachable source components use local cycle seeds. `shortestPathLength` counts edges. `maxPathNodes` (default 32, minimum 2) preserves the root and the end of a longer path and sets `pathTruncated`. `maxDownstreamWork` (default 50,000,000) limits the component and edge visits in 32-target counting passes; above budget all counts are `null`. See `truncated.paths` and `truncated.downstream`. Neither budget drops items. The planner uses iterative graph walks and a bounded number of evaluator passes, including at most eight upstream promotion rounds before batching remaining promotions.

Pass optional `inferredEdges: [{ from, to }]` separately from the graph, with the input as `from`. Both endpoints must exist, and `to` must be live. Explicit dependencies take precedence. Guesses can add confirmation requests but cannot change the tier, witness or action of an explicit review. Items affected only through guesses have `needsConfirmation: true` and are never certified. Confirm the dependency before acting on it.
