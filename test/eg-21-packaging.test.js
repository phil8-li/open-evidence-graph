// EG-21: Tarball packaging, packed-doc links, README onboarding example, and OG asset checks.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function withPackedTarball(fn) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-21-pack-'))
  try {
    execFileSync('npm', ['pack', '--pack-destination', work], { cwd: ROOT_DIR, stdio: 'pipe' })
    const tgz = fs.readdirSync(work).find((name) => name.endsWith('.tgz'))
    assert.ok(tgz, 'npm pack must produce a .tgz tarball')
    const tarball = path.join(work, tgz)
    const entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
    return fn({ work, tarball, entries })
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

function listMarkdownFiles(dir) {
  const out = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    const abs = rel === '' ? dir : path.join(dir, rel)
    for (const name of fs.readdirSync(abs).sort()) {
      const childRel = rel === '' ? name : `${rel}/${name}`
      const st = fs.lstatSync(path.join(abs, name))
      if (st.isDirectory()) stack.push(childRel)
      else if (st.isFile() && name.endsWith('.md')) out.push(childRel)
    }
  }
  return out.sort()
}

function extractFirstFence(markdown, lang) {
  const re = new RegExp(`(?:~~~|\`\`\`)${lang}\\r?\\n([\\s\\S]*?)\\r?\\n(?:~~~|\`\`\`)`)
  const match = markdown.match(re)
  return match ? { code: match[1], index: match.index } : null
}

test('EG-21: tarball includes required files, excludes docs/HANDOFF.md and site/, and stays private with zero deps', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.private, true)
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0)

  withPackedTarball(({ entries }) => {
    const set = new Set(entries)
    assert.equal(set.has('package/docs/HANDOFF.md'), false, 'docs/HANDOFF.md must be excluded from tarball')
    assert.equal(
      entries.some((e) => e.startsWith('package/site/')),
      false,
      'site/ must be excluded from tarball',
    )
    for (const required of [
      'package/package.json',
      'package/README.md',
      'package/LICENSE',
      'package/CHANGELOG.md',
      'package/index.js',
      'package/index.d.ts',
      'package/cli.js',
      'package/discover.js',
      'package/discover.d.ts',
      'package/ledger-file.js',
      'package/ledger-file.d.ts',
      'package/src/checklist.js',
      'package/src/incremental-lfp.js',
      'package/src/incremental.js',
      'package/src/review-order.js',
      'package/src/verify-ledger.js',
      'package/docs/ABOUT.md',
      'package/docs/ARCHITECTURE.md',
      'package/docs/BENCHMARKS.md',
      'package/docs/DISCOVERY.md',
      'package/docs/INCREMENTAL.md',
      'package/docs/MIGRATION.md',
      'package/docs/REQUIREMENTS.md',
      'package/docs/REVIEW.md',
      'package/docs/ROADMAP.md',
      'package/docs/TESTING.md',
    ]) {
      assert.equal(set.has(required), true, `missing required packed file: ${required}`)
    }
  })
})

test('EG-21: every relative Markdown link inside the unpacked tarball resolves to a packed file', () => {
  withPackedTarball(({ work, tarball }) => {
    const unpack = path.join(work, 'unpack')
    fs.mkdirSync(unpack)
    execFileSync('tar', ['-xzf', tarball, '-C', unpack])
    const pkgDir = path.join(unpack, 'package')
    const mdFiles = listMarkdownFiles(pkgDir)
    assert.ok(mdFiles.length >= 10)

    const broken = []
    for (const rel of mdFiles) {
      const text = fs.readFileSync(path.join(pkgDir, rel), 'utf8')
      let inFence = false
      let inComment = false
      for (const [idx, line] of text.split(/\r?\n/).entries()) {
        if (!inComment && /^\s*(?:~~~|```)/.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        let clean = line
        if (inComment) {
          const end = clean.indexOf('-->')
          if (end === -1) continue
          clean = clean.slice(end + 3)
          inComment = false
        }
        clean = clean.replace(/<!--[\s\S]*?-->/g, ' ')
        const openComment = clean.indexOf('<!--')
        if (openComment !== -1) {
          clean = clean.slice(0, openComment)
          inComment = true
        }
        clean = clean.replace(/`[^`]*`/g, ' ')
        for (const match of clean.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
          const raw = match[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '')
          if (raw.length === 0 || /^(?:https?:|mailto:|#)/i.test(raw)) continue
          const target = decodeURIComponent(raw.split('#')[0].split('?')[0])
          if (target.length === 0) continue
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target))
          if (resolved.startsWith('..') || !fs.existsSync(path.join(pkgDir, resolved))) {
            broken.push(`${rel}:${idx + 1} -> ${raw}`)
          }
        }
      }
    }
    assert.deepEqual(broken, [])
  })
})

test('EG-21: README separates demo/serve.mjs, warns about string deps before examples, and literal first example runs in an empty dir', () => {
  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8')
  const firstSh = extractFirstFence(readme, 'sh')
  assert.ok(firstSh !== null)
  assert.equal(firstSh.code.includes('demo/serve.mjs'), false, 'sequential setup block must not run demo/serve.mjs')

  const firstJs = extractFirstFence(readme, 'js')
  assert.ok(firstJs !== null)
  const warningIdx = readme.indexOf('inputs: string[]')
  assert.ok(warningIdx !== -1 && warningIdx < firstJs.index, 'string-dependency approval warning must precede the first JS example')

  withPackedTarball(({ work, tarball }) => {
    const emptyDir = path.join(work, 'empty-consumer')
    const modDir = path.join(emptyDir, 'node_modules', 'open-evidence-graph')
    fs.mkdirSync(path.join(emptyDir, 'node_modules'), { recursive: true })
    execFileSync('tar', ['-xzf', tarball, '-C', emptyDir])
    fs.renameSync(path.join(emptyDir, 'package'), modDir)
    fs.writeFileSync(path.join(emptyDir, 'package.json'), '{"name":"readme-check","private":true,"type":"module"}\n')

    const packedReadme = fs.readFileSync(path.join(modDir, 'README.md'), 'utf8')
    const packedFirstJs = extractFirstFence(packedReadme, 'js')
    assert.ok(packedFirstJs !== null)
    const entry = path.join(emptyDir, 'example.mjs')
    fs.writeFileSync(entry, `${packedFirstJs.code}\n`, 'utf8')

    const stdout = execFileSync(process.execPath, [entry], { cwd: emptyDir, encoding: 'utf8' })
    assert.match(stdout, /^mustCheck: summary\.md — reverify$/m)
    assert.match(stdout, /^mustCheck: memo\.md \(needs confirmation\) — confirmInput$/m)
    assert.match(stdout, /^afterUpstream: handbook\.md — none$/m)
  })
})

test('EG-21: scripts/render-og.mjs exists and site/og.png is a valid 1200x630 PNG', () => {
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'scripts', 'render-og.mjs')), true)
  const png = fs.readFileSync(path.join(ROOT_DIR, 'site', 'og.png'))
  assert.ok(png.length >= 24 && png.subarray(0, 8).equals(PNG_MAGIC))
  assert.equal(png.readUInt32BE(16), 1200)
  assert.equal(png.readUInt32BE(20), 630)
})

test('packed README CLI runs in an empty directory', () => {
  withPackedTarball(({ work, tarball }) => {
    const cwd = path.join(work, 'empty')
    fs.mkdirSync(cwd)
    execFileSync('tar', ['-xzf', tarball, '-C', work])
    const readme = fs.readFileSync(path.join(work, 'package', 'README.md'), 'utf8')
    const block = [...readme.matchAll(/~~~sh\n([\s\S]*?)\n~~~/g)].find(m => m[1].includes('checklist '))
    const env = { ...process.env, npm_config_offline: 'true' }
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd, env })
    const stdout = execFileSync('sh', ['-ec', block[1]], { cwd, env, encoding: 'utf8' })
    assert.match(stdout, /mustCheck: "summary.md"/)
  })
})

test('site counts match the main entry', async () => {
  const api = Object.values(await import('../index.js'))
  const html = fs.readFileSync(path.join(ROOT_DIR, 'site/index.html'), 'utf8')
  assert.ok(html.includes(`${api.filter(v => typeof v === 'function').length} functions`))
  assert.ok(html.includes('mutable handle'))
  const { facts } = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'site/entity.json'), 'utf8'))
  for (const file of ['README.md', 'docs/TESTING.md', 'docs/REQUIREMENTS.md', 'site/index.html',
    'site/index.md', 'site/llms.txt', 'site/llms-full.txt', 'site/og.svg']) {
    assert.ok(fs.readFileSync(path.join(ROOT_DIR, file), 'utf8').includes(`${facts.tests} tests`), file)
  }
})

test('verification cost includes correction distances', () => {
  const doc = fs.readFileSync(path.join(ROOT_DIR, 'docs/ARCHITECTURE.md'), 'utf8')
  assert.ok(!doc.includes('verifyHistoryLedger` at `O(R^2)'))
})

test('preview renderer keeps the sandbox enabled', () => {
  const script = fs.readFileSync(path.join(ROOT_DIR, 'scripts/render-og.mjs'), 'utf8')
  assert.ok(!script.includes('--no-sandbox'))
})

test('site budget records its measured baseline', () => {
  const script = fs.readFileSync(path.join(ROOT_DIR, 'site/check.mjs'), 'utf8')
  assert.ok(script.includes('916,033') && script.includes('700 KiB'))
})

test('site budget counts staged bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-budget-'))
  try {
    execFileSync(process.execPath, ['site/stage.mjs', dir], { cwd: ROOT_DIR })
    const files = fs.readdirSync(dir, { recursive: true }).map(file => fs.statSync(path.join(dir, file))).filter(s => s.isFile())
    const bytes = files.reduce((sum, file) => sum + file.size, 0)
    const output = execFileSync(process.execPath, ['site/check.mjs'], { cwd: ROOT_DIR, encoding: 'utf8' })
    assert.equal(Number(output.match(/(\d+) bytes/)[1]), bytes)
    const { stagedBytes } = await import('../site/stage.mjs')
    let expected = bytes
    for (const file of ['demo/index.html', 'index.md', 'og.png', 'demo/app.js']) {
      for (const extra of ['x', 'é', 'a'.repeat(1024)]) {
        fs.appendFileSync(path.join(dir, file), extra)
        expected += Buffer.byteLength(extra)
        assert.equal(stagedBytes(dir), expected)
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
