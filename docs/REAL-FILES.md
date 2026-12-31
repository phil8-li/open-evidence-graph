# Real-file corpus audit (EG-24)

Thirty real files across ten formats verify that `open-evidence-graph/discover` and the CLI (`checklist` and `compare`) extract links accurately from supported formats and report every unreadable or unsupported file honestly instead of issuing false certificates.

- **Corpus:** 30 files (`187,439` bytes total) under [`test/fixtures/real-files/files/`](https://github.com/phil8-li/open-evidence-graph/tree/main/test/fixtures/real-files/files), pinned by SHA-256 in [`manifest.json`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/fixtures/real-files/manifest.json) and verified by [`test/eg-24-real-files.test.js`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/eg-24-real-files.test.js).
- **Provenance and licenses:** 24 locally generated files (`CC0-1.0`; file #4's `python-docx` template parts carry MIT) and 6 unmodified public third-party files (`MIT` and `Apache-2.0`, full license and `NOTICE` texts committed under [`test/fixtures/real-files/licenses/`](https://github.com/phil8-li/open-evidence-graph/tree/main/test/fixtures/real-files/licenses)). Full provenance notes: [`PROVENANCE.md`](https://github.com/phil8-li/open-evidence-graph/blob/main/test/fixtures/real-files/PROVENANCE.md).
- **Privacy scan:** 0 local paths, `file:` URLs, or personal identifiers across 133 inspected raw and unpacked parts (ZIP/OOXML/ODF members, PDF streams, PNG metadata, and notebook outputs, searched as Latin-1 and UTF-16).

## Summary: before vs. after EG-22..24

| Verdict | Before (EG-20 baseline) | After (EG-22..24) | Files after |
| --- | ---: | ---: | --- |
| `right` | 6 | **9** | 5, 6, 7, 14, 15, 18, 20, 23, 30 |
| `honest` | 2 | **21** | 1, 2, 3, 4, 8, 9, 10, 11, 12, 13, 16, 17, 19, 21, 22, 24, 25, 26, 27, 28, 29 |
| `wrong` | 22 | **0** | none |
| of those, `wrong and certain` | 22 | **0** | none |

How verdicts are defined:

- **`right`:** the scanner reads the file and extracts or reports every link expressed in its format.
- **`honest`:** the scanner cannot read the file (or cannot evaluate dynamic syntax) and explicitly reports the gap while keeping `graph.complete` false and certifying nothing.
- **`wrong`:** a real dependency is missed, or an incomplete scan certifies files as clear without warning.

Clarity of CLI text output across the 30 files improved from **1 yes / 12 partly / 17 no** to **14 yes / 16 partly / 0 no**. Running `checklist --changed <file> --assume-complete` across all 30 files in the whole corpus yields `complete: false` and `0` certified items for 30 of 30; running `compare` on 60 edit/remove pairs yields 0 certified items and never invents a deletion; `compare --assume-complete` is refused with exit 2 for 30 of 30.

## 30-file before/after verdict table

| # | File | Source | License | Program | Before | After | Verified behavior after EG-22..24 |
| ---: | --- | --- | --- | --- | --- | --- | --- |
| 1 | `river/readings.csv` | local-generated | CC0-1.0 | `sqlite3` 3.54.0 (`-csv -header`) | wrong | **honest** | Traces `totals.csv` and downstream files; certifies nothing; CSV listed in `unread` (`unsupported-format`). |
| 2 | `river/readings-table.html` | local-generated | CC0-1.0 | `sqlite3` 3.54.0 (`-html -header`) | wrong | **honest** | Listed in `unread` (`unsupported-format`); blocks `complete: true` (full list in `--json`). |
| 3 | `river/readings.xlsx` | local-generated | CC0-1.0 | `openpyxl` 3.1.5 | wrong | **honest** | Contains cell hyperlink to `readings.csv`; listed in `unread` (`unsupported-format`), never certified. |
| 4 | `river/method.docx` | local-generated | CC0-1.0 / MIT | `python-docx` 1.2.0 | wrong | **honest** | Contains OOXML hyperlink to `readings.csv`; listed in `unread` (`unsupported-format`), never certified. |
| 5 | `river/method.md` | local-generated | CC0-1.0 | UTF-8 Markdown | right | **right** | No local links; changing it reaches `summary.md`, `briefing.md`, and UTF-16 `windows/notes.md`. |
| 6 | `river/summary.md` | local-generated | CC0-1.0 | UTF-8 Markdown | right | **right** | All three links found (`totals.csv`, `method.md`, `chart.png`); changing it reaches `briefing.md`. |
| 7 | `river/briefing.md` | local-generated | CC0-1.0 | UTF-8 Markdown | right | **right** | Inline link (`summary.md`) and wikilink (`method.md`) found; zero-dependent run prints non-proof warning. |
| 8 | `river/briefing.docx` | local-generated | CC0-1.0 | macOS `textutil` | wrong | **honest** | Named as not read (`unsupported-format`) in CLI text and `--json`. |
| 9 | `river/briefing.odt` | local-generated | CC0-1.0 | macOS `textutil` | wrong | **honest** | Named as not read (`unsupported-format`) in CLI text and `--json`. |
| 10 | `river/briefing.rtf` | local-generated | CC0-1.0 | macOS `textutil` | wrong | **honest** | Named as not read (`unsupported-format`) in CLI text and `--json`. |
| 11 | `river/briefing.pdf` | local-generated | CC0-1.0 | Chrome 160 (`--print-to-pdf`) | wrong | **honest** | Named as not read (`unsupported-format`) in CLI text and `--json`. |
| 12 | `river/briefing-scan.pdf` | local-generated | CC0-1.0 | Chrome 160 + `sips` | wrong | **honest** | Image-only PDF; named as not read (`unsupported-format`) in CLI text and `--json`. |
| 13 | `river/chart.png` | local-generated | CC0-1.0 | Chrome 160 (`--screenshot`) | wrong | **honest** | Hashed so `summary.md`'s image link resolves; listed in `unread` (`unsupported-format`), `summary.md` uncertified. |
| 14 | `river/sites.md` | local-generated | CC0-1.0 | UTF-8 Markdown (CRLF) | right | **right** | Unrelated document with zero links; never listed when any other corpus file changes. |
| 15 | `river/Makefile` | local-generated | CC0-1.0 | GNU Make 3.81 | wrong | **right** | Explicit `make-prerequisite` (`readings.csv -> totals.csv`) and `make-rule` (`Makefile -> totals.csv`); changing `Makefile` now flags `totals.csv` and downstream items. |
| 16 | `river/totals.csv` | local-generated | CC0-1.0 | GNU Make 3.81 output | wrong | **honest** | `mustCheck` when `readings.csv` or `Makefile` changes; CSV listed in `unread` (`unsupported-format`). |
| 17 | `river-v2/readings.csv` | local-generated | CC0-1.0 | `sqlite3` 3.54.0 (updated row) | wrong | **honest** | Single changed source in `compare`; prompts confirmation on `field-note.md`; CSV listed in `unread`. |
| 18 | `river-v2/field-note.md` | local-generated | CC0-1.0 | UTF-8 Markdown | right | **right** | Mentions `readings.csv` in prose only; produces `inferredEdges` (`markdown-prose`) with `needsConfirmation: true`. |
| 19 | `notebook/analysis.ipynb` | local-generated | CC0-1.0 | `nbformat` 5.11 + `nbconvert` 7.18 | wrong | **honest** | Executed notebook reading `../river/readings.csv`; named as not read (`unsupported-format`). |
| 20 | `notebook/analysis.md` | local-generated | CC0-1.0 | `nbconvert` 7.18 (`MarkdownExporter`) | right | **right** | Explicit image link to `analysis_1_1.png`; inline code-span guess to `../river/readings.csv`. |
| 21 | `notebook/analysis_files/analysis_1_1.png` | local-generated | CC0-1.0 | `matplotlib` 3.11 via `nbconvert` | wrong | **honest** | Reader `analysis.md` found; PNG named as not read (`unsupported-format`). |
| 22 | `web/saved-page.html` | local-generated | CC0-1.0 | Chrome 160 (`--dump-dom`) | wrong | **honest** | Contains `<a href>` / `<img src>` to `river/`; listed in `unread` (`unsupported-format`), never certified. |
| 23 | `windows/notes.md` | local-generated | CC0-1.0 | macOS `textutil` (UTF-16LE BOM) | wrong | **right** | Decoded as UTF-16 while hashing raw bytes; explicit edge `river/method.md -> windows/notes.md` found (alone: `outside-root`). |
| 24 | `odf/readings.ods` | local-generated | CC0-1.0 | `odfpy` 1.4.1 | wrong | **honest** | Contains hyperlink to `../river/readings.csv`; named as not read (`unsupported-format`). |
| 25 | `public/word.docx` | `python-openxml/python-docx` | MIT | Microsoft Office Word 16 | wrong | **honest** | Genuine Word `.docx`; named as not read (`unsupported-format`). |
| 26 | `public/excel.xlsx` | `apache/tika` | Apache-2.0 | Microsoft Macintosh Excel | wrong | **honest** | Genuine Excel `.xlsx`; named as not read (`unsupported-format`). |
| 27 | `public/libreoffice.odt` | `apache/tika` | Apache-2.0 | LibreOffice 5.2.5.1 | wrong | **honest** | Genuine LibreOffice `.odt`; named as not read (`unsupported-format`). |
| 28 | `public/make/Makefile` | `DaveGamble/cJSON` | MIT | Public Makefile (cJSON 1.7.19) | honest | **honest** | Literal targets extracted; 39 dynamic/suffix/variable/recipe-expansion lines reported as `unsupported-syntax`. |
| 29 | `public/readme/README.md` | `sveltejs/svelte` | MIT | Public README (Svelte) | honest | **honest** | 6 of 6 missing local targets reported, including HTML `<img src>` and `<source srcset>` (before: 4). |
| 30 | `public/pkg/package.json` | `chalk/chalk` | MIT | Public `package.json` (Chalk 6.0.1) | wrong | **right** | Reads `exports` and `imports`; with targets present finds all 5 edges (3 from `imports`; before: 2 edges, certified). |

## Known boundaries outside the corpus

The scanner stays strictly read-only and single-pass, so these boundaries remain documented rather than guessed:

- **Unsupported file formats** (Word, Excel, ODF, PDF, HTML, notebooks, images, CSV, source code) are hashed and reported in `unread` rather than parsed; a change inside them is detected by hash, but links originating inside them require manual review.
- **Make dynamic variables, wildcards, and shell expansions:** Make shell assignments (`!=`, `$(shell ...)`, including in `ifeq`/`ifneq` conditionals) and variable, function, or wildcard expansions in targets, prerequisites, or recipe lines (`$(SRC)`, `$(shell ...)`, `*`, `?`, excluding automatic variables like `$@`/`$<`/`$*`/`$?` and shell-escaped `$$`) are not resolved into edges; they are reported as `unsupported-syntax` so they block `graph.complete` and prevent false certificates.
- **Unscanned boundaries (`--assume-complete` assumptions):** dot-folders (`.git`, `.github`) and `node_modules` are skipped without scanning; file reads inside fenced code blocks, space-containing filenames in prose without link syntax, and shell-escaped `$$VAR` environment references in Make recipes are not resolved into edges (links pointing to a directory path rather than a file are reported as `missing-target`). Passing `--assume-complete` asserts that none of these boundaries hide a dependency.
