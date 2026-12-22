# Architecture

## Contract

[Declarations](../index.d.ts) describe input and output fields. The pure entry point is [index.js](../index.js). Start with [the runnable consumer](../example.mjs).

impact(graph, changes) validates a single scoped snapshot and change preconditions. It reverses the input edges and does iterative multi-source breadth-first traversal. Each affected node has one shortest predecessor via, with null for changed roots. Ties follow change order then node declaration order. Follow via backwards to reconstruct one cause.

Expected O(nodes + edges + changes) time and space. All dependencies are mandatory. Cycles are allowed. Transitive reachability signals possible impact only. Input versions belong to one trusted snapshot. Missing nodes are rejected even in partial graphs. Deletions and independent edge versions are out of scope.

## Reuse assessment

Graphlib (https://github.com/dagrejs/graphlib) and dependency-graph (https://github.com/jriecken/dependency-graph) already support general graph operations. Prefer those for layout or ordering. This small adapter focuses on scoped revision checks, multi-source witnesses and explicit unknown coverage. Reconsider a separate release if those semantics are unnecessary.

## Trust boundary

Accept plain JSON from a caller that has authorized the input and chosen its revision. Never resolve network locations or assume an ID is proof of access. Scope equality is an integrity check only. The host owns permissions, persistence, evidence collection, human decisions and redaction. Keep source text and identifiers out of errors. Fail the whole call on invalid input. New adapters must live behind optional entry points and pass the core tests without their dependencies.
