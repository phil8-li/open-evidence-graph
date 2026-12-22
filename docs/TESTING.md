# Verification

Run these commands in a disposable clean clone with Node.js 22.12+ and 24. No installation is needed to test the core.

~~~sh
npm test
node example.mjs
npm pack --dry-run
npm pack
~~~

Install the tarball in an empty ESM project. Copy the package-name import example from README.md to smoke.mjs. Run node smoke.mjs from there. Confirm that it runs without the source checkout. Verify declarations with a strict NodeNext TypeScript consumer. Inspect packed files for unintended data, absolute paths and private imports.

## Acceptance case

A changed dataset feeds two plots and one shared report. Return each node once and provide one traceable cause. A disconnected appendix remains outside the observed impact set. A cycle must terminate.

## Negative test requirements

- Reject cross-scope nodes and changes, stale from versions, unknown endpoints and duplicate node, input or change IDs.
- Changed roots have null predecessors. No-op changes do not propagate. A converging path must return the child once.
- Terminate on cycles and walk a 20,000-node chain without recursion. Preserve a valid shortest witness under ties.
- Return complete=false unchanged for partial input. An empty affected list on partial data proves nothing about missing nodes. Never mutate source records.

## Before a release

Replay previous examples. Compare expected JSON outputs and errors, including unknown states. Test frozen input and repeated calls. Report operating system, Node version and test count. Mark untested environments explicitly. Run at least one independent oracle or property test for each new algorithm. Include one minimized regression for every bug found.
