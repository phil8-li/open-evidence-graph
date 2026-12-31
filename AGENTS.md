# Contributor contract

Read docs/HANDOFF.md, docs/REQUIREMENTS.md and docs/ARCHITECTURE.md first. Inspect git status, index.js, index.d.ts, index.test.js and test/. Reproduce the example before changing a public interface. Start at the first open ticket in docs/ROADMAP.md unless another ticket is assigned.

Work from this repository alone. Use only synthetic or permissively licensed public, redistributable inputs (with recorded source, license, and upstream license text). Never require sibling source, private credentials, external services or production logs. No automatic publishing, user permissions, data collection, analytics or model calls. The core (`index.js`, `src/`) has zero runtime dependencies; keep it that way unless an explicit design review documents the tradeoff. `demo/` has no build step and no network access. After a change in `demo/`, also run `scripts/browser-check.mjs` (see docs/TESTING.md).

For each change reproduce a failing case first. Preserve old tests: `index.test.js` has not changed since 0.1, and a test file for a finished ticket is only ever added to. The exceptions, assertions that pinned a defect, are listed in docs/MIGRATION.md. Update code, declarations, installed consumer example, failure tests and docs together. Follow docs/TESTING.md. Report exact commands, results, remaining limitations and next ticket. Do not mark untested requirements complete. Preserve MIT and attribution, including `demo/NOTICE.md`. Use a review branch. Do not merge, tag or publish a release on your own.

Invariants that every change must keep:

- A 0.1-shaped call to `impact`, `validateSnapshot`, `explainImpact`, or `iterateCausalPaths` returns a result deep-equal to 0.1. New result fields appear only in lifecycle-aware calls. `evaluateAlternatives` is the documented 0.4 defect-fix exception (causal witnesses ignore disturbed edges in satisfied `any-of` groups, and reverse-ordered unresolved cycles seed cycle members first; see `docs/MIGRATION.md`).
- Inputs are read once and never mutated. Results share no structure with inputs.
- Error messages are fixed strings. They never contain caller ids, versions, scopes or keys.
- No recursion over graph depth. No enumeration without a budget. Every truncation is reported.
- An incomplete manifest certifies nothing and proves nothing, except what follows from nodes that carry their own `evidence`. Lost access is never a deletion.
- A restored or reappeared input never reinstates an approval. Only `reverifyInputs` does.
- A node that comes back is never a source by default. Its dependencies are the recorded ones, or `lineage: 'unresolved'` until `rewireInputs`. Never infer either from an id.
- A history ledger is append-only. An as-recorded answer never changes.
- The explorer's edited copy is a preview. It never changes a session or a ledger, is never stored, and leaves the page only through Export, marked as an edited copy.
