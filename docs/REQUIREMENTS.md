# Product requirements

## Users and acceptance story

Data teams refresh reports after a dataset update. Build engineers identify downstream outputs affected by a changed source while preserving an explanation for each affected item.

A changed dataset feeds two plots and one shared report. Return each node once and provide one traceable cause. A disconnected appendix remains outside the observed impact set. A cycle must terminate.

## Reference behavior

- **EG-01** Reject cross-scope nodes and changes, stale from versions, unknown endpoints and duplicate node, input or change IDs.

- **EG-02** Changed roots have null predecessors. No-op changes do not propagate. A converging path must return the child once.

- **EG-03** Terminate on cycles and walk a 20,000-node chain without recursion. Preserve a valid shortest witness under ties.

- **EG-04** Return complete=false unchanged for partial input. An empty affected list on partial data proves nothing about missing nodes. Never mutate source records.

## Open deliverables

### EG-05 | Versioned edges

Add a separate snapshot validator for consumed input versions. Explain stale edges before propagating proposed changes.

Acceptance test — A report built against input A1 when the snapshot already contains A2 must be flagged even without a change list. Distinguish stale from unknown version.

### EG-06 | Independent alternatives

Specify all-of and any-of edge groups in a new API. Define behavior of unresolved cycles before implementing.

Acceptance test — A second fresh alternative may preserve a derived item. Missing coverage must not count as a fresh alternative. Compare small acyclic graphs with a brute-force oracle.

### EG-07 | Bounded explanations

Offer an optional causal path iterator with root, depth and output budgets.

Acceptance test — A diamond yields two distinct witnesses when requested. Stop deterministically on cycles and expose truncation explicitly. Never silently report a partial list as exhaustive.

## Non-functional requirements

- Deterministic output for the same ordered JSON inputs. Reject invalid boundaries before returning results. Never change caller data.
- Core code must work offline in an unrelated Node project. No shell, server or framework should be needed to consume the API.
- Distinguish incomplete evidence from a verified success. No output authorizes a real-world action.
- Keep documented public contracts compatible. Specify migration behavior and old fixtures before introducing incompatible schema changes.
- Publish benchmark input sizes, runtime, environment, memory observations and limitations before making performance claims.
