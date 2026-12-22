# Open Evidence Graph — engineering handoff

**State:** reference core and synthetic tests included. No production readiness claim. Read [requirements](REQUIREMENTS.md), [architecture](ARCHITECTURE.md), [testing](TESTING.md) and [roadmap](ROADMAP.md).

**Reproduce first:** run npm test and node example.mjs. Inspect [index.js](../index.js), [types](../index.d.ts) and [tests](../index.test.js). Compare with this scenario:

A changed dataset feeds two plots and one shared report. Return each node once and provide one traceable cause. A disconnected appendix remains outside the observed impact set. A cycle must terminate.

**First assignment: EG-05 — Versioned edges**

Add a separate snapshot validator for consumed input versions. Explain stale edges before propagating proposed changes.

A report built against input A1 when the snapshot already contains A2 must be flagged even without a change list. Distinguish stale from unknown version.

Before coding, write down one ambiguous case and the expected behavior. Add a failing regression, implement the smallest compatible interface and test from a real packed consumer. Deliver a branch with the original and updated results, documented API, failure modes, migration notes and the next unresolved ticket. Do not require any outside context or claim that planned work is implemented.
