# Evidence Graph Explorer (demo)

A standalone page that shows what `open-evidence-graph` computes: which nodes
need review at a revision, and why. Plain browser ESM, no build step, no
dependencies, no network requests.

## Run

```sh
node demo/serve.mjs          # http://127.0.0.1:4173/demo/
node demo/serve.mjs 4179     # another port
```

The server binds to `127.0.0.1` only and serves `demo/**`, `index.js` and
`src/*.js`. Everything else is refused, including directory listings, encoded
paths and `..` segments. Opening `index.html` from `file://` does not work,
because browsers do not load ES modules from files.

## Files

| File | Role |
| --- | --- |
| `index.html` | Page shell and the loading state. |
| `app.js` | DOM only: renders a view-model, turns input into state changes. |
| `model.js` | Pure view-model, importable in Node: scenarios, statuses, bounded graph layout, paged list, explanation, history, limits, URL state. |
| `allowlist.js` | Pure request allowlist used by the server. |
| `serve.mjs` | Static server. |
| `styles/app.css` | Demo styles, written against the vendored tokens. |
| `styles/vendor/`, `icons/` | Vendored MIT tokens and icons; see `NOTICE.md`. |

Tests: `node --test test/eg-11-demo.test.js`.

## Library calls behind each part

| Part of the page | Library call |
| --- | --- |
| Scenario history | `createHistoryLedger`, `appendHistory`, `replayCorrections` |
| Revision scrubber, "as recorded" / "as corrected" | `reconstructAsOf(ledger, revision, { knownAt })` |
| Node statuses, groups, tombstones, restored inputs, grounding | `evaluateAlternatives(snapshot, changes)` with `lifecycle: true` |
| Witness paths | `explainImpact(standardShape, changes, { targets, maxPaths, maxDepth, maxSteps })` |
| Compare two revisions | `compareHistoryPoints` |
| Verify ledger | `verifyHistoryLedger` |
| What-if buttons | the same `evaluateAlternatives` and `explainImpact`, with a proposed change |

## Limits

Nothing is rendered or enumerated without a bound. When something is cut, the
page says how much is shown, out of how much, and why.

| Limit | Default | Hard cap |
| --- | --- | --- |
| Graph nodes drawn | 120 | 400 |
| Neighbours followed per node | 8 | 24 |
| List rows per page | 25 | 100 |
| Witness paths (`maxPaths`) | 5 | 50 |
| Path depth (`maxDepth`) | library default (64) | 25,000 |
| Search steps (`maxSteps`) | library default (10,000) | 250,000 |
| Pasted text | | 2,000,000 characters |
| Pasted snapshot | | 50,000 nodes, 1,000 revisions |

## Linkable state

`?scenario=<id>` picks a scenario: `pipeline`, `restore`, `cycle`, `incomplete`,
`correction`, `stress-chain`, `stress-fanout`, or `none` for the empty state.
`rev`, `mode=corrected`, `select`, `filter`, `q`, `page`, `from`, `to` and the
limits `draw`, `fanout`, `rows`, `paths`, `depth`, `steps` restore a view.
`?paste=valid`, `?paste=unresolved-edge` and `?paste=not-json` load the built-in
paste examples, which is how the failure state is linked. `&preview=loading`
holds the loading state until "Continue loading" is pressed.

## Known limits of the demo

- Witness paths come from the standard shape, so they follow dependency edges
  and ignore any-of alternatives. The groups and the review chain above them
  are the alternatives-aware explanation.
- A node whose version is unknown gets a placeholder version label for path
  enumeration only. Paths do not depend on versions.
- The standard shape cannot express a visibility change. For such a revision
  the witness search starts from the tombstones of that revision instead.
- A pasted standard snapshot has no approved versions, so every node with
  inputs is shown as unknown.
- A pasted ledger that 0.2 recorded is migrated on load. The explorer cannot
  declare dependencies, so a node with unresolved lineage stays unknown there.
