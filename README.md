# Open Evidence Graph

Trace which derived artifacts require review when versioned inputs change, are deleted, or come back.

**Reads Markdown, `package.json`, and Makefiles. Lists every other file (Word, Excel, PDF, HTML, images, CSV, code) as not read.** Dot-folders (such as `.git` and `.github`) and `node_modules` are skipped.

Data teams refresh reports after a dataset update. Build engineers identify downstream outputs affected by a changed source. Reviewers need to know whether a sign-off still holds. This library and CLI give each of them a traceable answer: what changed, what needs review first, which links are unconfirmed guesses, what could not be read or certified, which independent alternative still supports an artifact, and what the graph looked like at any earlier revision. [About the project](docs/ABOUT.md).

## Quick start: CLI

All CLI commands are read-only — they write nothing to the scanned folders. Run from an installed package with `npx --no-install open-evidence-graph ...`, or directly from a clone with `node cli.js ...`.

### Compare two folders (`compare`)

Use `compare` when you have an old and a new version of a folder (`./v1` and `./v2`) and want to know what changed, what needs review, and what could not be read:

```bash
# Installed package (inside your project directory)
npx --no-install open-evidence-graph compare ./v1 ./v2

# Directly from a git clone of this repository
node cli.js compare ./v1 ./v2
```

Example output:

```text
Changed: 1 file
  "prices.csv"
Added: 1 file
  "change-log.md"
Removed: 0 files

Needs review: 2 to check first, 4 after that
mustCheck: "rollup.csv" — reverify; staleEdge; "prices.csv" -> "rollup.csv"; downstream: 4; it did not change although "prices.csv" did: it may be out of date
mustCheck: "change-log.md" (needs confirmation) — confirmInput; staleEdge, inferredDependency; "prices.csv" -> "change-log.md"; downstream: 0; confirm that it uses "prices.csv"
afterUpstream: "quarterly.md" — none; transitive; "prices.csv" -> "rollup.csv" -> "quarterly.md"; downstream: 1; check only if an item before it changes; not certified; it did not change although "prices.csv" did: it may be out of date
...

Not read, so not checked: 2 files ("slides.docx", "trend.png"). They may also depend on the change.
```

`compare` lists which files changed by SHA-256 content hash — it does not show line-by-line edits inside a file (use `diff` to inspect content changes). It plans review on the old folder's links, lists files that one or both scans could not read under `Not compared` rather than calling them unchanged, treats removed files as lost access (`loseVisibility`, never an assumed deletion), flags unchanged derived files as possibly out of date, marks new-folder-only links as needing confirmation, and never assumes complete coverage (`--assume-complete` is refused).

### Check a single folder (`checklist`)

Use `checklist` when you already know which file changed (pass its path relative to the folder; repeat `--changed` for multiple files):

```bash
# Installed package
npx --no-install open-evidence-graph checklist ./dir --changed prices.csv

# Directly from a git clone
node cli.js checklist ./dir --changed prices.csv
```

If you omit `--changed` and `--changes`, the CLI tells you no changed file was given instead of showing an all-clear. If no link points to the changed file, it prints `No link to the changed file was found. This does not prove that nothing uses it.` followed by any unread files.

### CLI flags and JSON shapes

| Flag | Commands | Purpose |
| --- | --- | --- |
| `--changed <file>` | `checklist` | Changed file path relative to the folder (or a snapshot node ID). Repeatable. |
| `--changes <file>` | `checklist` | Path to a JSON array of exact change records (updates, deletions, restorations). |
| `--confirmations <file>` | `checklist`, `compare` | Path to a JSON object confirming or rejecting guessed links (`from` -> `to`). |
| `--assume-complete` | `checklist` only | Assert no dependencies exist outside the folder, in skipped dot-folders/`node_modules`, in fenced code blocks, or in prose filenames with spaces. Has no effect while any file is unread or any link is unresolved. Refused by `compare`. |
| `--json` | `checklist`, `compare` | Print the full machine-readable JSON result (including the complete `unread` list). |
| `--help`, `-h` | all | Print usage, flag reference, and output glossary; exits `0`. |

JSON shape for `--changes` (array of change records):

```json
[
  {
    "scope": "workspace",
    "id": "prices.csv",
    "from": "<old-sha256-or-version>",
    "to": "<new-sha256-or-version>"
  }
]
```

JSON shape for `--confirmations` (`from` is the input/source; `to` is the file that depends on it):

```json
{
  "confirm": [{ "from": "prices.csv", "to": "change-log.md" }],
  "reject": [{ "from": "rollup.csv", "to": "Makefile#clean" }]
}
```

### Reading the output

| Term | Meaning |
| --- | --- |
| `mustCheck` | Check this item first. Something it directly uses changed or disappeared. |
| `afterUpstream` | Wait for upstream. Usually shows `action: none` (do not act yet — check only if an upstream item changes, then re-run) or `action: confirmInput` when reached through a guessed link. |
| `blocked` | Re-verifying the `mustCheck` frontier alone cannot clear this item (for example, an ungrounded cycle or unresolved lineage). |
| `staleEdge` | An input changed or is out of date relative to what was last checked. |
| `transitive` | Reached indirectly through an upstream item on the checklist. |
| `needs confirmation` | The link is a heuristic guess (such as a filename mentioned in prose or a Makefile recipe). Open the file and confirm or reject it with `--confirmations`. |
| `not certified` | Nothing proves this item is up to date if upstream stays unchanged — coverage is incomplete (`complete: false`), unread files exist, or an unconfirmed guess touches it. |
| `Not read, so not checked` | Files the scanner hashed (so links *to* them resolve) but could not parse for outgoing links (Word, Excel, PDF, HTML, images, CSV, code, binary files, symlinks). The text footer omits files already named as `--changed` (or `Changed`/`Removed`/`Not compared`) or already listed on the checklist, and shows up to 5 names; pass `--json` (`discovery.unread` for `checklist`, `unread` or `discovery.old.unread`/`discovery.new.unread` for `compare`) to see every unread file in the folder. |
| `Makefile#target` | A virtual Makefile target node (such as `Makefile#all` or `Makefile#clean`), not a file on disk. |

## Run locally

Node.js 22.12 or later. Zero runtime dependencies. No accounts, paid APIs, or model calls. The `"private": true` npm flag prevents accidental registry publication (version `0.4.0` is unreleased on `main`).

~~~sh
git clone https://github.com/phil8-li/open-evidence-graph.git
cd open-evidence-graph
npm test
node example.mjs
npm pack
~~~

To launch the interactive explorer in a separate terminal (it runs until stopped; open `http://127.0.0.1:4173/demo/`):

~~~sh
node demo/serve.mjs
~~~

To test the packed tarball in a separate empty ESM project (`"type": "module"`):

```bash
mkdir sandbox && cd sandbox
npm init -y && npm pkg set type=module
npm install /absolute/path/to/open-evidence-graph-0.4.0.tgz
```

Import using the package name. No npm registry availability is implied. A static documentation and landing site is staged in `site/` targeting `https://phil8-li.github.io/open-evidence-graph/` once GitHub Pages is enabled.

> **Approval persistence note:** The minimal 0.1 string-dependency shape (`inputs: string[]`) does not persist edge approvals across calls. Use versioned edges (`inputs: [{ id, consumedVersion }]`) or alternative groups (`groups`) whenever approvals must persist or be re-verified.

### Change one file, see the checklist

Run this verbatim in a separate empty ESM directory after installing the tarball (it creates and cleans up its own temporary folder):

~~~js
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planReview } from 'open-evidence-graph'
import { discoverGraph } from 'open-evidence-graph/discover'

const dir = mkdtempSync(join(tmpdir(), 'oeg-start-'))
try {
  writeFileSync(join(dir, 'source.md'), '# Release notes\n')
  writeFileSync(join(dir, 'summary.md'), 'See [source](source.md).\n')
  writeFileSync(join(dir, 'handbook.md'), 'See [summary](summary.md).\n')
  writeFileSync(join(dir, 'memo.md'), 'Mentions source.md in prose.\n')

  const { graph, inferredEdges } = discoverGraph(dir)
  const source = graph.nodes.find((n) => n.id === 'source.md')
  const plan = planReview(
    graph,
    [{ scope: graph.scope, id: 'source.md', from: source.version, to: 'v2' }],
    { inferredEdges },
  )

  for (const item of plan.items) {
    const flag = item.needsConfirmation ? ' (needs confirmation)' : ''
    console.log(`${item.tier}: ${item.id}${flag} — ${item.action}`)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
// -> mustCheck: summary.md — reverify
// -> mustCheck: memo.md (needs confirmation) — confirmInput
// -> afterUpstream: handbook.md — none
~~~

After installing the tarball, create two example files in an empty project and propose a change to the source:

~~~sh
mkdir notes
printf '# Release notes\n' > notes/source.md
printf 'See [source](source.md).\n' > notes/summary.md
npx --no-install open-evidence-graph checklist ./notes --changed source.md
~~~

### Discovery API shape and compatibility

`open-evidence-graph/discover` is an optional Node-only subpath with three functions:

- **`discoverGraph(dir, options?)`** returns `{ graph, explicitEdges, inferredEdges, unresolved, unread, truncated }`.
  - **`graph` uses the versioned (`inputs`) shape** (`scope: 'workspace'`, `complete: false` by default). Pass `graph` to `planReview(graph, changes, { inferredEdges })` or `validateSnapshot(graph, changes)` — **not** `evaluateAlternatives` (which requires the `groups` alternatives shape) and **not** `impact` (which expects `inputs: string[]`).
  - `unread` lists every scanned entry no parser read (`unsupported-format`, `not-text`, `symlink`). Any `unread` entry keeps `graph.complete` false, even with `{ assumeComplete: true }`.
- **`compareDirectories(oldDir, newDir, options?)`** scans two versions of a folder and returns `{ changed, added, removed, possiblyMoved, notCompared, unchangedDerived, plan, unread, discovery }`. Accepts `{ maxFiles?, maxFileBytes?, confirmations? }` and never accepts `assumeComplete`.
- **`confirmInferredEdges(discovery, { confirm?, reject? })`** returns a new frozen discovery result moving confirmed `{ from, to }` pairs into `graph` and `explicitEdges` and discarding rejected pairs (no bulk confirm-all).

```js
import { compareDirectories, confirmInferredEdges, discoverGraph } from 'open-evidence-graph/discover'

const discovered = discoverGraph('./notes')
const updated = confirmInferredEdges(discovered, {
  confirm: [{ from: 'source.md', to: 'memo.md' }],
  reject: [],
})

const diff = compareDirectories('./v1', './v2')
console.log(diff.changed, diff.unchangedDerived, diff.unread)
```

### Low-level snapshot and lifecycle examples

~~~js
import { applyChanges, evaluateAlternatives, impact, reverifyInputs, rewireInputs, validateSnapshot } from 'open-evidence-graph'

const node = (id, inputs = []) => ({ id, inputs, scope: 'demo', version: '1' })
const graph = {
  scope: 'demo',
  complete: true,
  nodes: [node('data'), node('plot', ['data']), node('report', ['plot'])],
}

// A version change: everything downstream may be affected.
impact(graph, [{ scope: 'demo', id: 'data', from: '1', to: '2' }])
// -> affected: data, plot (via data), report (via plot)

// A deletion: plot and report are reached before the node is removed.
impact(graph, [{ scope: 'demo', id: 'data', kind: 'delete', from: '1' }])
// -> data (deletedNode), plot (deletedInput), report (deletedUpstream)
~~~

A deleted source that comes back at the same version does not bring its approvals back:

~~~js
const approved = (id, inputs = []) => ({
  scope: 'demo',
  id,
  version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
let snapshot = { scope: 'demo', complete: true, nodes: [approved('data'), approved('plot', ['data'])] }
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'delete', from: '1' }])
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'restore', to: '1' }])

validateSnapshot(snapshot).affected[0]
// -> { id: 'plot', causes: ['restoredInput'], approvalInvalidated: true, assessment: 'possibleImpact', ... }

snapshot = reverifyInputs(snapshot, { id: 'plot' }) // after plot was really re-checked
validateSnapshot(snapshot).affected // -> []
~~~

A derived node that comes back is never mistaken for a source. Its tombstone records what it depended on:

~~~js
const lab = { scope: 'demo', complete: true, nodes: [approved('data'), approved('plot', ['data']), approved('report', ['plot'])] }
const gone = applyChanges(lab, [{ scope: 'demo', id: 'plot', kind: 'delete', from: '1' }])

// The deleted version comes back with the edges it was approved with.
const same = applyChanges(gone, [{ scope: 'demo', id: 'plot', kind: 'restore', to: '1' }])
validateSnapshot(same, [{ scope: 'demo', id: 'data', from: '1', to: '2' }]).affected.map((a) => a.id)
// -> data, report, plot

// Anything else has unresolved lineage, and needs review until you declare it.
const other = applyChanges(gone, [{ scope: 'demo', id: 'plot', kind: 'reappear', to: '1' }])
validateSnapshot(other).unresolvedLineageNodes // -> ['plot']
rewireInputs(other, { id: 'plot', inputs: [{ id: 'data', consumedVersion: '1' }] })
~~~

One part of a manifest that cannot be read does not hide what is known about the rest. A node can carry its own evidence:

~~~js
const alt = (id, extra, ...anyOf) => ({
  scope: 'demo',
  id,
  version: '1',
  groups: anyOf.length === 0 ? [] : [{ mode: 'any-of', inputs: anyOf.map((i) => ({ id: i, consumedVersion: '1' })) }],
  ...extra,
})
const partial = {
  scope: 'demo',
  complete: false,
  nodes: [
    { scope: 'demo', id: 'retired', state: 'deleted', evidence: 'confirmedAbsent' }, // its owner confirmed the removal
    alt('dark', { version: null, evidence: 'unobserved' }), // could not be read
    alt('mirror', { evidence: 'observed' }), // version and full dependency list were seen
    alt('strict', { evidence: 'observed' }, 'retired'),
    alt('dash', { evidence: 'observed' }, 'retired', 'mirror'),
  ],
}
const result = evaluateAlternatives(partial)
result.provenInvalidNodes // -> ['retired', 'strict']
result.fresh // -> ['mirror', 'dash']
result.uncertifiedNodes // -> ['dark']
~~~

## Explorer

`node demo/serve.mjs` serves a local-first explorer on `127.0.0.1`: a graph and a synchronized keyboard-accessible list, a "Why affected?" panel that ends in a next step, an as-of revision scrubber, and built-in scenarios including a 20,000-node chain. It shows the evidence each node carries and names nodes whose dependencies are not known. "Edit a copy" opens a preview: change versions, evidence and dependencies of a copy in the page, see the result recomputed, undo, redo, reset or discard. The recorded history is never changed, and a file is written only when you press Export. It has no build step and makes no network request. See [demo/README.md](demo/README.md).

## Public API

- **`impact(graph, changes)` (EG-01..EG-04):** Validates a single scoped snapshot and change preconditions, reverses input edges, and runs iterative multi-source BFS. Returns `{ complete, affected: [{ id, via }] }` with `via: null` on changed roots and shortest-witness ties broken by change order then node declaration order. Following `via` backwards always stays within `affected` and terminates at `null`.
- **`validateSnapshot(graph, changes = [])` (EG-05):** Validates consumed input versions on edges **before** propagating proposed changes. Separates `staleEdges` (observed version mismatch) from `unknownVersionEdges` (absent consumed or current version), explains pre-change `snapshotImpact` even with `changes = []`, combines snapshot findings with proposed changes into `affected`, and marks every affected item as `assessment: 'possibleImpact'` with `provenInvalid: false` (while `causes` carries the direct vs. transitive evidence tier). Every root (changed or snapshot-seeded) carries `via: null` so following `via` always terminates at `null` within `snapshotImpact`/`affected`; snapshot-seeded roots carry the triggering upstream edge in `origin: { kind: 'staleEdge' | 'unknownVersionEdge', from }`. In a lifecycle-aware call (EG-08) an entry can also be `provenInvalid`; a 0.1 call never is.
- **`evaluateAlternatives(graph, changes = [])` (EG-06):** Evaluates conjunctive (`all-of`) and disjunctive (`any-of`) dependency groups using iterative O(V + E) **least-fixed-point grounding** (`cycleSemantics: 'least-fixed-point-grounding'`). A demonstrably fresh alternative in an `any-of` group preserves a derived node only when coverage is complete (`complete: true`) and the alternative has a matching consumed version and finite grounded derivation. Unresolved cycles cannot self-justify freshness and are isolated in `unresolvedCycleNodes`. Every affected root carries `via: null` (with `origin: { kind: 'staleEdge' | 'unknownVersionEdge' | 'unresolvedCycle', from }` when edge- or cycle-seeded) so following `via` always terminates at `null` within `affected`.
- **`iterateCausalPaths(graph, changes, options?)` & `explainImpact(graph, changes, options?)` (EG-07):** Iterative simple-path DFS enumerator and bounded collector with `roots`, `targets`, `maxRoots`, `maxDepth`, `maxPaths`, and `maxSteps` budgets (defaults exported as `DEFAULT_EXPLAIN_LIMITS`; unknown option keys are rejected eagerly). Stops deterministically on cycles (simple paths only), handles 20,000+ node chains without recursion, pre-prunes non-reaching branches when `targets` is supplied, and explicitly reports `{ truncated, reasons, omittedRoots, stats }` (with `truncated: true` on `iterateCausalPaths` until `done` is `true`, and `consumerStopped` recorded on early `break`, `return()`, or `throw()`).

- **Deletion as a first-class change (EG-08):** Every API above accepts a deletion change `{ scope, id, kind: 'delete', from }` (no `to`) and a tombstone node `{ scope, id, state: 'deleted', deletedFromVersion?, tombstoneAt? }`. A deletion is evaluated against the pre-delete snapshot, so every former consumer is reached and labelled `deletedInput` or `deletedUpstream`, with witnesses rooted at the deleted node. Edges into a tombstone are reported as `deletedInputEdges`, separately from `staleEdges` and `unknownVersionEdges`. A tombstone is never `fresh`; a surviving `any-of` alternative still preserves its consumer. A consumer whose mandatory prerequisite is confirmed absent is `provenInvalid`; a version change stays `possibleImpact`. An incomplete manifest refuses a deletion (`unconfirmed deletion`) and proves nothing, unless the removal carries its own evidence (EG-14). `applyDeletion(graph, deletions)` and `migrateToTombstoneSnapshot(graph, options)` produce tombstone snapshots. See [migration](docs/MIGRATION.md).

- **Restoration, not regained visibility (EG-09):** `{ kind: 'restore' | 'reappear', to }` brings a tombstone back as a new incarnation (`generation` + 1). An edge approved against an earlier incarnation is a `restoredInputEdge` with `approvalInvalidated: true`, even when the version strings are identical, until `reverifyInputs(graph, { id, inputs? })`. `{ kind: 'regainVisibility', to }` on an incomplete manifest keeps the incarnation and any approval whose version still matches. `applyChanges(graph, changes)` applies any mix of changes.
- **Dependencies of a restored node (EG-14b):** a tombstone records the node's dependencies in `formerInputs` or `formerGroups`. A `restore` to exactly the deleted version puts them back unrefreshed, so an input that moved meanwhile gives a stale edge. Every other return has `lineage: 'unresolved'`: listed in `unresolvedLineageNodes`, never fresh, never grounding a consumer. `rewireInputs(graph, { id, inputs | groups })` resolves it; an empty list declares a source. A record in the shape of another snapshot is refused.
- **Evidence about single nodes (EG-14):** on an incomplete manifest, a live node can state `evidence: 'observed'` (its version and full dependency list were seen) or `'unobserved'`, and a tombstone or a `delete` change `'confirmedAbsent'`. A node is certified, or proven invalid, only when everything the conclusion rests on carries evidence. Contradictions are refused. Lost access, an undeclared reference and an unread part never become a deletion.
- **Complex alternatives (EG-10):** lifecycle-aware `evaluateAlternatives` results list every node exactly once in `fresh`, `possibleImpactNodes`, `provenInvalidNodes` or `uncertifiedNodes`, and give one `grounding` step per fresh node. Following `via` ends at a node with no dependencies, so a cycle can never support itself.
- **History ledger (EG-13, hardened in 0.4):** `createHistoryLedger(baseline, options?)` and `appendHistory(ledger, events)` keep an append-only record. `reconstructAsOf(ledger, revision, { knownAt? })` returns the snapshot and impact as of any revision, as recorded or as corrected. `compareHistoryPoints` diffs two points. A cleared flag goes in `approvalReverified` only when new, effective checks cover every flagged input at its current version and generation. A withdrawn lapse goes in `approvalEvidenceRemoved` and the node can still be stale. `replayCorrections` appends corrections without changing any earlier as-recorded answer; replaying `reverify` or `coverage` (`observed`) after an earlier correction derives the exact as-recorded state (keeping stored events compact without duplicating covered inputs) so a correction never fabricates an approval or certificate. `verifyHistoryLedger(ledger, options?)` checks schema and event validity, and compares what the ledger gives for every revision with a second, independent replay. Creating the ledger with `{ integrity: true }` embeds a browser-safe SHA-256 chain that detects accidental damage only; to detect removed tail events, a stripped `integrity` block, or deliberate edits, store `{ head: ledger.events.length, digest: computeLedgerDigest(ledger) }` apart from the ledger JSON and pass `{ expectedDigest, expectedHead }` to `verifyHistoryLedger`. `createHistoryLedger(baseline, { strictApprovals: true })` (or `strictApprovals: true` on a snapshot) lapses approvals on `update`, `loseVisibility` of a stale version, or `regainVisibility` at a different version so a version reversion (`1 -> 2 -> 1`, or through lost visibility) never silently reinstates an approval without `reverifyInputs` or `rewireInputs`. `coverage` events accept `preserveConfirmedAbsences: true` when transitioning from `complete: true` to `complete: false`. `migrateHistoryLedger` upgrades a ledger recorded by 0.2 without changing any answer 0.2 gave.
- **Incremental evaluation (`createIncrementalGraph`, EG-18):** Browser-safe handle (`evaluate`, `applyChanges`, `reverifyInputs`, `rewireInputs`, `snapshot`, `stats`) for repeated speculative and committed edits across all three shapes (including cycles and `any-of` alternatives via DRed LFP/GFP grounding with bounded fallback to the full evaluator). Results match `impact`, `validateSnapshot`, and `evaluateAlternatives` bit-for-bit. See [docs/INCREMENTAL.md](docs/INCREMENTAL.md).
- **Review checklist planner (`planReview`, EG-17) and CLI (`open-evidence-graph checklist` / `compare`):** Given a snapshot and proposed changes (plus optional `inferredEdges`), computes an upstream-first ordered review plan separating `mustCheck`, `afterUpstream` (with `clearsIfUnchanged` certified only when re-verifying the frontier and re-evaluating leaves the item fresh/observed and no affected inferred input touches it or its upstream chain), and `blocked`. Items reachable only through unconfirmed inferred edges carry `needsConfirmation: true`. See [docs/REVIEW.md](docs/REVIEW.md).
- **Workspace discovery and two-folder comparison (EG-20, EG-22, EG-23, EG-24, optional subpath `'open-evidence-graph/discover'`):** Node-only read-only directory scanner (`discoverGraph`, `confirmInferredEdges`, `compareDirectories`) for Markdown, `package.json`, and `Makefile`. Lists every unparsed, non-text, or symlinked entry in `unread` (blocking `complete: true`), keeps `inferredEdges` strictly outside `graph` until explicitly confirmed or rejected, and compares two directory snapshots without ever inventing deletions or certifications. Verified against a 30-file real-world corpus. See [docs/DISCOVERY.md](docs/DISCOVERY.md) and [docs/REAL-FILES.md](docs/REAL-FILES.md).
- **Append-only ledger file adapter (EG-15, optional subpath `'open-evidence-graph/ledger-file'`):** Node-only optional entry point; the main entry stays browser-safe and usable alone. `createLedgerFile`, `openLedgerFile`, `inspectLedgerFile`, `recoverLedgerFile`, and `clearStaleLedgerLock` persist a history ledger in a local append-only file (`open-evidence-graph/ledger-file@1`, owner-only permissions `0o600`). Every record carries a monotonic sequence number, byte length, SHA-256 header and frame checksums, and the previous record's hash, and both new commits and duplicate retries call `fsync` before acknowledging. Supports optimistic concurrency (`expectedSequence`), an exclusive local lock file keyed on the canonical real path (hard links refused, while recovering an unfinished `createLedgerFile` temp link under the writer lock), mutually exclusive stale-lock recovery (with explicit `clearRecoveryLock` and `force` operator overrides, which are safe only when a person runs them after every other cleaner has stopped), idempotent `commitId` retries, deterministic prefix replay (`replayPrefix`, `verify`), and explicit recovery for a torn final record while refusing corruption anywhere else. Not for network file systems or disks that lie about `fsync`. See [architecture](docs/ARCHITECTURE.md#append-only-ledger-file-adapter-eg-15).

## Semantics & guarantees

- **Immutability & prototype safety:** Caller inputs are read once into local structures and never mutated (verified with deep-frozen inputs and accessor-property regressions). All internal lookups use `Map` and `Set`.
- **Trust boundary:** Invalid boundaries fail the entire call without leaking caller IDs, scopes, option keys, or version strings in `Error` messages.
- **Explicit unknowns:** `complete: false` is preserved unchanged; missing coverage never proves freshness, exhaustiveness, deletion or invalidity. Only nodes with their own evidence can be judged on an incomplete manifest.
- **Possible versus proven:** a version change, a stale edge or a restored input is `possibleImpact`. Only a confirmed absent prerequisite with no surviving alternative is `provenInvalid`.
- **Compatibility:** a 0.1-shaped call to `impact`, `validateSnapshot`, `explainImpact`, or `iterateCausalPaths` returns a deep-equal result. New result fields appear only in lifecycle-aware calls. In `evaluateAlternatives`, 0.4 fixes causal witnesses (ignoring disturbed edges in satisfied `any-of` groups, including `reasons` on changed nodes) and seeds reverse-ordered unresolved cycles from cycle members first; 0.3 changes what a deletion records and what a return restores. See [migration](docs/MIGRATION.md).
- **Complexity:** `impact`, `validateSnapshot`, and `evaluateAlternatives` run in O(V + E + C) iterative time and space. `explainImpact` runs O(V + E) validation (plus optional reverse-BFS pruning when `targets` is given) followed by bounded DFS visiting at most `maxSteps` nodes, emitting at most `maxPaths` paths, and examining at most O(`maxSteps * min(V, maxDepth + 1)`) edges (independent of hub out-degree, because `maxDepth` pops after the first non-path child).

## Migration notes (0.1.0 -> 0.4.0)

- `impact(graph, changes)` preserves the EG-01..EG-04 runtime and TypeScript contracts (including mutable 0.1.0 baseline types and `'invalid graph'` on non-array `changes`) for plain JSON object inputs and outputs.
- **Trust-boundary hardening:** Array-shaped records (`Array.isArray(record)` with extra properties) are now rejected with `'invalid graph'`, `'invalid node'`, or `'invalid change'` rather than treated as plain JSON objects.
- EG-05 (`validateSnapshot`), EG-06 (`evaluateAlternatives`), and EG-07 (`iterateCausalPaths`, `explainImpact`, `DEFAULT_EXPLAIN_LIMITS`) are additive named exports from `'open-evidence-graph'`.
- **EG-08..EG-24:** every `{ scope, id, from, to }` call to `impact`, `validateSnapshot`, `explainImpact`, or `iterateCausalPaths` returns a result deep-equal to the previous release (for the 0.4 causal-witness and cycle-seed fixes in `evaluateAlternatives`, and EG-23 strict `unread` completeness in `discoverGraph`, see [docs/MIGRATION.md](docs/MIGRATION.md)). Lifecycle fields appear only when a call uses a tombstone, a change `kind`, a `generation` field, `lineage`, `evidence`, `lifecycle: true`, or `danglingReferences: 'report'`. `kind`, `state`, `generation`, `restoration`, `consumedGeneration`, `lifecycle`, and `danglingReferences` are now reserved keys. Details, the version and tag history, and old-snapshot fixtures: [docs/MIGRATION.md](docs/MIGRATION.md).

## Maturity and limitations

Version `0.4.0` (unreleased and untagged on `main`; `v0.1.0` tagged; EG-01 through EG-24 plus 0.4 long-lived host hardening implemented; `"private": true`, 418 tests and 0 runtime dependencies).

- Pure JSON evidence computation in the core entry point: does not watch files, fetch remote inputs, run tasks, or authorize actions.
- Optional workspace discovery (`open-evidence-graph/discover` and CLI) reads Markdown, `package.json`, and Makefiles only; every other file format is hashed and listed in `unread`, and dot-folders (`.git`, `.github`) and `node_modules` are skipped.
- Standard 0.1 snapshot shape (`inputs: string[]`) does not persist edge approvals across calls; use versioned or alternatives shapes when approvals must persist.
- Without `strictApprovals: true`, reverting `1 -> 2 -> 1` clears a stale edge because only the latest version is stored per edge; opt into `strictApprovals: true` to keep reversions lapsed until `reverifyInputs`.
- Ungrounded cyclic feedback loops stay flagged as `unresolvedCycle` in `evaluateAlternatives` even with zero changes.
- `open-evidence-graph/ledger-file` targets local POSIX filesystems only (not NFS/SMB/FUSE, not disks that lie about `fsync`, not multi-host writers); whole-record truncation at an exact frame boundary requires external `(sequence, headHash)` storage to detect.
- `verifyHistoryLedger` reads every revision, so run it on load or audit (about 2 s for 100 nodes and 10,000 edits). Use `computeLedgerDigest` with `(expectedHead, expectedDigest)` for fast reload integrity checks.

## Documentation map

| Document | Purpose |
| --- | --- |
| [docs/ABOUT.md](docs/ABOUT.md) | Problem statement, scope, and non-goals |
| [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) | Ticket contracts EG-01 through EG-24 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Semantics, boundaries, and reuse assessment |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md) | 20k-node chain, ledger-file, and 2k/5k & 4k/10k host-scale runs |
| [docs/TESTING.md](docs/TESTING.md) | Test suites and browser verification |
| [docs/MIGRATION.md](docs/MIGRATION.md) | 0.1 -> 0.4 compatibility and migration notes |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Completed and planned work |
| [docs/REVIEW.md](docs/REVIEW.md) | Review checklist planner (`planReview`) and CLI |
| [docs/INCREMENTAL.md](docs/INCREMENTAL.md) | Incremental evaluator handle (`createIncrementalGraph`) |
| [docs/DISCOVERY.md](docs/DISCOVERY.md) | Optional Node-only workspace discovery (`open-evidence-graph/discover`) and `compare` |
| [docs/REAL-FILES.md](docs/REAL-FILES.md) | Verified 30-file real-world corpus audit (before/after verdicts, sources, licenses) |
| [docs/HANDOFF.md](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/HANDOFF.md) | Maintainer handoff notes (repository only, excluded from npm tarball) |
| [demo/README.md](demo/README.md) | Interactive Evidence Graph Explorer guide |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [index.d.ts](index.d.ts) | Core TypeScript declarations |
| [AGENTS.md](https://github.com/phil8-li/open-evidence-graph/blob/main/AGENTS.md) | Contributor contract |
| [LICENSE](LICENSE) | MIT license |
