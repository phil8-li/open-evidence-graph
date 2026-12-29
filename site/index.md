# Open Evidence Graph

> Open Evidence Graph by Phil Li (Haoyang Li, phil8-li) is an open-source, MIT-licensed, zero-dependency JavaScript and TypeScript library for Node.js 22.12+ and browsers that traces which derived artifacts need review when versioned inputs change, are deleted, or return.

- **Version:** 0.4.0 (`"private": true`, unreleased on `main` — not published to npm; install via GitHub checkout or local tarball)
- **Author:** [Phil Li (Haoyang Li)](https://www.haoyangli.com)
- **Source repository:** https://github.com/phil8-li/open-evidence-graph
- **Planned GitHub Pages canonical URL:** https://phil8-li.github.io/open-evidence-graph/ *(pending GitHub Pages enablement)*
- **Interactive demo:** [Evidence Graph Explorer](https://phil8-li.github.io/open-evidence-graph/demo/) (also runnable locally via `node demo/serve.mjs`)
- **Comparison and FAQ:** [Compare approaches](https://phil8-li.github.io/open-evidence-graph/compare/index.md)
- **LLM index:** [llms.txt](https://phil8-li.github.io/open-evidence-graph/llms.txt) · [llms-full.txt](https://phil8-li.github.io/open-evidence-graph/llms-full.txt)

## Trace derived artifact impact without false clearance

For data pipeline engineers, build engineers, and audit system builders tracking approvals, deletions, and dependency lineage across versioned artifacts.

The suite contains **335 tests**. Verified facts (2026-12-29): **0 runtime dependencies**, **20,000-node iterative traversal** (54.42 ms cold `impact` benchmark), **21 browser-safe core exports (20 functions and one limits object)**, and **6 optional Node-only `ledger-file` exports**.

## Core capabilities

1. **Possible impact vs. proven invalidity:** A version change, stale edge, or restored input reports `possibleImpact`; only a confirmed absent prerequisite with no surviving grounded alternative reports `provenInvalid`.
2. **Deletions, tombstones, and incarnations:** Restoring or reappearing a deleted source at the same version increments `generation` and marks downstream edges `restoredInputEdge` (`approvalInvalidated: true`) until explicit `reverifyInputs`. `regainVisibility` after lost access keeps the incarnation.
3. **Restored derived-node lineage preservation:** Tombstones store `formerInputs` / `formerGroups`. Restoring a derived node to another version or via `reappear` marks `lineage: 'unresolved'` until `rewireInputs`.
4. **Least-fixed-point `all-of` / `any-of` grounding:** Iterative O(V + E) worklist algorithm prevents cycles from self-justifying freshness (`unresolvedCycleNodes`) and preserves consumers only on completely observed, finitely grounded alternatives.
5. **Per-node evidence on incomplete manifests:** Mixes `evidence: 'confirmedAbsent'`, `evidence: 'unobserved'`, and `evidence: 'observed'` inside one `complete: false` snapshot without guessing unread parts.
6. **Append-only bi-temporal history ledgers + optional Node file adapter:** `reconstructAsOf(ledger, revision, { knownAt })` keeps immutable *as-recorded* answers beside *as-corrected* views; `strictApprovals: true` prevents version reversions (`1 -> 2 -> 1`) from reinstating approvals; `open-evidence-graph/ledger-file` adds binary-framed `EGLF` local persistence with `fsync`, canonical-path locking, and torn-tail recovery.

## Install from source (not on npm)

Not published to npm (package.json sets private: true; version 0.4.0 is unreleased on main). Clone from GitHub, pack a local tarball, and install it in an ESM project.

```sh
git clone https://github.com/phil8-li/open-evidence-graph.git
cd open-evidence-graph
npm test
node example.mjs

# Install into another ESM project via local tarball:
npm pack
npm install /absolute/path/to/open-evidence-graph-0.4.0.tgz

# Launch the interactive explorer in a separate terminal (runs until stopped):
node demo/serve.mjs
```

## Minimal working example

```js
import { applyChanges, reverifyInputs, validateSnapshot } from 'open-evidence-graph'

const approved = (id, inputs = []) => ({
  scope: 'demo', id, version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
let snapshot = { scope: 'demo', complete: true, nodes: [approved('data'), approved('plot', ['data'])] }
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'delete', from: '1' }])
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'restore', to: '1' }])
console.log(validateSnapshot(snapshot).affected[0].approvalInvalidated) // true (even at version '1')
snapshot = reverifyInputs(snapshot, { id: 'plot' })
console.log(validateSnapshot(snapshot).affected) // []
```

## Compatibility matrix (verified 2026-12-29)

| Surface | Support status | Verification source |
| --- | --- | --- |
| Node.js 22.12.0, 22.x, 24.x (Ubuntu Linux) | Verified | CI workflow (.github/workflows/ci.yml) with strict TypeScript ~5.8.0 NodeNext exactOptionalPropertyTypes |
| Node.js 24.x (macOS arm64) | Verified locally | npm test passed on 2026-12-25; 2k/5k and 4k/10k host-scale benchmarks on Node 24.22.3 |
| Browsers: Chromium, Firefox, WebKit (core . and demo/) | Verified on Linux | Browser CI workflow (.github/workflows/browsers.yml) with Playwright 1.53.0 and axe-core 4.10.3; zero node:* imports enforced |
| open-evidence-graph/ledger-file | Node.js local POSIX filesystem only | Excluded from browser bundle; uses fsync, canonical-path lock file, and POSIX 0o600 permissions |
| Windows | Untested in CI | Not in .github/workflows/ci.yml; POSIX lock and 0o600 permission caveats documented |

## Maturity and limitations

**Maturity (2026-12-29):** Version 0.4.0 (unreleased and untagged on main; v0.1.0 tagged; EG-01 to EG-16 plus 0.4 long-lived host hardening implemented; private: true, not published to npm).

- Does not watch files, fetch remote inputs, execute builds, or authorize actions — pure JSON-in/JSON-out evidence computation.
- Standard snapshot shape (inputs: string[]) does not persist edge approvals across calls; use versioned or alternatives shapes when approvals must persist.
- Without strictApprovals: true, an applied version reversion (1 -> 2 -> 1) clears the stale edge because only the latest version is stored per edge; opt into strictApprovals: true to keep reversions lapsed until reverifyInputs.
- Ungrounded cyclic feedback loops stay flagged as unresolvedCycle in evaluateAlternatives even with zero changes.
- open-evidence-graph/ledger-file targets local POSIX filesystems only (not NFS/SMB/FUSE, not disks that lie about fsync, not multi-host writers; whole-record truncation at an exact frame boundary requires external sequence and headHash checks).
- verifyHistoryLedger reads every revision against an independent replay (one pass over the events plus the distance from each correction back to its target); run it on load or audit and use computeLedgerDigest with expectedHead and expectedDigest for fast reload integrity checks.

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
