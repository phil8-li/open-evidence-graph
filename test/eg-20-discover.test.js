// EG-20: Optional Node-only workspace discovery (`open-evidence-graph/discover`).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { confirmInferredEdges, discoverGraph } from '../discover.js'
import { planReview, validateSnapshot } from '../index.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PATH = path.join(ROOT_DIR, 'cli.js')

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-20-discover-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function writeFiles(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

function snapshotTree(root) {
  const out = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    const abs = rel === '' ? root : path.join(root, rel)
    const names = fs.readdirSync(abs).sort()
    for (const name of names) {
      const childRel = rel === '' ? name : `${rel}/${name}`
      const childAbs = path.join(abs, name)
      const st = fs.lstatSync(childAbs)
      if (st.isDirectory()) {
        out.push(`D:${childRel}`)
        stack.push(childRel)
      } else if (st.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(childAbs)).digest('hex')
        out.push(`F:${childRel}:${st.size}:${hash}`)
      }
    }
  }
  return out.sort()
}

function edgePairs(edges) {
  return edges.map((e) => `${e.from} -> ${e.to}`)
}

function makeReadOnceProxy(obj) {
  const read = new Set()
  return new Proxy(obj, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(target, prop)) {
        assert.equal(read.has(prop), false, `property "${prop}" read more than once`)
        read.add(prop)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

test('EG-20: markdown explicit links, references, images, wikilinks, and ignored constructs', () => {
  withTempDir((dir) => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    writeFiles(dir, {
      'index.md': [
        '---',
        'title: Travel Guide',
        'source: notes/frontmatter-ref.md',
        '---',
        'See [inline](./intro.md#top?v=1) and [encoded](my%20file.md "Title").',
        'Ref [full][R1], [collapsed][], and [shortcut].',
        'Image ![map](img/map.png) and nested [![icon](img/icon.png)](nested.md).',
        'Bracketed [[1]](bracketed.md) and wiki [[unique]], [[notes/path-target|Alias]], [[notes/sub#sec]].',
        'Ambiguous wiki [[dup]] should be inferred.',
        'Footnote ref[^1] and escaped \\[escaped](ignored.md).',
        'External [web](https://example.com/intro.md), [mail](mailto:user@example.com), [anchor](#sec).',
        'Inline code `[fake](ignored.md)` and path span `notes/code-span.md`.',
        'Prose mention of notes/prose-ref.md. Also mention intro.md (explicit wins).',
        'Self link [self](index.md).',
        'Missing [gone](missing.md), outside [out](../secret.md), abs [abs](/etc/hosts), bad [bad](%E0%A4%A.md).',
        '<!-- [commented](ignored.md) -->',
        '<!--',
        '```markdown',
        '-->',
        '[after-comment](after-comment.md)',
        '```markdown',
        '[fenced](ignored.md)',
        '[[dup]]',
        'notes/ignored.md',
        '```',
        '~~~text',
        '[tilde-fenced](ignored.md)',
        '~~~',
        '',
        '[r1]: ref-full.md',
        '[collapsed]: <ref collapsed.md>',
        '[shortcut]: ref-shortcut.md',
        '[unused]: ignored.md',
        '[^1]: Footnote cites [foot](footnote-target.md).',
      ].join('\n'),
      'intro.md': '# Intro',
      'my file.md': '# Spaced',
      'ref-full.md': '# Full',
      'ref collapsed.md': '# Collapsed',
      'ref-shortcut.md': '# Shortcut',
      'img/map.png': pngBytes,
      'img/icon.png': pngBytes,
      'nested.md': '# Nested',
      'bracketed.md': '# Bracketed',
      'chapters/unique.md': '# Unique',
      'notes/path-target.md': '# Path target',
      'notes/sub.md': '# Sub',
      'a/dup.md': '# Dup A',
      'b/dup.md': '# Dup B',
      'footnote-target.md': '# Foot',
      'after-comment.md': '# After',
      'notes/frontmatter-ref.md': '# FM',
      'notes/code-span.md': '# CS',
      'notes/prose-ref.md': '# Prose',
      'ignored.md': '# Ignored',
      'notes/ignored.md': '# Ignored nested',
    })

    const res = discoverGraph(dir)
    assert.equal(res.graph.scope, 'workspace')
    assert.equal(res.graph.complete, false)
    assert.deepEqual(res.truncated, { files: false, bytes: false })
    assert.equal(Object.isFrozen(res), true)
    assert.equal(Object.isFrozen(res.graph), true)

    const expectedExplicit = [
      'after-comment.md -> index.md',
      'bracketed.md -> index.md',
      'chapters/unique.md -> index.md',
      'footnote-target.md -> index.md',
      'img/icon.png -> index.md',
      'img/map.png -> index.md',
      'intro.md -> index.md',
      'my file.md -> index.md',
      'nested.md -> index.md',
      'notes/path-target.md -> index.md',
      'notes/sub.md -> index.md',
      'ref collapsed.md -> index.md',
      'ref-full.md -> index.md',
      'ref-shortcut.md -> index.md',
    ].sort()
    assert.deepEqual(edgePairs(res.explicitEdges), expectedExplicit)

    const expectedInferred = [
      'a/dup.md -> index.md',
      'b/dup.md -> index.md',
      'notes/code-span.md -> index.md',
      'notes/frontmatter-ref.md -> index.md',
      'notes/prose-ref.md -> index.md',
    ].sort()
    assert.deepEqual(edgePairs(res.inferredEdges), expectedInferred)

    // Inferred edges must NEVER enter graph.
    const indexNode = res.graph.nodes.find((n) => n.id === 'index.md')
    assert.deepEqual(
      indexNode.inputs.map((i) => i.id),
      expectedExplicit.map((s) => s.split(' -> ')[0]),
    )
    const introHash = crypto.createHash('sha256').update('# Intro').digest('hex')
    assert.equal(res.graph.nodes.find((n) => n.id === 'intro.md').version, introHash)
    assert.equal(indexNode.inputs.find((i) => i.id === 'intro.md').consumedVersion, introHash)

    // Unresolved checks.
    assert.deepEqual(
      res.unresolved.map((u) => `${u.line}:${u.kind}`),
      ['15:missing-target', '15:outside-root', '15:outside-root', '15:invalid-target'].sort(),
    )

    // validateSnapshot only sees explicit edges.
    const valExplicit = validateSnapshot(res.graph, [
      { scope: 'workspace', id: 'intro.md', from: introHash, to: 'next' },
    ])
    assert.equal(valExplicit.hasStaleEdges, false)
    assert.ok(valExplicit.affected.some((a) => a.id === 'index.md'))

    const proseHash = res.graph.nodes.find((n) => n.id === 'notes/prose-ref.md').version
    const valInferred = validateSnapshot(res.graph, [
      { scope: 'workspace', id: 'notes/prose-ref.md', from: proseHash, to: 'next' },
    ])
    assert.equal(valInferred.affected.some((a) => a.id === 'index.md'), false)

    // No absolute path anywhere in serialized output.
    assert.equal(JSON.stringify(res).includes(dir), false)
  })
})

test('EG-20: package.json entrypoints, workspaces, file/link deps, scripts, and bad json', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'package.json': JSON.stringify(
        {
          name: 'root-monorepo',
          private: true,
          workspaces: ['packages/*'],
          main: './src/main.js',
          module: './src/esm.mjs',
          types: './src/main.d.ts',
          bin: { tool: './bin/cli.js' },
          exports: {
            '.': { types: './src/main.d.ts', default: './src/main.js' },
            './sub': ['./src/sub.js'],
            './internal': null,
            './*': './src/*.js',
          },
          dependencies: {
            'local-file': 'file:./vendor/local',
            'local-link': 'link:./vendor/linked.js',
            'missing-dep': 'file:./vendor/nope',
            'escape-dep': 'file:../../outside',
            'external-pkg': '^1.0.0',
          },
          scripts: {
            build: 'node ./scripts/build.mjs --flag',
          },
        },
        null,
        2,
      ),
      'src/main.js': 'export const x = 1',
      'src/esm.mjs': 'export const x = 1',
      'src/main.d.ts': 'export declare const x: number',
      'src/sub.js': 'export const y = 2',
      'bin/cli.js': '#!/usr/bin/env node',
      'vendor/local/package.json': JSON.stringify({ name: 'local-file' }),
      'vendor/linked.js': 'export default 1',
      'scripts/build.mjs': 'console.log("ok")',
      'packages/core/package.json': JSON.stringify({ name: '@demo/core', main: 'index.js' }),
      'packages/core/index.js': 'export const c = 1',
      'packages/app/package.json': JSON.stringify({
        name: '@demo/app',
        dependencies: {
          '@demo/core': 'workspace:*',
          '@demo/missing-ws': 'workspace:*',
        },
      }),
      'packages/web/package.json': JSON.stringify({
        name: '@demo/web',
        dependencies: {
          '@demo/core': '^1.0.0',
        },
      }),
      'broken/package.json': '{ not valid json',
    })

    const res = discoverGraph(dir)
    const exp = edgePairs(res.explicitEdges)
    assert.ok(exp.includes('src/main.js -> package.json'))
    assert.ok(exp.includes('src/esm.mjs -> package.json'))
    assert.ok(exp.includes('src/main.d.ts -> package.json'))
    assert.ok(exp.includes('src/sub.js -> package.json'))
    assert.ok(exp.includes('bin/cli.js -> package.json'))
    assert.ok(exp.includes('vendor/local/package.json -> package.json'))
    assert.ok(exp.includes('vendor/linked.js -> package.json'))
    assert.ok(exp.includes('packages/core/index.js -> packages/core/package.json'))
    assert.ok(exp.includes('packages/core/package.json -> packages/app/package.json'))
    assert.ok(exp.includes('packages/core/package.json -> packages/web/package.json'))
    assert.equal(exp.some((e) => e.includes('scripts/build.mjs')), false)

    assert.deepEqual(edgePairs(res.inferredEdges), ['scripts/build.mjs -> package.json'])

    const unresolvedKinds = res.unresolved.map((u) => `${u.file}:${u.kind}`).sort()
    assert.deepEqual(
      unresolvedKinds,
      [
        'broken/package.json:invalid-json',
        'package.json:missing-target',
        'package.json:outside-root',
        'package.json:unsupported-syntax',
        'packages/app/package.json:missing-target',
      ].sort(),
    )
  })
})

test('EG-20: Makefile rules, virtual target chains, recipes, and unsupported syntax', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      Makefile: [
        'CC := gcc',
        '.PHONY: all build',
        'include extra.mk',
        '%.o: %.c',
        '\t$(CC) -c $<',
        '',
        'all: build # top-level',
        'build: src/a.js \\',
        '  src/b.js | missing-dir',
        '\tnode scripts/bundle.mjs \\',
        '  src/a.js',
        'dist/out.txt: src/a.js ; node scripts/emit.mjs > dist/out.txt',
        'vars: $(SRCS) src/*.js',
        'escape: ../outside.txt',
      ].join('\n'),
      'src/a.js': 'a',
      'src/b.js': 'b',
      'scripts/bundle.mjs': 'bundle',
      'scripts/emit.mjs': 'emit',
      'dist/out.txt': 'out',
    })

    const res = discoverGraph(dir)
    const exp = edgePairs(res.explicitEdges)
    assert.ok(exp.includes('Makefile#build -> Makefile#all'))
    assert.ok(exp.includes('src/a.js -> Makefile#build'))
    assert.ok(exp.includes('src/b.js -> Makefile#build'))
    assert.ok(exp.includes('src/a.js -> dist/out.txt'))
    assert.equal(exp.some((e) => e.includes('.PHONY')), false)

    // `src/a.js` is already explicit on `Makefile#build`, so explicit wins over recipe mention.
    assert.deepEqual(edgePairs(res.inferredEdges), [
      'scripts/bundle.mjs -> Makefile#build',
      'scripts/emit.mjs -> dist/out.txt',
    ])

    // Virtual node version changes when rule text changes.
    const buildNode1 = res.graph.nodes.find((n) => n.id === 'Makefile#build')
    assert.ok(buildNode1 !== undefined)
    assert.equal(res.graph.nodes.some((n) => n.id === 'Makefile#dist/out.txt'), false)
    fs.writeFileSync(
      path.join(dir, 'Makefile'),
      fs.readFileSync(path.join(dir, 'Makefile'), 'utf8').replace('bundle.mjs', 'bundle.mjs --minify'),
    )
    const res2 = discoverGraph(dir)
    assert.notEqual(res2.graph.nodes.find((n) => n.id === 'Makefile#build').version, buildNode1.version)

    const kinds = res.unresolved.map((u) => `${u.line}:${u.kind}`).sort()
    assert.deepEqual(
      kinds,
      [
        '3:unsupported-syntax',
        '4:unsupported-syntax',
        '8:missing-target',
        '13:unsupported-syntax',
        '13:unsupported-syntax',
        '14:outside-root',
      ].sort(),
    )
  })
})

test('EG-20: ignores dot-dirs, node_modules, symlinks, binary noise, and honors budgets', () => {
  withTempDir((dir) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-20-outside-'))
    try {
      writeFiles(outside, { 'secret.md': 'top secret' })
      writeFiles(dir, {
        'a.md': '# A',
        'b.md': 'x'.repeat(200),
        '.git/HEAD': 'ref: refs/heads/main',
        '.hidden/secret.md': '# hidden',
        'node_modules/pkg/index.js': 'module.exports = 1',
        'binary.md': Buffer.from([0x23, 0x00, 0x5b, 0x78, 0x5d, 0x28, 0x61, 0x2e, 0x6d, 0x64, 0x29]),
        '__proto__.md': '[a](a.md)',
        'constructor.md': '[b](b.md)',
      })
      fs.symlinkSync(path.join(outside, 'secret.md'), path.join(dir, 'sym-file.md'))
      fs.symlinkSync(outside, path.join(dir, 'sym-dir'))
      fs.symlinkSync(dir, path.join(dir, 'sym-loop'))

      const full = discoverGraph(dir, { assumeComplete: true })
      assert.equal(full.graph.complete, false)
      assert.deepEqual(full.unread, [
        { file: 'binary.md', kind: 'not-text' },
        { file: 'sym-dir', kind: 'symlink' },
        { file: 'sym-file.md', kind: 'symlink' },
        { file: 'sym-loop', kind: 'symlink' },
      ])
      assert.deepEqual(
        full.graph.nodes.map((n) => n.id),
        ['__proto__.md', 'a.md', 'b.md', 'binary.md', 'constructor.md'],
      )
      // binary.md contains NUL byte so it is NOT parsed as markdown.
      assert.equal(full.explicitEdges.some((e) => e.to === 'binary.md'), false)
      assert.ok(full.explicitEdges.some((e) => e.from === 'a.md' && e.to === '__proto__.md'))

      const maxBytes = discoverGraph(dir, { maxFileBytes: 50 })
      assert.deepEqual(maxBytes.truncated, { files: false, bytes: true })
      assert.equal(maxBytes.graph.nodes.some((n) => n.id === 'b.md'), false)

      const maxFiles = discoverGraph(dir, { maxFiles: 2 })
      assert.deepEqual(maxFiles.truncated, { files: true, bytes: false })
      assert.equal(maxFiles.graph.nodes.length, 2)

      const zeroFiles = discoverGraph(dir, { maxFiles: 0 })
      assert.deepEqual(zeroFiles.truncated, { files: true, bytes: false })
      assert.equal(zeroFiles.graph.nodes.length, 0)

      // Symlinked root directory is rejected with fixed error.
      const symRoot = path.join(outside, 'root-link')
      fs.symlinkSync(dir, symRoot)
      assert.throws(() => discoverGraph(symRoot), { message: 'invalid path' })
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

test('EG-20: confirmInferredEdges promotes, rejects, validates strictly, and never mutates', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'source.md': '# Source',
      'other.md': '# Other',
      'third.md': '# Third',
      'doc.md': 'Mentions source.md, other.md, and third.md in prose.',
    })
    const initial = discoverGraph(dir)
    const beforeJson = JSON.stringify(initial)
    assert.equal(initial.inferredEdges.length, 3)
    assert.equal(initial.explicitEdges.length, 0)

    // Passing full inferred edge objects (with extra kind/line) is accepted.
    const next = confirmInferredEdges(initial, {
      confirm: [initial.inferredEdges[1]], // source.md -> doc.md (sorted: other, source, third)
      reject: [{ from: 'other.md', to: 'doc.md' }],
    })
    assert.equal(JSON.stringify(initial), beforeJson)
    assert.equal(Object.isFrozen(next), true)
    assert.notEqual(next, initial)

    assert.deepEqual(edgePairs(next.explicitEdges), ['source.md -> doc.md'])
    assert.deepEqual(edgePairs(next.inferredEdges), ['third.md -> doc.md'])
    const docNode = next.graph.nodes.find((n) => n.id === 'doc.md')
    const sourceNode = next.graph.nodes.find((n) => n.id === 'source.md')
    assert.deepEqual(docNode.inputs, [{ id: 'source.md', consumedVersion: sourceNode.version }])

    // Now validateSnapshot sees source.md -> doc.md as explicit.
    const val = validateSnapshot(next.graph, [
      { scope: 'workspace', id: 'source.md', from: sourceNode.version, to: 'v2' },
    ])
    assert.ok(val.affected.some((a) => a.id === 'doc.md'))

    // Read-once proxies on options & inputs.
    const optsProxy = makeReadOnceProxy({ maxFiles: 100, maxFileBytes: 10_000, assumeComplete: false })
    assert.equal(discoverGraph(dir, optsProxy).graph.nodes.length, 4)

    const reqProxy = makeReadOnceProxy({
      confirm: [makeReadOnceProxy({ from: 'third.md', to: 'doc.md' })],
    })
    const finalRes = confirmInferredEdges(next, reqProxy)
    assert.equal(finalRes.inferredEdges.length, 0)
    assert.equal(finalRes.explicitEdges.length, 2)

    // Fixed errors; no bulk confirm-all, no duplicates, no overlap, no non-inferred pairs.
    for (const bad of [
      null,
      undefined,
      { confirmAll: true },
      { all: true },
      { confirm: [{ from: 'source.md', to: 'doc.md' }] }, // already confirmed
      { reject: [{ from: 'other.md', to: 'doc.md' }] }, // already rejected
      { confirm: [{ from: 'third.md', to: 'doc.md' }, { from: 'third.md', to: 'doc.md' }] },
      { reject: [{ from: 'third.md', to: 'doc.md' }, { from: 'third.md', to: 'doc.md' }] },
      {
        confirm: [{ from: 'third.md', to: 'doc.md' }],
        reject: [{ from: 'third.md', to: 'doc.md' }],
      },
      { confirm: 'all' },
      { confirm: [null] },
      { confirm: [{ from: '', to: 'doc.md' }] },
    ]) {
      assert.throws(() => confirmInferredEdges(next, bad), { message: 'invalid options' })
    }
    assert.throws(() => confirmInferredEdges(null, {}), { message: 'invalid options' })
    assert.throws(() => confirmInferredEdges({ ...initial, extra: 1 }, {}), { message: 'invalid options' })
  })
})

test('EG-20: fixed error strings never leak caller paths or option keys', () => {
  withTempDir((dir) => {
    const filePath = path.join(dir, 'plain-file.md')
    fs.writeFileSync(filePath, 'hi')
    const missing = path.join(dir, 'secret-missing-dir-name')
    for (const badDir of [missing, filePath, '', '   ', `${dir}\0x`, null, 42]) {
      let caught = null
      try {
        discoverGraph(badDir)
      } catch (err) {
        caught = err
      }
      assert.ok(caught !== null)
      assert.equal(caught.message, 'invalid path')
    }
    for (const badOpts of [
      null,
      { secretOptionKey: 1 },
      { maxFiles: -1 },
      { maxFiles: 1.5 },
      { maxFiles: Number.NaN },
      { maxFileBytes: -1 },
      { assumeComplete: 'yes' },
    ]) {
      assert.throws(() => discoverGraph(dir, badOpts), { message: 'invalid options' })
    }
  })
})

test('EG-20: core index.js and src/ remain free of node:* imports', () => {
  const files = [path.join(ROOT_DIR, 'index.js')]
  for (const name of fs.readdirSync(path.join(ROOT_DIR, 'src'))) {
    if (name.endsWith('.js')) files.push(path.join(ROOT_DIR, 'src', name))
  }
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(src, /['"]node:/, `${path.basename(file)} must stay browser-safe`)
  }
})

test('EG-20 acceptance: 200-Markdown-file synthetic travel guide scans read-only, deterministically, and under 30s', () => {
  withTempDir((dir) => {
    const files = {
      'overview.md': '# World Travel Guide\nSee [Index](chapters/chapter-001.md).\n',
      'glossary.md': '# Glossary\nCommon travel terms.\n',
    }
    for (let i = 1; i <= 198; i++) {
      const id = String(i).padStart(3, '0')
      const lines = [`# Chapter ${id}`, 'Notes on regional routes and seasons.']
      if (i > 1) {
        const prev = String(i - 1).padStart(3, '0')
        lines.push(`Previous: [Chapter ${prev}](./chapter-${prev}.md).`)
      }
      if (i % 10 === 0) {
        // Explicit link to overview.md.
        lines.push('Back to [Overview](../overview.md).')
      }
      if (i % 25 === 0) {
        // Inferred prose mention of glossary.md.
        lines.push('Check glossary.md for local terms.')
      }
      files[`chapters/chapter-${id}.md`] = `${lines.join('\n')}\n`
    }
    writeFiles(dir, files)

    const beforeTree = snapshotTree(dir)
    const t0 = performance.now()
    const first = discoverGraph(dir)
    const elapsedMs = performance.now() - t0
    const second = discoverGraph(dir)
    const afterTree = snapshotTree(dir)

    assert.equal(first.graph.nodes.length, 200)
    assert.deepEqual(first.truncated, { files: false, bytes: false })
    assert.deepEqual(first, second)
    assert.deepEqual(afterTree, beforeTree)
    assert.ok(elapsedMs < 30_000, `200-file scan took ${Math.round(elapsedMs)} ms`)

    // 1 (overview -> ch-001) + 197 (chain) + 19 (10,20..190 -> overview) = 217 explicit.
    assert.equal(first.explicitEdges.length, 217)
    // 7 (25,50,75,100,125,150,175 -> glossary) inferred.
    assert.equal(first.inferredEdges.length, 7)

    // Changing glossary.md must NOT affect chapter-025.md via validateSnapshot until confirmed.
    const glossaryVer = first.graph.nodes.find((n) => n.id === 'glossary.md').version
    const beforeConfirm = validateSnapshot(first.graph, [
      { scope: 'workspace', id: 'glossary.md', from: glossaryVer, to: 'updated' },
    ])
    assert.equal(beforeConfirm.affected.some((a) => a.id === 'chapters/chapter-025.md'), false)

    const confirmed = confirmInferredEdges(first, {
      confirm: [{ from: 'glossary.md', to: 'chapters/chapter-025.md' }],
    })
    const afterConfirm = validateSnapshot(confirmed.graph, [
      { scope: 'workspace', id: 'glossary.md', from: glossaryVer, to: 'updated' },
    ])
    assert.ok(afterConfirm.affected.some((a) => a.id === 'chapters/chapter-025.md'))

    // One-command zero-config CLI acceptance test on the same 200-file project (< 30s).
    const cliStart = performance.now()
    const textOut = execFileSync(process.execPath, [CLI_PATH, 'checklist', dir, '--changed', 'glossary.md'], {
      encoding: 'utf8',
    })
    const cliElapsedMs = performance.now() - cliStart
    assert.ok(cliElapsedMs < 30_000, `CLI 200-file scan took ${Math.round(cliElapsedMs)} ms`)
    assert.match(textOut, /\(needs confirmation\)/)
    assert.match(textOut, /not certified/)

    const jsonPlan = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'checklist', dir, '--changed', 'glossary.md', '--json'], {
        encoding: 'utf8',
      }),
    )
    assert.equal(jsonPlan.complete, false)
    assert.equal(jsonPlan.needsConfirmationCount, jsonPlan.totalCount)
    assert.equal(jsonPlan.clearsIfUnchangedCount, 0)
    const ch25Before = jsonPlan.items.find((item) => item.id === 'chapters/chapter-025.md')
    assert.equal(ch25Before.needsConfirmation, true)
    assert.equal(ch25Before.provenInvalid, false)
    assert.equal(ch25Before.action, 'confirmInput')

    // Confirm one edge and reject another via --confirmations (stored outside scanned dir).
    const confDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-20-conf-'))
    try {
      const confPath = path.join(confDir, 'decisions.json')
      fs.writeFileSync(
        confPath,
        JSON.stringify({
          confirm: [{ from: 'glossary.md', to: 'chapters/chapter-025.md' }],
          reject: [{ from: 'glossary.md', to: 'chapters/chapter-050.md' }],
        }),
      )
      const afterCliPlan = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, 'checklist', dir, '--changed', 'glossary.md', '--confirmations', confPath, '--json'],
          { encoding: 'utf8' },
        ),
      )
      const ch25After = afterCliPlan.items.find((item) => item.id === 'chapters/chapter-025.md')
      assert.equal(ch25After.needsConfirmation, false)
      // Rejecting glossary -> ch-050 drops the inferred edge; ch-050 is still reached explicitly via ch-025..ch-049.
      assert.equal(afterCliPlan.needsConfirmationCount, 0)

      // --assume-complete unlocks certified clearances on downstream non-inferred items.
      const completePlan = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, 'checklist', dir, '--changed', 'chapters/chapter-001.md', '--assume-complete', '--json'],
          { encoding: 'utf8' },
        ),
      )
      assert.equal(completePlan.complete, true)
      assert.ok(completePlan.clearsIfUnchangedCount > 0)
      assert.equal(completePlan.uncertifiedIfUnchangedCount, 0)

      // planReview directly matches CLI JSON output and never marks inferred-only items certified.
      const directPlan = planReview(
        discoverGraph(dir, { assumeComplete: true }).graph,
        [{ scope: 'workspace', id: 'glossary.md', from: glossaryVer, to: 'changed' }],
        { inferredEdges: first.inferredEdges },
      )
      assert.equal(directPlan.clearsIfUnchangedCount, 0)
      assert.equal(directPlan.needsConfirmationCount, directPlan.totalCount)

      // CLI rejects symlinked root dir, unknown --changed id, and bad confirmations with exit 2 and fixed stderr.
      const symDir = path.join(confDir, 'sym-guide')
      fs.symlinkSync(dir, symDir)
      const badConf = path.join(confDir, 'bad.json')
      fs.writeFileSync(badConf, JSON.stringify({ confirmAll: true }))
      for (const [args, secret] of [
        [['checklist', symDir, '--changed', 'glossary.md'], 'sym-guide'],
        [['checklist', dir, '--changed', 'no-such-secret-file.md'], 'no-such-secret-file.md'],
        [['checklist', dir, '--changed', 'glossary.md', '--confirmations', badConf], 'bad.json'],
      ]) {
        const res = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })
        assert.equal(res.status, 2)
        assert.equal(res.stderr.includes(secret), false)
        assert.match(res.stderr, /^Invalid checklist input\./)
      }
    } finally {
      fs.rmSync(confDir, { recursive: true, force: true })
    }

    // Confirm CLI never modified or created any file inside the scanned directory.
    assert.deepEqual(snapshotTree(dir), beforeTree)
  })
})

test('incomplete scans cannot certify downstream files', () => withTempDir(dir => {
  writeFiles(dir, { 'a.md': '', 'b.md': '[a](a.md)', 'c.md': '[b](b.md) [z](z.md)', 'd.md': '', 'z.md': 'z'.repeat(100) })
  for (const limit of [{ maxFiles: 4 }, { maxFileBytes: 50 }]) {
    const { graph, truncated, unresolved } = discoverGraph(dir, { assumeComplete: true, ...limit })
    assert.ok(truncated.files || truncated.bytes)
    assert.equal(unresolved.length, 1)
    const from = graph.nodes[0].version
    const plan = planReview(graph, [{ scope: graph.scope, id: 'a.md', from, to: '2' }])
    assert.deepEqual([graph.complete, plan.items.at(-1).clearance], [false, 'uncertified'])
  }
}))

test('CLI reports scan limits and unresolved targets', () => withTempDir(dir => {
  writeFiles(dir, { 'a.md': '[missing](missing.md)', 'large.md': 'x'.repeat(5242881) })
  const args = [CLI_PATH, 'checklist', dir, '--assume-complete']
  const plan = JSON.parse(execFileSync(process.execPath, [...args, '--json']))
  assert.deepEqual(plan.discovery?.truncated, { files: false, bytes: true })
  assert.equal(plan.discovery.unresolved.length, 1)
  assert.equal(plan.complete, false)
  assert.match(execFileSync(process.execPath, args, { encoding: 'utf8' }), /bytes.*1 unresolved/)
  fs.unlinkSync(path.join(dir, 'large.md'))
  assert.equal(discoverGraph(dir, { assumeComplete: true }).graph.complete, false)
}))

test('deep exports retain literal dependencies', () => withTempDir(dir => {
  let value = './a.js'
  for (let i = 0; i < 34; i++) value = [value]
  writeFiles(dir, { 'a.js': '', 'package.json': JSON.stringify({ exports: value }) })
  assert.deepEqual(edgePairs(discoverGraph(dir).explicitEdges), ['a.js -> package.json'])
}))

test('Markdown ambiguity cannot hide a complete same-line link', () => withTempDir(dir => {
  for (const text of [
    '[read](b.md "title\n[see](a.md)")', '[x](b.md\n"[see](a.md)")',
    '[label \\[ text](a.md)', '[read](\n"[x](a.md)")', '[outer](\n[x](a.md))',
    '[ref]:\n# [x](a.md)', '[ref]:\n- [x](a.md)', '[ref]:\n> [x](a.md)',
    '[open\n![x](a.md)\n](b.md)', '[open\n[[a.md]]\n](b.md)',
    '[open\n[x][id]\n](b.md)\n\n[id]: a.md', '[open\n[x](a.md)\n][id]\n\n[id]: b.md',
    '[open\n[x](a.md)\n]([broken', '[x](a.md)\n[ref]:\n# title',
  ]) {
    writeFiles(dir, { 'a.md': '', 'b.md': '', 'doc.md': text })
    const result = discoverGraph(dir, { assumeComplete: true })
    // A trailing [id] also stands alone as a same-line shortcut.
    const expected = text.includes('][id]\n\n[id]: b.md') ? ['a.md', 'b.md'] : ['a.md']
    assert.deepEqual(result.explicitEdges.map(e => e.from), expected, text)
    if (!text.includes('\\[')) assert.equal(result.graph.complete, false, text)
  }
}))

test('unreadable entries prevent certification', () => withTempDir(dir => {
  writeFiles(dir, { 'a.md': '', 'sub/b.md': '[a](../a.md)' })
  const failures = []
  for (const method of ['lstatSync', 'readdirSync', 'openSync', 'fstatSync', 'readSync']) {
    for (const code of ['EACCES', 'EIO', 'ENOENT', 'ELOOP']) {
      const original = fs[method]
      const file = method === 'readdirSync' ? 'sub' : 'sub/b.md'
      let calls = 0
      try {
        fs[method] = function (arg, ...args) {
          if (typeof arg === 'number' ? ++calls === 2 : arg === path.join(dir, file)) {
            throw Object.assign(new Error('unavailable'), { code })
          }
          return original.call(this, arg, ...args)
        }
        const result = discoverGraph(dir, { assumeComplete: true })
        if (result.graph.complete || !result.unresolved.some(u => u.file === file && u.kind === 'unreadable')) {
          failures.push([method, code, result.graph.complete, result.unresolved])
        }
      } catch (error) {
        failures.push([method, code, error.message])
      } finally {
        fs[method] = original
      }
    }
  }
  assert.deepEqual(failures, [])
  assert.equal(discoverGraph(dir, { assumeComplete: true }).graph.complete, true)
}))

test('Markdown continuations preserve independent references', () => withTempDir(dir => {
  for (const prefix of ['[outer](\n', '[outer](b.md\n"', '[outer](\n<', '[outer](\n"', '[outer](b.md "title\n']) {
    for (const use of ['[Jan]', '![Jan]']) {
      const suffix = prefix.endsWith('<') ? '>)' : prefix.endsWith('(\n') ? ')' : '")'
      writeFiles(dir, { 'a.md': '', 'b.md': '', 'doc.md': prefix + use + suffix + '\n\n[Jan]: a.md' })
      const result = discoverGraph(dir, { assumeComplete: true })
      assert.ok(result.explicitEdges.some(e => e.from === 'a.md' && e.line === 2), prefix + use)
      fs.unlinkSync(path.join(dir, 'a.md'))
      const missing = discoverGraph(dir, { assumeComplete: true })
      assert.equal(missing.graph.complete, false)
      assert.ok(missing.unresolved.some(u => u.line === 2 && u.kind === 'missing-target'))
    }
  }
}))

const markdownPrefixes = ['- ', '* ', '+ ', '1. ', '42) ', '> ', '>> ', '> > ', '  > ', '   - ', '> - ', '- > ']

test('Markdown list and quote text keeps same-line links', () => withTempDir(dir => {
  for (const prefix of markdownPrefixes) {
    writeFiles(dir, { 'a.md': '', 'doc.md': prefix + '[Budget]: see [schedule](a.md)' })
    const result = discoverGraph(dir, { assumeComplete: true })
    assert.deepEqual(edgePairs(result.explicitEdges), ['a.md -> doc.md'], prefix)
    assert.equal(result.graph.complete, true)
  }
}))

test('Markdown labels never bridge lines or block boundaries', () => withTempDir(dir => {
  for (const middle of ['===', '---', '==', '  =====', '> ~~~', '> ```', '> > ~~~~', '>  ```js',
    '# heading', '- item', '', 'plain text']) {
    const prefix = middle.startsWith('>') ? '> ' : ''
    writeFiles(dir, { 'a.md': '', 'doc.md': prefix + '[See Budget\n' + middle + '\n' + prefix + 'notes](a.md)' })
    const result = discoverGraph(dir, { assumeComplete: true })
    assert.deepEqual(result.explicitEdges, [], middle)
    assert.deepEqual(result.inferredEdges.map(e => [e.from, e.line]), [['a.md', 3]])
    assert.deepEqual(result.unresolved, [{ file: 'doc.md', line: 1, kind: 'unsupported-syntax' }])
    assert.equal(result.graph.complete, false)
  }
}))

test('Markdown escaped brackets leave split definitions open', () => withTempDir(dir => {
  for (const key of ['Budget', 'Q1', 'line item', 'v2.3', 'a-b', 'A/B', 'C++', 'x_y', 'draft!', '1', 'a[b]', 'cost:']) {
    const label = '[' + key + '\\]'
    writeFiles(dir, { 'my source.md': '', 'doc.md': 'See ' + label + ' 2023]\n\n' + label + '\r\n2023]: <my source.md>' })
    const result = discoverGraph(dir, { assumeComplete: true })
    assert.deepEqual(result.explicitEdges, [])
    assert.deepEqual(result.unresolved, [{ file: 'doc.md', line: 3, kind: 'unsupported-syntax' }], key)
    assert.equal(result.graph.complete, false)
  }
}))

test('Markdown split labels preserve inferred filenames and saved confirmations', () => withTempDir(dir => {
  for (const [i, prefix] of markdownPrefixes.entries()) {
    const file = i ? 'source-' + i + '.md' : 'a.md'
    writeFiles(dir, { [file]: '', 'b.md': '', 'doc.md': (i ? prefix : '') + '[See Budget ' + file + '\n2023](b.md)' })
    const result = discoverGraph(dir, { assumeComplete: true })
    const saved = { from: file, to: 'doc.md' }
    const confirmed = confirmInferredEdges(result, { confirm: [saved] })
    assert.deepEqual(edgePairs(confirmed.explicitEdges), [file + ' -> doc.md'])
    assert.deepEqual(edgePairs(confirmed.inferredEdges), ['b.md -> doc.md'])
    assert.deepEqual(result.unresolved.map(u => u.line), [1])
    assert.equal(result.graph.complete, false)
  }
}))

for (const [kind, examples] of Object.entries({
  'definition destinations': ['[ref]:', ' [ref]:  ', '   [x]:\t', '[ref]: path(foo'],
  'angle definitions': ['[ref]: <my source', '[ref]: <', '[ref]: <a\\>'],
  'definition titles': ['[ref]: a.md "title', '[ref]: <a.md> (title', "[ref]: a.md 'title"],
  'inline destinations': ['[x](', '![x](<file', '[x](a(b)', 'end](', '[x](<a)b', '[x](a.md "open)'],
  'inline titles': ['[x](a.md "title', "[x](a.md 'title", '[x](a.md (title'],
  'reference labels': ['[x][ref', '![x][ref', '[ref'],
  'nested brackets': ['[one [two', '[one [two]', '[[wiki'],
})) {
  test('Markdown reports open ' + kind + ' once per prose line', () => withTempDir(dir => {
    for (const open of examples) {
      writeFiles(dir, { 'doc.md': 'intro\n' + open + '\n[next](a.md)', 'a.md': '' })
      const result = discoverGraph(dir, { assumeComplete: true })
      assert.deepEqual(result.unresolved, [{ file: 'doc.md', line: 2, kind: 'unsupported-syntax' }], open)
      assert.deepEqual(edgePairs(result.explicitEdges), ['a.md -> doc.md'])
      assert.equal(result.graph.complete, false)
    }
  }))
}

test('Markdown closed syntax and code keep line-based coverage', () => withTempDir(dir => {
  for (const line of ['[x]()', '[x][unknown]', '[x]', '[x](#anchor)', '[x](a.md "title")', '[ref]: <a.md>',
    '[ref]: a.md "title"', '\\[literal', '`[open`', '<!-- [open -->', '~~~\n[x](\n~~~', '```\n[ref]:\n```']) {
    writeFiles(dir, { 'doc.md': line + '\ntext', 'a.md': '' })
    const result = discoverGraph(dir, { assumeComplete: true })
    assert.deepEqual(result.unresolved, [], line)
    assert.equal(result.graph.complete, true)
  }
}))
