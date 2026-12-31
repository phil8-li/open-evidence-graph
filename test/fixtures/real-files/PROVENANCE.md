# Real-File Corpus Provenance

Total files: **30** | Total size: **187,439 bytes** (183.0 KiB)

All files under `files/` are either generated locally with real desktop/CLI programs from generic synthetic hydrology content (CC0-1.0; note `#4` also carries MIT-licensed `python-docx` template parts) or fetched unmodified from pinned commits of permissively licensed public repositories (MIT / Apache-2.0). Verbatim upstream license texts (with full copyright lines) and notices are stored under `licenses/`. Every file (including compressed XML members inside `.docx`, `.xlsx`, `.odt`, `.ods`) passed a zero-leak hygiene scan for personal names, local home-directory paths, local file URIs, private emails, and private product names.

| # | Path | Format | Bytes | Source | License | Program |
| --- | --- | --- | ---: | --- | --- | --- |
| 1 | `files/river/readings.csv` | `csv` | 162 | local-generated | CC0-1.0 | sqlite3 3.54.0 2026-04-09 12:25:13 8fa8248e303219400c646a885e36dfc52eae33d83f4412e3f369b2be5373aapl (64-bit) |
| 2 | `files/river/readings-table.html` | `html` | 284 | local-generated | CC0-1.0 | sqlite3 3.54.0 2026-04-09 12:25:13 8fa8248e303219400c646a885e36dfc52eae33d83f4412e3f369b2be5373aapl (64-bit) |
| 3 | `files/river/readings.xlsx` | `xlsx` | 5,494 | local-generated | CC0-1.0 | openpyxl (openpyxl: 3.1.5 python-docx: 1.2.0) |
| 4 | `files/river/method.docx` | `docx` | 37,006 | local-generated | CC0-1.0 (content); MIT (python-docx template parts; [`licenses/LICENSE-python-docx-MIT.txt`](licenses/LICENSE-python-docx-MIT.txt)) | python-docx (openpyxl: 3.1.5 python-docx: 1.2.0) |
| 5 | `files/river/method.md` | `md` | 380 | local-generated | CC0-1.0 | UTF-8 text (exported from river/method.docx content) |
| 6 | `files/river/summary.md` | `md` | 455 | local-generated | CC0-1.0 | UTF-8 text |
| 7 | `files/river/briefing.md` | `md` | 346 | local-generated | CC0-1.0 | UTF-8 text |
| 8 | `files/river/briefing.docx` | `docx` | 3,788 | local-generated | CC0-1.0 | macOS textutil (Darwin 27.3.0) |
| 9 | `files/river/briefing.odt` | `odt` | 2,887 | local-generated | CC0-1.0 | macOS textutil (Darwin 27.3.0) |
| 10 | `files/river/briefing.rtf` | `rtf` | 3,071 | local-generated | CC0-1.0 | macOS textutil (Darwin 27.3.0) |
| 11 | `files/river/briefing.pdf` | `pdf` | 27,012 | local-generated | CC0-1.0 | Google Chrome 160.0.8195.45 |
| 12 | `files/river/briefing-scan.pdf` | `pdf` | 33,375 | local-generated | CC0-1.0 | Google Chrome 160.0.8195.45 + macOS sips (Darwin 27.3.0) |
| 13 | `files/river/chart.png` | `png` | 10,995 | local-generated | CC0-1.0 | Google Chrome 160.0.8195.45 |
| 14 | `files/river/sites.md` | `md` | 285 | local-generated | CC0-1.0 | UTF-8 text (CRLF) |
| 15 | `files/river/Makefile` | `makefile` | 268 | local-generated | CC0-1.0 | GNU Make 3.81 |
| 16 | `files/river/totals.csv` | `csv` | 69 | local-generated | CC0-1.0 | GNU Make 3.81 |
| 17 | `files/river-v2/readings.csv` | `csv` | 162 | local-generated | CC0-1.0 | sqlite3 3.54.0 2026-04-09 12:25:13 8fa8248e303219400c646a885e36dfc52eae33d83f4412e3f369b2be5373aapl (64-bit) |
| 18 | `files/river-v2/field-note.md` | `md` | 235 | local-generated | CC0-1.0 | UTF-8 text |
| 19 | `files/notebook/analysis.ipynb` | `ipynb` | 12,492 | local-generated | CC0-1.0 | nbformat 5.11.1 + nbconvert 7.18.0 + ipykernel + matplotlib 3.11.2 |
| 20 | `files/notebook/analysis.md` | `md` | 708 | local-generated | CC0-1.0 | nbconvert 7.18.0 (MarkdownExporter) |
| 21 | `files/notebook/analysis_files/analysis_1_1.png` | `png` | 8,035 | local-generated | CC0-1.0 | matplotlib 3.11.2 via nbconvert 7.18.0 |
| 22 | `files/web/saved-page.html` | `html` | 409 | local-generated | CC0-1.0 | Google Chrome 160.0.8195.45 |
| 23 | `files/windows/notes.md` | `md` | 268 | local-generated | CC0-1.0 | macOS textutil (Darwin 27.3.0) |
| 24 | `files/odf/readings.ods` | `ods` | 2,092 | local-generated | CC0-1.0 | odfpy 1.4.1 |
| 25 | `files/public/word.docx` | `docx` | 11,949 | [python-openxml/python-docx](https://github.com/python-openxml/python-docx/blob/e45454602b53e8e572b179ccf1c91093ec9f4ed7/tests/test_files/blk-inner-content.docx) | MIT ([`licenses/LICENSE-python-docx-MIT.txt`](licenses/LICENSE-python-docx-MIT.txt)) | Microsoft Office Word 16.0000 (recorded in docProps/app.xml) |
| 26 | `files/public/excel.xlsx` | `xlsx` | 7,143 | [apache/tika](https://github.com/apache/tika/blob/547ce4af36acac6006c4112351d575ead0a45595/tika-parsers/tika-parsers-standard/tika-parsers-standard-modules/tika-parser-microsoft-module/src/test/resources/test-documents/testEXCEL_supSub.xlsx) | Apache-2.0 ([`licenses/LICENSE-apache-tika-Apache-2.0.txt`](licenses/LICENSE-apache-tika-Apache-2.0.txt), [`licenses/NOTICE-apache-tika.txt`](licenses/NOTICE-apache-tika.txt)) | Microsoft Macintosh Excel (recorded in docProps/app.xml) |
| 27 | `files/public/libreoffice.odt` | `odt` | 9,936 | [apache/tika](https://github.com/apache/tika/blob/547ce4af36acac6006c4112351d575ead0a45595/tika-parsers/tika-parsers-standard/tika-parsers-standard-modules/tika-parser-miscoffice-module/src/test/resources/test-documents/testODTEmbedded.odt) | Apache-2.0 ([`licenses/LICENSE-apache-tika-Apache-2.0.txt`](licenses/LICENSE-apache-tika-Apache-2.0.txt), [`licenses/NOTICE-apache-tika.txt`](licenses/NOTICE-apache-tika.txt)) | LibreOffice 5.2.5.1 (recorded in meta.xml) |
| 28 | `files/public/make/Makefile` | `makefile` | 4,650 | [DaveGamble/cJSON](https://github.com/DaveGamble/cJSON/blob/6d9f2443ab071f86e5d9b43025a40929ec41c46c/Makefile) | MIT ([`licenses/LICENSE-cJSON-MIT.txt`](licenses/LICENSE-cJSON-MIT.txt)) | Public project Makefile (cJSON 1.7.19) |
| 29 | `files/public/readme/README.md` | `md` | 1,730 | [sveltejs/svelte](https://github.com/sveltejs/svelte/blob/5c1f91766d0f00846ca87cd2f9a7373efee69607/README.md) | MIT ([`licenses/LICENSE-svelte-MIT.txt`](licenses/LICENSE-svelte-MIT.txt)) | Public project README (Svelte) |
| 30 | `files/public/pkg/package.json` | `json` | 1,753 | [chalk/chalk](https://github.com/chalk/chalk/blob/96a79b9fd859b1d0b9e2d2a6ea53803262f22a7f/package.json) | MIT ([`licenses/LICENSE-chalk-MIT.txt`](licenses/LICENSE-chalk-MIT.txt)) | Public project package.json (Chalk 6.0.1) |

## Attribution and verbatim upstream licenses

- `files/river/method.docx`: synthetic hydrology content is CC0-1.0; embedded `python-docx` default template parts (e.g. `docProps/thumbnail.jpeg`) are MIT (`python-openxml/python-docx`, commit `e45454602b53e8e572b179ccf1c91093ec9f4ed7`). Verbatim license: `licenses/LICENSE-python-docx-MIT.txt`.
- `files/public/word.docx`: from `python-openxml/python-docx` (MIT), commit `e45454602b53e8e572b179ccf1c91093ec9f4ed7`, unmodified. Verbatim license: `licenses/LICENSE-python-docx-MIT.txt`.
- `files/public/excel.xlsx`: from `apache/tika` (Apache-2.0), commit `547ce4af36acac6006c4112351d575ead0a45595`, unmodified. Verbatim license & notice: `licenses/LICENSE-apache-tika-Apache-2.0.txt`, `licenses/NOTICE-apache-tika.txt`.
- `files/public/libreoffice.odt`: from `apache/tika` (Apache-2.0), commit `547ce4af36acac6006c4112351d575ead0a45595`, unmodified. Verbatim license & notice: `licenses/LICENSE-apache-tika-Apache-2.0.txt`, `licenses/NOTICE-apache-tika.txt`.
- `files/public/make/Makefile`: from `DaveGamble/cJSON` (MIT), commit `6d9f2443ab071f86e5d9b43025a40929ec41c46c`, unmodified. Verbatim license: `licenses/LICENSE-cJSON-MIT.txt`.
- `files/public/readme/README.md`: from `sveltejs/svelte` (MIT), commit `5c1f91766d0f00846ca87cd2f9a7373efee69607`, unmodified. Verbatim license: `licenses/LICENSE-svelte-MIT.txt`.
- `files/public/pkg/package.json`: from `chalk/chalk` (MIT), commit `96a79b9fd859b1d0b9e2d2a6ea53803262f22a7f`, unmodified. Verbatim license: `licenses/LICENSE-chalk-MIT.txt`.

## Notes on specific fixtures

- `files/river/briefing.odt` (`#9`), `files/river/briefing.rtf` (`#10`), and `files/river/briefing.pdf` (`#11`) carry the external hyperlink `https://example.org/river/summary.md` (not a local link to `summary.md`).
