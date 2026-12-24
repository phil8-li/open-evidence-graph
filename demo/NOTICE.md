# Third-party notices for the explorer demo

The demo under `demo/` has no runtime dependencies and loads nothing from a
network. It vendors a small number of files from two MIT-licensed projects.
Everything else in `demo/` is original to this repository and covered by the
repository [LICENSE](../LICENSE) (MIT).

## Open Design System

- Source: <https://github.com/phil8-li/open-design-system>
- Commit: `513b37a83d7027ed445c5850f870db1f85711694`
- License: MIT, Copyright (c) 2026 Haoyang Li
- License text: [`styles/vendor/LICENSE-open-design-system.txt`](styles/vendor/LICENSE-open-design-system.txt)

Files copied unmodified from the upstream `css/` directory:

| Vendored file | Upstream file | Use |
| --- | --- | --- |
| `styles/vendor/palette.css` | `css/palette.css` | Base colour rungs and semantic colour roles (light and dark). |
| `styles/vendor/tokens.css` | `css/tokens.css` | Component tokens: colour aliases, radius, spacing, type, icon sizes, elevation, motion. |

Not vendored: `base.css`, `interactions.css`, the chat and mobile style sheets,
the Tailwind bridge, fonts, scripts and React components. `fonts.css` is not
used, so the demo renders with the system font stack named in `tokens.css` and
ships no font files. `styles/app.css` is original to this repository and reads
only token names from the two vendored files.

## Open Icon Library

- Source: <https://github.com/phil8-li/open-icon-library>
- Commit: `8e547416868d021670768634d8f8152872330df0`
- License: MIT, Copyright (c) 2026 Haoyang Li
- License text: [`icons/LICENSE-open-icon-library.txt`](icons/LICENSE-open-icon-library.txt)

`icons/sprite.svg` holds 26 `<symbol>` elements copied unmodified from the
upstream `sprite.svg`. Each one is marked `"source": "authored"` in the
upstream `icons.json`, which means it is an original drawing under the
library's MIT license. No Lucide-derived (ISC) or Feather-derived glyph is
included, so no further notice applies.

Vendored symbols (`icon-<name>`):

`arrow-right`, `check`, `chevron-left`, `chevron-right`, `circle-alert`,
`circle-check`, `circle-x`, `eye`, `file-code-2`, `file-x-2`, `flag`,
`folder-open`, `git-branch`, `git-fork`, `layers-3`, `list-checks`,
`loader-circle`, `moon`, `plus`, `refresh-cw`, `rotate-ccw`, `search`,
`sliders-horizontal`, `trash-2`, `triangle-alert`, `x`.

Two further symbols in the same file, `icon-status-unknown` (a dashed circle
with a bar) and `icon-eye-off` (a closed eye), are original to this repository
and are not part of Open Icon Library.

`index.html` carries an inline copy of the same 28 symbols, so that an icon
renders in the same frame as the element that uses it. The copy is under the
same licences as `icons/sprite.svg`.

## How to check this list

- `grep -o 'id="icon-[a-z0-9-]*"' demo/icons/sprite.svg` lists every symbol in the sprite.
- The two vendored style sheets are byte-identical to the upstream files at the commit above.
- `test/eg-11-demo.test.js` fails if the sprite gains a symbol that is missing from this file, or if the inline copy in `index.html` differs from the sprite.
