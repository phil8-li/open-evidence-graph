# Workspace discovery and folder comparison (`open-evidence-graph/discover`, EG-20, EG-22, EG-23)

Optional Node-only entry point (`discover.js` / `discover.d.ts`). The core package (`index.js` and `src/`) stays browser-safe with zero `node:*` imports.

**Scope:** Reads Markdown, `package.json`, and Makefiles. Every other file (Word, Excel, PDF, HTML, images, CSV, source code, non-text files, and symlinks) is listed in `unread` rather than parsed. Dot-folders (such as `.git` and `.github`) and `node_modules` are skipped silently.

## `discoverGraph(dir, options?)`

`discoverGraph(dir, options?)` scans `dir` read-only (no writes, no watchers, no child processes, no network, no symlink traversal) and returns a deeply frozen discovery result:

- `graph`: a `versioned` (`inputs`) snapshot (`scope: 'workspace'`, `complete: false` by default) containing **explicit** relationships only. Pass it to `planReview` or `validateSnapshot` (not `evaluateAlternatives`, which takes `groups`). Node IDs are POSIX paths relative to `dir`, sorted by code unit. Versions are SHA-256 hex digests of raw file bytes. Every declared edge sets `consumedVersion` to the target's current version (assumed consistent before a proposed change).
- `explicitEdges`: `{ from, to, kind, line }[]` matching the edges in `graph`. `from` is the dependency (input) and `to` is the consumer (if `a.md` links to `b.md`, the edge is `{ from: 'b.md', to: 'a.md' }`).
- `inferredEdges`: `{ from, to, kind, line }[]` holding heuristic relationships. They are **never** placed in `graph` automatically, so calling `validateSnapshot(discovery.graph, changes)` never treats a guess as a confirmed dependency. When the same `(from, to)` pair is both explicit and inferred, explicit wins. Self-edges are dropped.
- `unresolved`: `{ file, line, kind }[]` for missing targets (`missing-target`), paths escaping `dir` including `file://` URLs (`outside-root`), invalid URI encodings (`invalid-target`), malformed `package.json` (`invalid-json`), or unsupported syntax (`unsupported-syntax`, such as bare spaces in Markdown destinations, unclosed fences or HTML comments, Make suffix rules, includes, shell assignments `!=`/`$(shell ...)`, and variable/function expansions in targets, prerequisites, or recipes except automatic variables and shell-escaped `$$`, globs, or wildcard `exports`). Stat, open, and read failures are listed as `unreadable` at line 1 of the relative file or directory (`.` for the root). A missing or non-directory root remains an invalid path. Missing targets are recorded here rather than as dangling graph edges so they do not fabricate `provenInvalid`.
- `unread`: `{ file, kind }[]` sorted by code unit, listing every scanned entry whose content no parser read:
  - `'unsupported-format'`: any format without a parser (CSV, HTML, Word/Excel/ODF, PDF, notebooks, images, source code, etc.). The file is still hashed so links *to* it resolve, but nothing proves what it depends on.
  - `'not-text'`: a Markdown file, `package.json`, or Makefile whose bytes cannot be decoded as valid UTF-8 or UTF-16 text (strict fatal decoding plus whole-buffer NUL check; invalid bytes are never silently replaced).
  - `'symlink'`: a symbolic link encountered during the walk. Symlinks are never followed and do not become graph nodes.
- `truncated`: `{ files, bytes }` indicating whether `maxFiles` (default `10000`) or `maxFileBytes` (default `5242880`) was reached.

### Strict completeness

Pass `{ assumeComplete: true }` (or `--assume-complete` in `checklist`) only when the caller asserts that no dependency exists outside the scanned directory **and** that no dependency is hidden inside skipped dot-folders/`node_modules`, inside fenced code blocks, or in prose filenames containing spaces. Truncation, unresolved references, **or any `unread` entry** (even a single image, CSV, binary file, or symlink) keeps `graph.complete` false. Only an untruncated scan with zero `unresolved` entries and zero `unread` entries becomes `complete: true` under `{ assumeComplete: true }`.

### Text decoding (UTF-8, UTF-16, and BOM)

File hashes (`node.version`) are always computed from raw bytes on disk. Before parsing Markdown, `package.json`, or Makefiles, bytes are decoded in order:

1. UTF-8 BOM (`EF BB BF`) — BOM stripped and decoded with fatal UTF-8 validation so line-1 fences, link definitions, or JSON parse cleanly.
2. UTF-16 BOM (`FF FE` little-endian or `FE FF` big-endian) — decoded with fatal UTF-16 validation.
3. UTF-16 without a BOM — detected for even-length buffers with NUL bytes on one byte parity only (>30% of that parity).
4. Plain UTF-8 (fatal UTF-8 validation plus whole-buffer NUL check; invalid UTF-8 sequences are never replaced).
5. Otherwise listed in `unread` as `'not-text'` and not parsed.

## Classification

| Source | Explicit (in `graph`) | Inferred (in `inferredEdges` only) |
| --- | --- | --- |
| Markdown (`.md`, `.markdown`, `.mdx`, `.mkd`) | Inline links (including links nested in labels), defined reference links (full, collapsed, shortcut), images, `[[path]]`, unique `[[name]]` | Ambiguous `[[name]]` (each candidate), existing file paths in prose (including Unicode filenames), YAML front-matter links (`markdown-frontmatter`), HTML `<a href>`, `<img src>`, and `<source srcset>` links, or non-link code spans |
| `package.json` | `main`, `module`, `types`, `typings`, `bin`, `browser`, `style`, literal `exports` and `imports` paths (`.` / `./` resolves to `index.js` or reports `missing-target`; implicit `index.js` added when no `main` exists and `index.js` is present), `file:` / `link:` / `workspace:` and workspace-member dependencies on scanned packages | Existing file tokens in `scripts` |
| `Makefile` (`GNUmakefile`, `makefile`, `*.mk`) | Literal `target: prereq` rules (`make-prerequisite`; non-file targets become virtual nodes `Makefile#target` versioned by their rule text), plus `make-rule` edges from the Makefile to each file its recipes build | Existing file tokens in recipes |

Markdown is scanned one line at a time with bounded iterative parsing (deep nesting and long lines stay bounded and never overflow the call stack). Fenced code blocks opened inside list items track their opening indent and close cleanly; unclosed fences and unclosed `<!--` HTML comments are reported as `unsupported-syntax` at their opening line. An unfinished label, bare-space destination, or split reference definition outside code is reported once per opening line as `unsupported-syntax`. Local `file://` URLs are reported as `outside-root`, and missing HTML `href`/`src`/`srcset` targets are reported in `unresolved`. Discovery never joins lines to create a link. Same-line links and inferred filename mentions remain available, including for saved confirmations.

Make suffix rules (such as `.c.o:`), shell assignments (`!=` or `$(shell ...)`, including inside `ifeq`/`ifneq` conditionals), variable, function, or wildcard expansions in recipe lines (`$(VAR)`, `$(shell ...)`, `*`, `?`, excluding automatic variables like `$@`, `$<`, `$*`, `$?` and shell-escaped `$$`), and unmatched variable/expansion lines (such as `$(eval ...)`) are reported once per line as `unsupported-syntax`. A Makefile rule targeting the Makefile itself is reported rather than linked to itself.

Fenced code blocks, HTML comments, code-span link syntax, escaped links, external HTTP(S) URLs, `mailto:`, and pure `#anchor` references are ignored. Dot-directories (`.git`, `.github`, etc.) and `node_modules` are skipped silently so repository metadata never blocks every scan.

## Confirming or rejecting inferred edges

`confirmInferredEdges(discovery, { confirm?, reject? })` returns a new frozen discovery result without mutating its inputs:

- Pairs in `confirm` move from `inferredEdges` into `graph` and `explicitEdges`.
- Pairs in `reject` are discarded from `inferredEdges`.
- `unread` is validated, read once, and copied through. If an older saved result (`SavedDiscoveryResult`) omits `unread`, the returned object also omits `unread` rather than inventing an empty list. A result claiming `graph.complete: true` beside truncation, unresolved references, or unread entries throws `invalid options`.
- There is no bulk "confirm all" flag. A pair that is not currently inferred, is duplicated, or appears in both lists throws `invalid options`.

## Comparing two folders (`compareDirectories` & `compare` CLI, EG-22)

`compareDirectories(oldDir, newDir, options?)` scans two versions of a folder read-only, compares scanned files by SHA-256, and returns a frozen `DirectoryComparisonResult`:

- `changed`: `{ id, oldVersion, newVersion }[]` — files present in both folders with different content.
- `added`: `string[]` — files only in `newDir`.
- `removed`: `string[]` — files only in `oldDir`. The review plan treats removed files as `loseVisibility` (lost access), **never** as confirmed deletions.
- `possiblyMoved`: `{ from, to, version }[]` — removed/added pairs sharing the same SHA-256 content.
- `notCompared`: `string[]` — paths that one or both scans encountered but could not read or hash (over `maxFileBytes`, unreadable, or symlinked in one or both folders). Their content may differ, so an empty `changed` list proves nothing about them.
- `unchangedDerived`: `string[]` — items on the review plan (in review order) whose bytes stayed identical between `oldDir` and `newDir` even though an input changed or disappeared (possibly out of date).
- `plan`: the `ReviewPlan` computed against `oldDir`'s graph (`complete` is always `false`). Links present only in `newDir` are supplied as `inferredEdges` so they request confirmation.
- `unread`: deduplicated union of unread entries from both scans.
- `discovery`: `{ old, new }`, each holding `{ truncated, unresolved, unread }`.

Options: `{ maxFiles?, maxFileBytes?, confirmations? }`. Passing `assumeComplete` is rejected with `invalid options` — a folder comparison never assumes complete coverage. `compareDirectories` is exported only from `'open-evidence-graph/discover'` (never from browser-safe `'open-evidence-graph'`).

## CLI usage

```sh
open-evidence-graph compare ./v1 ./v2
open-evidence-graph compare ./v1 ./v2 --confirmations ./decisions.json --json

open-evidence-graph checklist ./docs --changed intro.md
open-evidence-graph checklist ./docs --changed intro.md --confirmations ./decisions.json
open-evidence-graph checklist ./docs --changed intro.md --assume-complete --json
open-evidence-graph --help
```

- `checklist` accepts repeated `--changed`, `--changed=value`, relative paths with `./`, and paths resolving inside the scanned folder.
- Both `--changes` and `--confirmations` accept JSON files with a UTF-8 BOM.
- Items reachable only through unconfirmed inferred edges are labeled `needs confirmation` (`needsConfirmation: true` in JSON).
- Both `checklist` and `compare` print unread files (`Not read, so not checked: ...`, naming up to 5 files in text and omitting files already listed as changed, removed, not compared, or on the checklist; pass `--json` for the complete `discovery.unread` / `unread` list), note that dot-folders and `node_modules` are skipped when no other unread files remain, and print scan warnings whenever truncation or unresolved references occur.
- See [docs/REAL-FILES.md](REAL-FILES.md) for the verified 30-file real-world corpus audit.
