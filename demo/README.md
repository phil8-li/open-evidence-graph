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
| `edit-panel.js` | DOM only: the fields of the editable preview. |
| `dom.js` | Element helpers shared by the two. |
| `preview.js` | Pure, importable in Node: the edited copy, its edits, undo and redo, problems in words, export text. |
| `model.js` | Pure view-model, importable in Node: scenarios, statuses, bounded graph layout, paged list, explanation, history, limits, URL state. |
| `allowlist.js` | Pure request allowlist used by the server. |
| `serve.mjs` | Static server. |
| `styles/app.css` | Demo styles, written against the vendored tokens. |
| `styles/vendor/`, `icons/` | Vendored MIT tokens and icons; see `NOTICE.md`. |

Tests: `node --test test/eg-11-demo.test.js test/eg-16-preview.test.js`. In
browsers: `scripts/browser-check.mjs`; see `docs/TESTING.md`.

## Edit a copy

"Edit a copy" opens a preview of the snapshot on screen. The history and the
comparison step aside, and every result on the page is about the copy.

- Edit a version, the evidence, the dependency groups and the approved versions
  of the selected node. Delete it, bring it back, add a node, or mark the
  manifest as complete or incomplete. The library recomputes the result after
  each edit, and "Effect of the edits" lists the nodes whose status changed.
- An invalid value stays in its field with the reason. The result shows the
  last valid copy until the value is corrected or undone.
- Undo, redo and reset are buttons. Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y (Cmd on a
  Mac) work outside text fields; inside a field the browser's own undo stays.
- Discard goes back to the recorded view. The last discarded copy can be
  brought back until the page is reloaded.
- The recorded history, the ledger and your files are never changed. Nothing is
  stored in the browser. "Export copy as JSON" is the only way out, and the file
  says that it is an edited copy.

## Library calls behind each part

| Part of the page | Library call |
| --- | --- |
| Scenario history | `createHistoryLedger`, `appendHistory`, `replayCorrections` |
| Revision scrubber, "as recorded" / "as corrected" | `reconstructAsOf(ledger, revision, { knownAt })` |
| Node statuses, groups, tombstones, restored inputs, grounding | `evaluateAlternatives(snapshot, changes)` with `lifecycle: true` |
| Witness paths | `explainImpact(standardShape, changes, { targets, maxPaths, maxDepth, maxSteps })` |
| Compare two revisions | `compareHistoryPoints` |
| Verify ledger | `verifyHistoryLedger` |
| Edits of a copy | `applyChanges`, `rewireInputs`, `reverifyInputs`, and `coverage` and `declare` events on a throwaway ledger |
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
| Undo steps of an edited copy | | 100; reset still goes back to the start |
| Typed text in an edited copy | | 200 characters |
| Listed effects of the edits | | 6, then a count |

## Linkable state

`?scenario=<id>` picks a scenario: `pipeline`, `restore`, `cycle`, `incomplete`,
`correction`, `stress-chain`, `stress-fanout`, `evidence`, `lineage`, or `none`
for the empty state.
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
- A pasted ledger that 0.2 recorded is migrated on load. A node with unresolved
  lineage stays unknown in the recorded view. Its dependencies can be declared
  in an edited copy, which records nothing.
- An edited copy uses dependency groups, also when the input used another
  snapshot shape. The page says so, and the export has that shape.
- A copy knows the snapshot but not the history before it, so its explanation
  has no restoration events.
- On a copy with more than 2,000 nodes a typed value applies when you leave the
  field. An edit of the 20,000-node chain takes one to a few seconds, and the
  page does not respond meanwhile.
- An id cannot be changed. Add a node with the new id instead.
