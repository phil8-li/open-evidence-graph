# Delivery sequence

Reference baseline: EG-01 through EG-04. See [requirements](REQUIREMENTS.md) for acceptance details.

1. **EG-05 | Versioned edges** (open). Add a separate snapshot validator for consumed input versions. Explain stale edges before propagating proposed changes.

2. **EG-06 | Independent alternatives** (open). Specify all-of and any-of edge groups in a new API. Define behavior of unresolved cycles before implementing.

3. **EG-07 | Bounded explanations** (open). Offer an optional causal path iterator with root, depth and output budgets.

Keep milestones independently reviewable. A release requires a clean packed consumer, test matrix, upstream license review and human approval. A later milestone must not silently change the previous contract.
