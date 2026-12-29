# Workspace discovery (`open-evidence-graph/discover`, EG-20)

Optional Node-only entry point (`discover.js` / `discover.d.ts`). The core package (`index.js` and `src/`) stays browser-safe with zero `node:*` imports.

## What it does

`discoverGraph(dir, options?)` scans `dir` read-only (no writes, no watchers, no child processes, no network, no symlink traversal) and returns a deeply frozen discovery result:

- `graph`: a `versioned` snapshot (`scope: 'workspace'`, `complete: false` by default) containing **explicit** relationships only. Node IDs are POSIX paths relative to `dir`, sorted by code unit. Versions are SHA-256 hex digests of raw file bytes. Every declared edge sets `consumedVersion` to the target's current version (assumed consistent before a proposed change).
- `explicitEdges`: `{ from, to, kind, line }[]` matching the edges in `graph`. `from` is the dependency (input) and `to` is the consumer (if `a.md` links to `b.md`, the edge is `{ from: 'b.md', to: 'a.md' }`).
- `inferredEdges`: `{ from, to, kind, line }[]` holding heuristic relationships. They are **never** placed in `graph` automatically, so calling `validateSnapshot(discovery.graph, changes)` never treats a guess as a confirmed dependency. When the same `(from, to)` pair is both explicit and inferred, explicit wins. Self-edges are dropped.
- `unresolved`: `{ file, line, kind }[]` for missing targets, paths escaping `dir`, invalid URI encodings, malformed `package.json`, or unsupported syntax (such as Make variables, pattern rules, includes, globs, or wildcard `exports`). Stat, open and read failures are listed as `unreadable` at line 1 of the relative file or directory (`.` for the root). A missing or non-directory root remains an invalid path. Missing targets are recorded here rather than as dangling graph edges so they do not fabricate `provenInvalid`.
- `truncated`: `{ files, bytes }` indicating whether `maxFiles` (default `10000`) or `maxFileBytes` (default `5242880`) was reached.

Pass `{ assumeComplete: true }` only when the caller asserts that no dependency exists outside the scanned directory. Truncation or unresolved references always keep `graph.complete` false. The CLI reports scan limits and unresolved counts in text and includes `discovery.truncated` and `discovery.unresolved` in JSON when either issue occurs.

## Classification

| Source | Explicit (in `graph`) | Inferred (in `inferredEdges` only) |
| --- | --- | --- |
| Markdown (`.md`, `.markdown`, `.mdx`, `.mkd`) | Inline links, defined reference links (full, collapsed, shortcut), images, `[[path]]`, unique `[[name]]` | Ambiguous `[[name]]` (each candidate), existing file paths in prose, YAML front matter, or non-link code spans |
| `package.json` | `main`, `module`, `types`, `typings`, `bin`, literal `exports` paths, `file:` / `link:` / `workspace:` and workspace-member dependencies on scanned packages | Existing file tokens in `scripts` |
| `Makefile` (`GNUmakefile`, `makefile`, `*.mk`) | Literal `target: prereq` rules (non-file targets become virtual nodes `Makefile#target` versioned by their rule text) | Existing file tokens in recipes |

Markdown is scanned one line at a time. An unfinished label, link destination or reference definition outside code is listed as `unsupported-syntax` on its opening line. Discovery never joins lines to create a link. Same-line links and inferred filename mentions remain available, including for saved confirmations.

Fenced code blocks, HTML comments, code-span link syntax, escaped links, external URLs, `mailto:`, and pure `#anchor` references are ignored. Dot-directories and `node_modules` are skipped. Files containing NUL bytes are hashed so image links resolve, but are never parsed as text.

## Confirming or rejecting inferred edges

`confirmInferredEdges(discovery, { confirm?, reject? })` returns a new frozen discovery result without mutating its inputs:

- Pairs in `confirm` move from `inferredEdges` into `graph` and `explicitEdges`.
- Pairs in `reject` are discarded from `inferredEdges`.
- There is no bulk "confirm all" flag. A pair that is not currently inferred, is duplicated, or appears in both lists throws `invalid options`.

## CLI usage

Once combined with the `open-evidence-graph` CLI (`checklist`), pass a directory directly:

```sh
open-evidence-graph checklist ./docs --changed intro.md
open-evidence-graph checklist ./docs --changed intro.md --confirmations ./decisions.json
open-evidence-graph checklist ./docs --changed intro.md --assume-complete --json
```

Items reachable only through unconfirmed inferred edges are labeled `needs confirmation` (`needsConfirmation: true` in JSON). The `--confirmations` file is a JSON object with optional `confirm` and `reject` arrays of `{ "from", "to" }` pairs.
