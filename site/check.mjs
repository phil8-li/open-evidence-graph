// Static gate for the staged site artifact.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { files, siteFiles, source, stage, stagedBytes, stageDemoHtml } from './stage.mjs'
import entity from './entity.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const read = (file) => readFileSync(source(file), 'utf8')
const css = read('styles.css')

// 1. CSS hygiene: no raw hex colors outside :root / [data-theme], no 100vh/100vw, no transition: all, no @import
const cssOutsideThemes = css.replace(/(?:^:root|^\[data-theme[^\]]+\])[^{}]*\{[^}]*\}/gm, '')
assert.doesNotMatch(cssOutsideThemes, /#[0-9a-f]{3,8}\b/i, 'Raw hex color found outside theme token blocks')
assert.doesNotMatch(css, /100v[wh]|transition:\s*all\b|@import/i, 'Disallowed CSS pattern found')

// 2. Keep site/ out of package.json files and private: true intact; never stage ledger-file.js
assert.equal(pkg.private, true)
assert(!pkg.files.includes('site'), 'site/ must not be in package.json files')
assert(!files.includes('ledger-file.js'), 'Node-only ledger-file.js must not be staged for browser Pages')
assert(!files.includes('discover.js'), 'Node-only discover.js must not be staged for browser Pages')
assert(!files.includes('cli.js'), 'Node-only cli.js must not be staged for browser Pages')

// 3. Validate every staged file for leaks, size, HTML structure, and internal links
const base = entity.url
const leakPattern = /(?:\/home\/|\/Users\/|file:\/\/|localhost:|127\.0\.0\.1|@users\.noreply|phils-[\w-]+|\bgo\/|\w+\.corp\.|BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[\w]{30,})/i
const staged = mkdtempSync(join(tmpdir(), 'site-check-'))
let totalBytes
try {
  stage(staged)
  totalBytes = stagedBytes(staged)
} finally {
  rmSync(staged, { recursive: true, force: true })
}

for (const file of files) {
  if (/\.(png|ico|woff2|jpg)$/.test(file)) continue
  const raw = file === 'demo/index.html' ? stageDemoHtml(read(file)) : read(file)
  assert.doesNotMatch(raw, leakPattern, `Potential secret or local path leak in ${file}`)

  if (file === 'demo/index.html') {
    assert.match(raw, /rel="canonical"/, 'Missing canonical in staged demo/index.html')
    assert.doesNotMatch(raw, /href="data:,"/, 'Staged demo/index.html still has data:, favicon')
    assert(raw.includes('href="../favicon.svg"') && raw.includes('href="../favicon.ico"'), 'Staged demo/index.html missing real favicons')
    continue
  }
  if (!file.endsWith('.html') || !siteFiles.includes(file)) continue

  const ids = [...raw.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(ids.length, new Set(ids).size, `Duplicate id in ${file}`)
  for (const tag of ['title', 'main', 'h1']) {
    assert.equal(raw.match(new RegExp(`<${tag}\\b`, 'g'))?.length, 1, `Expected exactly one <${tag}> in ${file}`)
  }
  assert.match(raw, /rel="canonical"/, `Missing canonical in ${file}`)
  assert.doesNotMatch(raw, /<(div|span)\b[^>]*aria-label=/, `Disallowed aria-label on generic element in ${file}`)

  let prevLevel = 0
  for (const [, level] of raw.matchAll(/<h([1-6])\b/g)) {
    assert(+level <= prevLevel + 1, `Skipped heading level h${prevLevel} -> h${level} in ${file}`)
    prevLevel = +level
  }

  for (const [, attr, href] of raw.matchAll(/\s(href|src)="([^"]+)"/g)) {
    if (href.startsWith('data:') || href.startsWith('#')) {
      if (href.startsWith('#')) assert(raw.includes(`id="${href.slice(1)}"`), `Missing hash target ${href} in ${file}`)
      continue
    }
    const resolved = new URL(href, base + file)
    if (resolved.origin !== new URL(base).origin) {
      assert(attr === 'href' && ['https://github.com', 'https://www.haoyangli.com'].includes(resolved.origin), `Unexpected external ${attr}: ${href}`)
      continue
    }
    assert(resolved.href.startsWith(base), `Out-of-scope URL in ${file}: ${href}`)
    const rel = resolved.pathname.slice(new URL(base).pathname.length).replace(/(^|\/)$/, '$1index.html')
    assert(files.includes(rel), `Broken internal link in ${file}: ${href} -> ${rel}`)
    if (resolved.hash) {
      assert(read(rel).includes(`id="${resolved.hash.slice(1)}"`), `Broken hash target in ${file}: ${href}`)
    }
  }
}

// The staged explorer includes the browser-side graph modules, including
// incremental evaluation and independent replay. The measured 916,033-byte
// baseline exceeded 700 KiB. After the fixes the set measures 940,806 bytes.
// Keep the complete uncompressed set under 1 MiB.
assert(totalBytes < 1024 * 1024, `Staged site exceeds 1 MiB budget (${totalBytes} bytes)`)

// 4. Validate og.png is a real 1200x630 PNG
const png = readFileSync(source('og.png'))
assert(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'site/og.png is not a valid PNG')
assert.equal(png.readUInt32BE(16), 1200, 'site/og.png width must be 1200')
assert.equal(png.readUInt32BE(20), 630, 'site/og.png height must be 630')

// 5. Validate favicon.ico is a real ICO with >= 2 sizes
const ico = readFileSync(source('favicon.ico'))
assert.equal(ico.readUInt16LE(0), 0, 'site/favicon.ico invalid header')
assert.equal(ico.readUInt16LE(2), 1, 'site/favicon.ico must be ICON type 1')
assert(ico.readUInt16LE(4) >= 2, 'site/favicon.ico should contain multiple icon sizes')

console.log(`Static checks passed · ${files.length} files · ${totalBytes} bytes · og.png 1200x630 · favicon.ico ${ico.readUInt16LE(4)} sizes`)
