# Review checklist

`planReview(graph, changes = [], options = {})` projects the changes on a private snapshot. It lists every **live** item still affected on that snapshot, not the input that changed unless it too needs review. It never persists an approval or decides whether a human check succeeded. See the [example](../example.mjs).

```sh
open-evidence-graph checklist snapshot.json --changed edition
open-evidence-graph checklist snapshot.json --changes changes.json --json
open-evidence-graph checklist ./dir --changed readings.csv
open-evidence-graph compare ./v1 ./v2
open-evidence-graph --help
```

For `checklist`, the first argument is a folder or a snapshot JSON file. `--changed` can be repeated (and accepts `--changed=value`, `./`-prefixed paths, or paths resolving inside a scanned folder); each proposes a different version label. Use a JSON array of actual change records with `--changes` for exact versions, deletions, or restorations, and `--confirmations` for accepting or rejecting guessed links on a folder scan or `compare` run (both JSON files tolerate a UTF-8 BOM). `--help` / `-h` prints usage, flag formats, and output terminology and exits `0`. Invalid input prints a fixed hint with no caller values and exits with status `2`.

## Reading the plan

- **mustCheck**: local failures (including missing inputs and unresolved lineage), plus alternative inputs worth rechecking when their other paths are blocked. Follow `action`: for example, replace a missing prerequisite or rewire unresolved lineage rather than approving it. This is an ordered recommendation, not a minimum set.
- **afterUpstream**: if **every** first check succeeds with no output version change, default `reverifyInputs` on those consumers would remove the recorded impact. `clearance: 'certified'` requires `fresh` for alternatives or no impact on a versioned graph with complete coverage or an entirely observed upstream closure. Certified items have `action: 'none'` (wait for upstream — check only if an upstream item changes), even if another alternative was deleted. String inputs do not record approvals; their initial version matches are assumed for ordering only. A result marked `uncertified` is **not certified**. In particular, absence from the impact set on a partial manifest is insufficient.
- **blocked**: even those approvals would not remove the issue. A cycle without a grounded alternative cannot certify itself.

`remainingIfChangedCount` is an upper bound on remaining items **from this list** outside the first checks. An unchanged alternative can reduce the number to zero. New impact can fall outside this bound, so recompute whenever a version changes. `downstreamAffected` counts distinct other affected items reachable through causal edges, not paths. Satisfied alternative groups do not explain impact. Cycles are ordered together in declaration order, otherwise upstream first with larger downstream counts first among ready items, then declaration order. Tiers take priority over this order.

`shortestPath` runs from an input with a failing edge or unresolved lineage to the item. Only unreachable source components use local cycle seeds. `shortestPathLength` counts edges. `maxPathNodes` (default 32, minimum 2) preserves the root and the end of a longer path and sets `pathTruncated`. `maxDownstreamWork` (default 50,000,000) limits the component and edge visits in 32-target counting passes; above budget all counts are `null`. See `truncated.paths` and `truncated.downstream`. Neither budget drops items. The planner uses iterative graph walks and a bounded number of evaluator passes, including at most eight upstream promotion rounds before batching remaining promotions.

## Inferred dependencies and certification withholding

Pass optional `inferredEdges: [{ from, to }]` separately from the graph, with the input as `from`. Both endpoints must exist, and `to` must be live. Explicit dependencies take precedence. Guesses can add confirmation requests but cannot change the tier, witness, or action of an explicit review. Items affected only through guesses have `needsConfirmation: true` and are never certified. Confirm the dependency before acting on it.

When an **explicit** item also has one or more changed or affected inferred inputs, those inputs are recorded in `inferredInputs`. If that item is not `mustCheck` (for example, an explicit `afterUpstream` item that also mentions a changed file in prose), `clearance: 'certified'` is withheld (`clearsIfUnchanged: false`, `clearance: 'uncertified'`) from it and iteratively from every non-`mustCheck` item downstream of it, while keeping its tier, witness, and action unchanged.

## CLI reporting for folder scans and zero-change runs

When `checklist` scans a folder (or `compare` compares two folders):

- **Unread files:** every scanned entry that no parser read (`unsupported-format`, `not-text`, `symlink`) is reported in text as `Not read, so not checked: N files (...). They may also depend on the change.` (naming up to 5 files not already shown as changed or on the checklist; the full list is always in `--json` under `discovery.unread` for `checklist` and `unread` for `compare`).
- **Zero-change runs:** omitting `--changed` and `--changes` on a folder scan prints `No changed file given. Add --changed <file> or run compare <old-dir> <new-dir>.` rather than silent zeros.
- **Zero-dependent runs:** when changes are supplied but no parsed link reaches another file, the CLI prints `No link to the changed file was found. This does not prove that nothing uses it.` followed by any unread files.
- **Scan warnings:** truncation (`maxFiles`, `maxFileBytes`) and `unresolved` references are printed above the checklist (or at the bottom of `compare`) and included in `--json`.
