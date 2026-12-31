# About Open Evidence Graph

## What it is

A small JavaScript library that answers one question: **when an input changes, which derived artifacts need review, and why?**

You describe artifacts and what each was built from, as plain JSON. The library tells you what a change reaches, which approvals no longer stand, which artifacts can no longer be reproduced at all, and gives a traceable reason for each.

## Who it is for

- Data teams that refresh reports, plots and tables after a dataset changes.
- Build and release engineers who need to know which outputs a changed source affects.
- Reviewers who signed off an artifact against specific inputs and need to know whether that sign-off still holds.

## What it does

| Question | Function |
| --- | --- |
| What does this change reach? | `impact` |
| Is the snapshot already out of date, before any change? | `validateSnapshot` |
| Does an independent alternative still support this artifact? | `evaluateAlternatives` |
| Show me the paths | `explainImpact`, `iterateCausalPaths` |
| One part could not be read. What still holds? | `evidence` on single nodes |
| A source was deleted | deletion changes, tombstones, `applyDeletion` |
| It came back. Is the old approval valid? | No, until `reverifyInputs` |
| It came back. What does it depend on? | What was recorded when it was deleted, or unresolved until `rewireInputs` |
| What did the graph look like at revision 7? | `createHistoryLedger`, `reconstructAsOf` |
| What changed between two revisions? | `compareHistoryPoints` |
| A past entry was wrong | `replayCorrections` |
| Which files should I check first, and in what order? | `planReview`, `open-evidence-graph checklist` |
| What changed between two versions of a folder, and what was not read? | `discoverGraph`, `compareDirectories`, `open-evidence-graph compare` |

An explorer under `demo/` shows all of it in a browser, locally. It can also edit a copy of a snapshot, to see what a change would do. The copy is not a record of anything.

## What it deliberately does not do

- It does not decide. Every result is evidence for a human or a calling system. Nothing it returns authorizes an action.
- It does not fetch, watch files, or call a network. Input is JSON you give it; output is JSON.
- It does not guess. An incomplete manifest certifies nothing beyond the nodes that carry their own evidence. A missing node is never assumed deleted. A version label is never taken as proof that content is unchanged: proposed reversions stay flagged, and with `strictApprovals: true` applied reversions (`1 -> 2 -> 1`) stay lapsed until `reverifyInputs` or `rewireInputs` (without `strictApprovals`, only the latest version is stored per edge, so an applied reversion clears the stale edge).
- It does not store anything. A history ledger is a value you keep.
- It has no runtime dependencies.

## Principles

1. **No false clearance.** When in doubt, an artifact needs review.
2. **Possible is not proven.** A version change may matter. A deleted prerequisite does.
3. **Explain every answer.** Each affected artifact has a witness that leads back to a cause.
4. **Bounded and honest.** Work is bounded, and a truncated answer says it is truncated.
5. **Old callers keep working.** A call that was valid in 0.1 returns the same result.

## Status

Version `0.4.0`, tickets EG-01 to EG-24 plus long-lived host hardening (396 tests, 0 runtime dependencies). MIT licensed. The package is marked `private` so it cannot be published by accident; nothing is on a registry. See the [handoff](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/HANDOFF.md) for the current state and limits, [docs/REAL-FILES.md](REAL-FILES.md) for the 30-file real-world corpus audit, and the [roadmap](ROADMAP.md) for open checks.
