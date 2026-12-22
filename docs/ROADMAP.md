# Delivery sequence

Reference baseline: EG-01 through EG-04 (`597447f`). Milestones EG-05 through EG-07 are implemented and hardened on branch `feat/eg-05-07`. See [requirements](REQUIREMENTS.md) for the complete requirement-to-test matrix.

1. **EG-01..EG-04 | Core scoped impact** (implemented; verified locally on Node v26.8.2). Pure `impact(graph, changes)` with strict validation, iterative multi-source BFS, shortest witness `via`, and explicit `complete: false`.
2. **EG-05 | Versioned edges** (implemented; verified locally on Node v26.8.2; CI Node 22/24 configured, not yet executed). Separate `validateSnapshot(graph, changes?)` validating consumed input versions before propagating proposed changes, distinguishing `stale` vs. `unknownVersion` and `possibleImpact` vs. proven invalidity, with terminating `via` forest and seed `origin`.
3. **EG-06 | Independent alternatives** (implemented; verified locally on Node v26.8.2; CI Node 22/24 configured, not yet executed). `evaluateAlternatives(graph, changes?)` supporting `all-of` and `any-of` edge groups with iterative O(V + E) least-fixed-point grounding for unresolved cycles, strict missing-coverage rules, terminating `via` forest, and seed `origin`.
4. **EG-07 | Bounded explanations** (implemented; verified locally on Node v26.8.2; CI Node 22/24 configured, not yet executed). `iterateCausalPaths` and `explainImpact` providing iterative simple-path causal witnesses with `roots`, `targets` (reverse-reachability pruned), `maxRoots`, `maxDepth`, `maxPaths`, and `maxSteps` budgets, explicit truncation reporting, and strict option-key validation.
5. **EG-08 | Node deletions and tombstones** (open — next unresolved ticket). Specify explicit deletion/tombstone change records without breaking existing `Change` contracts, define how deletions interact with `validateSnapshot` and `evaluateAlternatives` (`any-of` preservation vs. dangling references), and add an independent oracle and migration fixtures.

## Release gate

Keep milestones independently reviewable. A release requires a clean packed consumer, passing CI matrix on Node 22 and 24 (`.github/workflows/ci.yml`), strict TypeScript NodeNext verification (including `exactOptionalPropertyTypes` and runtime-shape checks), upstream license review, and human approval. A later milestone must not silently change the previous contract.
