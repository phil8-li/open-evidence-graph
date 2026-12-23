# Open Evidence Graph — engineering handoff

**State.** EG-01 through EG-13 are implemented. Package version `0.2.0`. Zero runtime dependencies; modular ESM under `src/`, re-exported by [index.js](../index.js), with strict NodeNext declarations in [index.d.ts](../index.d.ts). Nothing has been pushed, tagged or published.

| Branch | Base | Contents |
| --- | --- | --- |
| `main` | | EG-01..EG-07 (`c232beb`) |
| `feat/eg-08-first-class-tombstones` | `main` | EG-08 |
| `feat/eg-09-13-restoration-history-explorer` | the EG-08 branch | EG-09..EG-13, explorer, docs, version `0.2.0` |

**Reproduce and verify.**

~~~sh
npm ci
npm test
node example.mjs
npm run bench
npm pack --dry-run
node demo/serve.mjs
~~~

Verified on Linux x64 with Node `v22.12.0`, `v22.23.2` and `v24.23.0`: `138/138` tests, the example, the benchmark, the packed tarball in a clean ESM consumer, and a strict TypeScript NodeNext consumer with `exactOptionalPropertyTypes`. What was not run is listed in [testing](TESTING.md#what-was-run).

## Where things are

| File | Purpose |
| --- | --- |
| `src/validation.js` | Shared boundary checks: graph shell, change kinds, tombstones, generations. Fixed error strings |
| `src/impact.js` | `impact` and the standard-shape builder used by `explain.js` (EG-01..04, 08, 09) |
| `src/versioned.js` | `validateSnapshot` (EG-05, 08, 09) |
| `src/alternatives.js` | `evaluateAlternatives`: both fixed points, proven-invalid, grounding (EG-06, 08, 09, 10) |
| `src/explain.js` | `iterateCausalPaths`, `explainImpact` (EG-07, 08, 09) |
| `src/lifecycle.js` | Working snapshots; `applyDeletion`, `applyChanges`, `reverifyInputs`, `migrateToTombstoneSnapshot` |
| `src/history.js` | Ledger, as-of reconstruction, comparison, correction replay, verification (EG-13) |
| `demo/` | Explorer (EG-11). `demo/model.js` is DOM-free and tested in Node |
| `prototypes/` | The rejected design and the experiment script (EG-12). Not packed, not imported by `src/` |
| `test/` | One file per ticket from EG-08 on. `index.test.js` holds EG-01..07 and is unchanged since 0.1 |

## How the pieces fit

1. **0.1 calls are untouched.** Each evaluator keeps its 0.1 code path. A call becomes lifecycle-aware only when it uses a tombstone, a change `kind`, a `generation` field, `lifecycle: true`, or `danglingReferences: 'report'`. Only then are new result fields returned. A differential fuzz compared 300,000 generated 0.1 calls with the 0.1 source and found no difference.
2. **Deletion (EG-08).** A deleted node is a root. Traversal claims everything downstream of deletions first, so those witnesses end at the deleted node. Edges into a tombstone are their own class. A confirmed absent prerequisite is `provenInvalid`; a version change is not.
3. **Restoration (EG-09).** A node that comes back has a higher `generation`. An edge approved against an earlier generation is `restoredInput` and its approval is invalid until `reverifyInputs`.
4. **Alternatives (EG-10).** Four disjoint node classes and one grounding step per fresh node.
5. **History (EG-13).** The ledger folds events over working snapshots from `src/lifecycle.js` and summarizes each point with the evaluators. Corrections are events; `knownAt` selects which ones a view sees.

Design reasoning and rejected alternatives are in [architecture](ARCHITECTURE.md). Upgrade steps are in [migration](MIGRATION.md).

## Independent review

A separate reviewer agent, which did not write the code, attacked EG-08..EG-13 through the public contract with its own oracles. It reported one high, one medium and seven low findings; all nine are reproduced in `test/eg-review-regressions.test.js` or fixed in the docs.

| Finding | Severity | Outcome |
| --- | --- | --- |
| F1: an edge claiming a later generation than the tombstone matched the restored node, so a consumer was cleared without re-verification | high | fixed: the new generation is above every claim |
| F2: the standard shape clears a restoration once applied | medium | documented limit, pinned |
| F3: a snapshot with only tombstones lost its shape in `applyChanges` | low | fixed |
| F4: delete then restore turns a stale derived node into a source | low | documented limit, pinned |
| F5: a deeply nested or cyclic event payload overflowed the stack | low | fixed: depth-bounded copy, `invalid event` |
| F6: appending to a deserialized ledger froze and aliased the caller's objects | low | fixed |
| F7: the impact summary classified an unreferenced tombstone differently per shape | low | fixed |
| F8: restoring at the largest safe generation overflowed | low | fixed: refused at the boundary |
| F9: two doc sentences omitted the generation fields from the lifecycle triggers | low | fixed |

A black-box audit of the committed branch then found two more: `compareHistoryPoints` reported an approval as re-verified when its evidence had only disappeared (fixed: `approvalReverified` now requires the approval to stand against the flagged incarnation or a later one, and `approvalEvidenceRemoved` lists every other way a flag can go away, including a backwards comparison and an alternative taking over), and an un-annotated snapshot holding a tombstone resolved to the 0.1 TypeScript overload (fixed: the 0.1 overload refuses nodes with lifecycle fields). An un-annotated edge with `consumedGeneration` still resolves to the 0.1 overload; it cannot produce `provenInvalid: true`, but the result has extra fields the 0.1 type does not list.

The fixes were not reviewed a second time.

## Residual risks and known limitations

- **CI has not run.** `.github/workflows/ci.yml` lists Node `22.12.0`, `22` and `24`. Local runs covered `v22.12.0`, `v22.23.2` and `v24.23.0` on Linux only.
- **The explorer was checked by its model tests and headless Chrome screenshots only.** No screen reader, no Firefox or Safari, no real pointer or touch input.
- **One snapshot cannot hold a confirmed deletion next to an unknown version.** `version: null` needs `complete: false`, and an incomplete manifest reports every tombstone as unconfirmed and proves nothing (EG-14).
- **The generation is the only proof that a node came back.** `applyChanges` and the ledger maintain it. A hand-written live node with the old generation erases it, and one snapshot cannot reveal that.
- **A restored node comes back with no dependencies.** A stale derived node that is deleted and restored is a source afterwards, and so fresh, until its dependencies are declared again with `rewire`. Its consumers are still flagged. Pinned in `test/eg-review-regressions.test.js` (F4).
- **The standard shape records no approvals.** An applied update or restoration leaves nothing to flag in a standard snapshot or ledger (F2). Use the versioned or alternatives shape when approvals must be tracked.
- **`provenInvalid` is about the declared derivation, not the artifact's content.** It says the recorded inputs cannot all exist. It does not say the artifact is wrong.
- **Corrections are order-sensitive.** Each correction must leave a history that replays, so a dependent event has to be corrected before the event it depends on. The failure is a fixed `invalid correction` with no hint about which later event broke.
- **Ledger cost.** `appendHistory` copies the event list, so appending one event at a time to a long ledger is quadratic in total. Reconstruction of one point costs O(V + E) for the evaluation regardless of how few events changed. The ledger is in memory only (EG-15).
- **Unresolved feedback loops in `evaluateAlternatives`.** Under least-fixed-point grounding, a cycle with no grounded way in is flagged (`unresolvedCycle`) even with no change and all edges matching, whereas `validateSnapshot` calls those edges clean. Callers with intentional feedback loops must ground or break them.
- **Proposed reversion (`A2 -> A1`) in `validateSnapshot`** still flags the edge as stale: a version label does not prove the content went back.
- **`explainImpact` is exhaustive only for simple paths in the supplied snapshot**, and only when `truncated` is `false`. Raising the budgets on deep or dense graphs can still materialize a lot of path data; that is the caller's decision and is reported in `stats`.
- **Performance on 0.1 inputs.** On 20,000-node chains the four 0.1 functions measured between 5% faster and 15% slower than the 0.1 source, which is within the run-to-run noise of the machine used. See [benchmarks](BENCHMARKS.md).

## Next unresolved ticket

- **EG-14 | Confirmed deletion next to unknown versions.** See [roadmap](ROADMAP.md#open-tickets).
