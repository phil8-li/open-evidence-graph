# Delivery sequence

Reference baseline: EG-01 through EG-04 (`597447f`, tag `v0.1.0`). EG-05 through EG-07 were merged to `main` in `c232beb`. EG-08 through EG-13 were merged in `7600e52` and `3ec04fd`. Package version `0.2.0` covers EG-05 through EG-13; `0.3.0` covers EG-14b, EG-14, EG-15 and EG-16. See [requirements](REQUIREMENTS.md) for the complete requirement-to-test matrix.

1. **EG-01..EG-04 | Core scoped impact** (implemented; verified locally on Node v26.8.2). Pure `impact(graph, changes)` with strict validation, iterative multi-source BFS, shortest witness `via`, and explicit `complete: false`.
2. **EG-05 | Versioned edges** (implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23)). Separate `validateSnapshot(graph, changes?)` validating consumed input versions before propagating proposed changes, distinguishing `stale` vs. `unknownVersion` and `possibleImpact` vs. proven invalidity, with terminating `via` forest and seed `origin`.
3. **EG-06 | Independent alternatives** (implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23)). `evaluateAlternatives(graph, changes?)` supporting `all-of` and `any-of` edge groups with iterative O(V + E) least-fixed-point grounding for unresolved cycles, strict missing-coverage rules, terminating `via` forest, and seed `origin`.
4. **EG-07 | Bounded explanations** (implemented; verified locally on Node v26.8.2; CI passed on Node 22.12.0, 22 and 24 (ubuntu-latest, `3ec04fd`, 2026-12-23)). `iterateCausalPaths` and `explainImpact` providing iterative simple-path causal witnesses with `roots`, `targets` (reverse-reachability pruned), `maxRoots`, `maxDepth`, `maxPaths`, and `maxSteps` budgets, explicit truncation reporting, and strict option-key validation.
5. **EG-08 | Deletion is a first-class change** (implemented; verified locally on Node v22.23.2 and v24.23.0). Typed deletion changes and tombstone nodes in every API, pre-delete impact semantics, `deletedInputEdges` and `danglingReferences` apart from stale and unknown edges, `provenInvalid` for confirmed absent prerequisites, `applyDeletion` and `migrateToTombstoneSnapshot`.
6. **EG-09 | Restoration is not regained visibility** (implemented; verified locally). `restore` and `reappear` raise a node's generation; an edge approved against an earlier generation is `restoredInput` with `approvalInvalidated: true` until `reverifyInputs`. `regainVisibility` keeps the generation.
7. **EG-10 | Complex alternatives** (implemented; verified locally). Four disjoint node classes, a grounding witness per fresh node, and oracle sweeps over mixed groups, overlapping alternatives, diamonds and cycles.
8. **EG-11 | Explorer** (implemented; model tests in `npm test`, pages checked with headless Chrome only). Standalone local-first graph and list explorer under `demo/`.
9. **EG-12 | Scale and bounds** (implemented; verified locally). Stress tests on deep chains, wide fan-out and dense diamonds, and a two-prototype experiment with the rejected design documented in [benchmarks](BENCHMARKS.md).
10. **EG-13 | History ledger** (implemented; verified locally). Append-only ledger, as-of reconstruction, point comparison, correction replay, bit-for-bit verification.
11. **EG-14b | Dependencies of a restored node** (implemented; verified locally). A tombstone records the dependencies of the deleted version, `restore` to that version reinstates them as approved, and every other return has unresolved lineage until `rewireInputs`. Ledgers recorded by 0.2 are migrated explicitly.
12. **EG-14 | Evidence about single nodes** (implemented; verified locally). `evidence` on a node or on a removal lets one incomplete snapshot hold a confirmed deletion, an unseen part and a certified alternative. Compared with partition coverage in [architecture](ARCHITECTURE.md#evidence-about-single-nodes-eg-14).
13. **EG-15 | Ledger storage adapter** (implemented; verified locally). Optional Node-only subpath `open-evidence-graph/ledger-file`: append-only binary-framed file with monotonic sequences, lengths, SHA-256 checksums, `previousHash` chain, `fsync` before ack, explicit torn-tail recovery, optimistic concurrency + exclusive lock with stale-lock recovery, idempotent `commitId` retries, and deterministic prefix replay.
14. **EG-16 | Explorer review pass and editable preview** (implemented; verified locally in Playwright Chromium and WebKit). Evidence, unresolved lineage and the next step in words; an editable copy of the snapshot in the page with undo, redo, reset, discard and an explicit export; focus, contrast, announcement and narrow-screen fixes; a browser check for three engines.

## Open tickets

No ticket is open. What EG-16 could not check needs a person or another machine:

- The explorer with a real screen reader (VoiceOver, NVDA) and with voice control.
- The explorer in native Safari, on macOS and on a phone. Playwright's WebKit is not Safari.

## Release gate

Keep milestones independently reviewable. A release requires a clean packed consumer, passing CI matrix on Node 22.12.0, 22 and 24 (`.github/workflows/ci.yml`), strict TypeScript NodeNext verification (including `exactOptionalPropertyTypes` and runtime-shape checks), upstream license review, and human approval. A later milestone must not silently change the previous contract.
