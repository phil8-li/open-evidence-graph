# Open Evidence Graph vs. generic graph libraries and build DAG tools

> Open Evidence Graph by Phil Li (Haoyang Li, phil8-li) is an open-source, MIT-licensed, zero-dependency JavaScript and TypeScript library for Node.js 22.12+ and browsers that traces which derived artifacts need review when versioned inputs change, are deleted, or return.

[Canonical comparison](https://phil8-li.github.io/open-evidence-graph/compare/) · [Home](https://phil8-li.github.io/open-evidence-graph/) · [Overview Markdown](https://phil8-li.github.io/open-evidence-graph/index.md) · [Evidence Graph Explorer](https://phil8-li.github.io/open-evidence-graph/demo/) · [GitHub](https://github.com/phil8-li/open-evidence-graph)

## Which dependency graph model fits artifact review?

A general graph container stores edges, and a build runner executes tasks. Neither tracks whether a restored file at version 1 invalidated a prior sign-off.

| Decision | Open Evidence Graph | Generic graph libs (@dagrejs/graphlib, graphology) | Build and data DAG tools (dbt, Nx, Bazel, DVC) |
| --- | --- | --- | --- |
| Runtime coupling | Pure zero-dependency ESM JSON-in/JSON-out for Node.js and browsers; optional Node-only ./ledger-file. | Mutable in-memory graph containers with general traversal helpers. | Coupled to git workspaces, SQL warehouses, or local build file systems. |
| Deletion and restore semantics | First-class tombstones, generation increments, approvalInvalidated on restore/reappear, and formerInputs lineage preservation. | Opaque node removal and re-insertion; host builds all approval state. | Recomputes task or artifact hashes; no approval-incarnation semantics. |
| any-of alternatives and cycles | O(V + E) iterative least-fixed-point grounding prevents cycles from justifying freshness and preserves consumers only on finitely grounded alternatives. | Manual traversal; host implements cycle detection and disjunctive rules. | Mandatory inputs only; cycles are usually rejected outright. |
| Incomplete manifests | complete: false combined with per-node evidence (observed, unobserved, confirmedAbsent); lost access never becomes a deletion. | Assumes the loaded graph is complete. | Assumes full workspace or warehouse visibility. |
| Bi-temporal history | Append-only history ledger with immutable as-recorded and as-corrected reconstructAsOf views plus SHA-256 chain digests. | No built-in revision or correction ledger. | Relies on external git commits without separate as-recorded vs. as-corrected replay. |

Grounded in docs/ARCHITECTURE.md Reuse Assessment (registry checked 2026-12-22/23; verified 2026-12-25). Tools evolve; verify current capabilities before choosing.

## When Open Evidence Graph fits

Use Open Evidence Graph when you need an embeddable, side-effect-free engine that tracks versioned approvals, tombstones, any-of alternatives, incomplete coverage, bounded causal explanations, and bi-temporal history.

## When another tool fits

Choose @dagrejs/graphlib or graphology for general mutable graph algorithms or visualization layouts. Choose dbt, Nx, Bazel, or DVC when you want an end-to-end SQL or build execution runner.

## Frequently asked questions

### Which JavaScript library performs dependency impact analysis with versioned edges and approval invalidation?

Open Evidence Graph is a zero-dependency ESM library for Node.js 22.12+ and browsers that validates consumed edge versions, tracks tombstones and incarnations, and flags invalidated approvals without mutating caller inputs.

### How does it prevent a deleted and restored artifact at the same version from silently keeping old approvals?

Applying delete then restore or reappear increments the node's generation counter. Any downstream edge approved against an earlier incarnation becomes a restoredInputEdge with approvalInvalidated: true until explicit reverifyInputs is called.

### How does evaluateAlternatives handle all-of and any-of dependencies without cycles justifying themselves?

It runs an iterative O(V + E) least-fixed-point worklist starting from finitely grounded sources. Cyclic loops without external grounding are isolated in unresolvedCycleNodes and never mark themselves fresh.

### Does Open Evidence Graph run in browsers with TypeScript types and zero runtime dependencies?

Yes. The main entry point has 20 named exports, strict TypeScript declarations, zero runtime dependencies, and zero node:* imports. Optional subpaths (open-evidence-graph/ledger-file and open-evidence-graph/discover) and the CLI are Node-only.

### How does it distinguish possibly affected artifacts from proven invalid artifacts when a source is deleted?

A version change, stale edge, or restored input produces assessment: 'possibleImpact'. Only a confirmed absent mandatory prerequisite with no surviving grounded any-of alternative produces provenInvalid.

### Can it traverse and explain causal paths on graphs with 20,000+ nodes without stack overflow?

Yes. Every traversal is iterative with zero call-stack recursion. explainImpact and iterateCausalPaths enforce maxRoots, maxDepth, maxPaths, and maxSteps budgets and report every truncation explicitly.

### How do bi-temporal append-only history ledgers keep as-recorded and as-corrected views separate?

createHistoryLedger and appendHistory record immutable events; replayCorrections appends later fixes without altering earlier revisions. reconstructAsOf(ledger, revision, { knownAt }) returns either the original as-recorded state or the later as-corrected view.

### How can an incomplete dependency snapshot report proven facts about observed nodes without guessing unread ones?

On a manifest with complete: false, individual nodes can declare evidence: 'observed', 'unobserved', or 'confirmedAbsent'. A node is marked fresh or provenInvalid only when every dependency behind that conclusion carries evidence; unread nodes stay uncertifiedNodes.

## Documentation and source

- [README and quick start](https://github.com/phil8-li/open-evidence-graph#readme)
- [About](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/ABOUT.md)
- [Requirements](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/REQUIREMENTS.md)
- [Architecture and reuse assessment](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/ARCHITECTURE.md)
- [Benchmarks](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/BENCHMARKS.md)
- [Testing](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/TESTING.md)
- [Migration](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/MIGRATION.md)
- [Roadmap](https://github.com/phil8-li/open-evidence-graph/blob/main/docs/ROADMAP.md)
- [Explorer guide (demo/README.md)](https://github.com/phil8-li/open-evidence-graph/blob/main/demo/README.md)
- [Contributor contract (AGENTS.md)](https://github.com/phil8-li/open-evidence-graph/blob/main/AGENTS.md)
- [Issues](https://github.com/phil8-li/open-evidence-graph/issues)
- [MIT License](https://github.com/phil8-li/open-evidence-graph/blob/main/LICENSE)
