// EG-23: The scanner and the checklist never hide a gap behind a confident answer.
// Each test is a minimized synthetic case that failed before the fix.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { confirmInferredEdges, discoverGraph } from '../discover.js'
import { planReview } from '../index.js'

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js')

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-23-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Scan one throwaway folder that holds exactly `entries`.
function scan(entries, options = { assumeComplete: true }) {
  return withTempDir((dir) => {
    writeFiles(dir, entries)
    return discoverGraph(dir, options)
  })
}

function writeFiles(root, entries) {
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

const pairs = (edges) => edges.map((e) => `${e.from} -> ${e.to}`)
const issues = (result) => result.unresolved.map((u) => `${u.file}:${u.line}:${u.kind}`)
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')
const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })
const utf16 = (text, bigEndian = false) => {
  const buffer = Buffer.from(text, 'utf16le')
  return bigEndian ? buffer.swap16() : buffer
}

function planFor(result, ...ids) {
  const versions = new Map(result.graph.nodes.map((n) => [n.id, n.version]))
  const changes = ids.map((id) => ({ scope: result.graph.scope, id, from: versions.get(id), to: 'changed' }))
  return planReview(result.graph, changes, { inferredEdges: result.inferredEdges })
}

// --- P0-1: unread files -----------------------------------------------------

test('EG-23: every scanned file that no parser read is listed, and blocks a complete graph', () => {
  const others = ['a.csv', 'b.html', 'c.docx', 'd.xlsx', 'e.odt', 'f.ods', 'g.rtf', 'h.pdf', 'i.png', 'j.jpeg',
    'k.ipynb', 'l.js', 'm.ts', 'n.txt', 'o.json', 'package-lock.json', '.gitignore', 'LICENSE', 'Zed.csv']
  const entries = { 'doc.md': '# Doc', 'package.json': '{}', Makefile: 'all:\n', 'rules.mk': 'x:\n' }
  for (const name of others) entries[name] = 'text'
  const result = scan(entries)
  assert.deepEqual(result.unread, [...others].sort().map((file) => ({ file, kind: 'unsupported-format' })))
  assert.equal(result.graph.complete, false)
  assert.deepEqual(result.unresolved, [])
  assert.deepEqual(result.truncated, { files: false, bytes: false })
  assert.ok(Object.isFrozen(result.unread) && Object.isFrozen(result.unread[0]))
  // An unread file is still a hashed node, so links to it resolve.
  assert.equal(result.graph.nodes.find((n) => n.id === 'a.csv').version, sha('text'))
})

test('EG-23: each unread kind alone keeps complete false; parsed files alone do not', () => withTempDir((dir) => {
  writeFiles(dir, { 'a.md': '', 'b.md': '[a](a.md)' })
  const clean = discoverGraph(dir, { assumeComplete: true })
  assert.deepEqual(clean.unread, [])
  assert.equal(clean.graph.complete, true)
  assert.equal(discoverGraph(dir).graph.complete, false)

  fs.symlinkSync('a.md', path.join(dir, 'link.md'))
  const linked = discoverGraph(dir, { assumeComplete: true })
  assert.deepEqual(linked.unread, [{ file: 'link.md', kind: 'symlink' }])
  assert.equal(linked.graph.complete, false)
  fs.unlinkSync(path.join(dir, 'link.md'))

  writeFiles(dir, { 'sub/b.md': Buffer.from('[a](a.md)\0') })
  const binary = discoverGraph(dir, { assumeComplete: true })
  assert.deepEqual(binary.unread, [{ file: 'sub/b.md', kind: 'not-text' }])
  assert.equal(binary.graph.complete, false)
}))

test('EG-23: an unread report cannot be hidden behind a certified checklist', () => withTempDir((dir) => {
  writeFiles(dir, { 'data.csv': 'x', 'notes.md': '[d](data.csv)', 'guide.md': '[n](notes.md)', 'report.html': '<a href="data.csv">' })
  const result = discoverGraph(dir, { assumeComplete: true })
  const plan = planFor(result, 'data.csv')
  assert.deepEqual(plan.items.map((i) => i.id), ['notes.md', 'guide.md'])
  assert.equal(plan.clearsIfUnchangedCount, 0)
  assert.ok(plan.items.every((i) => i.clearance !== 'certified'))
}))

test('EG-23: confirmInferredEdges copies unread, reads it once, and never invents it', () => withTempDir((dir) => {
  writeFiles(dir, { 'a.csv': 'x', 'doc.md': 'See a.csv.' })
  const found = discoverGraph(dir)
  const request = { confirm: [{ from: 'a.csv', to: 'doc.md' }] }
  const next = confirmInferredEdges(found, request)
  assert.deepEqual(next.unread, found.unread)
  assert.notEqual(next.unread, found.unread)
  assert.ok(Object.isFrozen(next.unread) && Object.isFrozen(next.unread[0]))

  let reads = 0
  const once = { ...found }
  Object.defineProperty(once, 'unread', { enumerable: true, get: () => { reads++; return found.unread } })
  confirmInferredEdges(once, request)
  assert.equal(reads, 1)

  const { unread, ...saved } = JSON.parse(JSON.stringify(found))
  assert.equal(unread.length, 1)
  const old = confirmInferredEdges(saved, request)
  assert.equal('unread' in old, false)
  assert.deepEqual(pairs(old.explicitEdges), ['a.csv -> doc.md'])

  for (const bad of [null, 'all', [null], [{ file: 'a.csv' }], [{ file: '', kind: 'symlink' }],
    [{ file: 'a.csv', kind: 'secret' }], [{ file: 'a.csv', kind: 'symlink', extra: 1 }]]) {
    assert.throws(() => confirmInferredEdges({ ...found, unread: bad }, request), { message: 'invalid options' })
  }
  // A graph cannot claim full coverage beside a list of files it did not read.
  assert.throws(() => confirmInferredEdges({ ...found, graph: { ...found.graph, complete: true } }, request),
    { message: 'invalid options' })
}))

// --- P0-3: text decoding ----------------------------------------------------

test('EG-23: UTF-16 and byte-order marks decode; versions still hash the raw bytes', () => {
  const text = '# Notes\r\n\r\nSee [method](method.md).\r\n'
  const files = {
    'le-bom.md': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16(text)]),
    'be-bom.md': Buffer.concat([Buffer.from([0xfe, 0xff]), utf16(text, true)]),
    'le.md': utf16(text),
    'be.md': utf16(text, true),
    'utf8-bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
  }
  const result = scan({ ...files, 'method.md': '# Method' })
  assert.deepEqual(pairs(result.explicitEdges), Object.keys(files).sort().map((f) => `method.md -> ${f}`))
  assert.ok(result.explicitEdges.every((e) => e.line === 3))
  for (const [id, bytes] of Object.entries(files)) {
    assert.equal(result.graph.nodes.find((n) => n.id === id).version, sha(bytes), id)
  }
  assert.deepEqual(result.unread, [])
  assert.equal(result.graph.complete, true)
})

test('EG-23: package.json and Makefile decode the same way', () => {
  const result = scan({
    'a/package.json': '\uFEFF{"main":"x.js"}',
    'b/package.json': utf16('\uFEFF{"main":"x.js"}'),
    'c/Makefile': utf16('\uFEFFout.csv: in.csv\n'),
    'a/x.js': '', 'b/x.js': '', 'c/in.csv': '', 'c/out.csv': '',
  })
  assert.deepEqual(pairs(result.explicitEdges),
    ['a/x.js -> a/package.json', 'b/x.js -> b/package.json', 'c/in.csv -> c/out.csv'])
  assert.deepEqual(result.unresolved, [])
})

test('EG-23: a byte-order mark before a fence or a definition no longer hides later links', () => {
  const result = scan({
    'fence.md': '\uFEFF```sh\nrun\n```\n[a](a.md)',
    'definition.md': '\uFEFF[ref]: a.md\n\nSee [ref].',
    'front.md': '\uFEFF---\nsource: a.md\n---\n',
    'a.md': '',
  })
  assert.deepEqual(pairs(result.explicitEdges), ['a.md -> definition.md', 'a.md -> fence.md'])
  assert.deepEqual(result.inferredEdges.map((e) => [e.to, e.kind]), [['front.md', 'markdown-frontmatter']])
})

test('EG-23: the whole file is checked for NUL bytes, and undecodable text is reported', () => {
  const link = Buffer.from('[a](a.md)\n')
  const cases = {
    'late.md': Buffer.concat([link, Buffer.alloc(9000, 'x'), Buffer.from([0])]),
    'odd.md': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16('[a](a.md)'), Buffer.from([0x41])]),
    'utf32.md': Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from('[a](a.md)', 'utf8')]),
    'sparse.md': Buffer.concat([link, Buffer.from([0])]),
    'Makefile': Buffer.from('out.csv: a.md\0'),
    'package.json': Buffer.from('{"main":"a.md"}\0'),
  }
  const result = scan({ ...cases, 'a.md': '' })
  assert.deepEqual(result.unread, Object.keys(cases).sort().map((file) => ({ file, kind: 'not-text' })))
  assert.deepEqual(result.explicitEdges, [])
  assert.deepEqual(result.unresolved, [])
  assert.equal(result.graph.complete, false)
})

// --- P0-4: package.json -----------------------------------------------------

test('EG-23: package.json imports are read like exports', () => {
  const result = scan({
    'package.json': JSON.stringify({
      imports: {
        '#styles': './vendor/styles.js',
        '#color': { node: './vendor/color.js', default: ['./vendor/browser.js'] },
        '#bare': 'some-package',
        '#none': null,
        '#gone': './vendor/gone.js',
        '#all/*': './vendor/*.js',
      },
    }, null, 2),
    'vendor/styles.js': '', 'vendor/color.js': '', 'vendor/browser.js': '',
  })
  assert.deepEqual(result.explicitEdges.map((e) => [e.from, e.kind]), [
    ['vendor/browser.js', 'package-import'], ['vendor/color.js', 'package-import'], ['vendor/styles.js', 'package-import'],
  ])
  assert.deepEqual(issues(result).map((s) => s.split(':')[2]).sort(), ['missing-target', 'unsupported-syntax'])
  assert.equal(planFor(result, 'vendor/styles.js').items[0].id, 'package.json')
})

test('EG-23: package.json browser and style are read', () => {
  const kinds = (pkg) => {
    const result = scan({ 'package.json': JSON.stringify(pkg), 'web.js': '', 'main.css': '', 'shim.js': '' })
    return [result.explicitEdges.map((e) => `${e.from}:${e.kind}`), result.unresolved.map((u) => u.kind)]
  }
  assert.deepEqual(kinds({ browser: 'web.js', style: 'main.css' }), [['main.css:package-style', 'web.js:package-browser'], []])
  assert.deepEqual(kinds({ browser: { './server.js': './shim.js', fs: false, http: 'other-package' } }),
    [['shim.js:package-browser'], []])
  assert.deepEqual(kinds({ browser: { './server.js': './gone.js' }, style: 'gone.css' }),
    [[], ['missing-target', 'missing-target']])
})

test('EG-23: a package entry that names its own folder never creates a broken node', () => {
  for (const target of ['.', './', './lib/..', 'lib/../']) {
    for (const field of ['main', 'module', 'browser', 'bin']) {
      const pkg = JSON.stringify({ [field]: target })
      const found = scan({ 'package.json': pkg, 'index.js': '', 'lib/x.md': '' })
      assert.deepEqual(pairs(found.explicitEdges), ['index.js -> package.json'], field + target)
      const missing = scan({ 'package.json': pkg, 'lib/x.md': '' })
      assert.deepEqual(missing.unresolved.map((u) => u.kind), ['missing-target'], field + target)
      for (const { graph } of [found, missing]) {
        assert.ok(graph.nodes.every((n) => n.id !== '.' && n.inputs.every((i) => i.consumedVersion !== undefined)))
        planReview(graph, [])
      }
    }
  }
  // Inside a sub-folder the same target must not match a sibling file.
  const nested = scan({ 'pkg/package.json': '{"main":"."}', 'pkg.js': '', 'pkg/index.js': '' })
  assert.deepEqual(pairs(nested.explicitEdges), ['pkg/index.js -> pkg/package.json'])
  const exported = scan({ 'package.json': '{"exports":"./","imports":{"#x":"./"}}' })
  assert.deepEqual(exported.explicitEdges, [])
  assert.ok(exported.unresolved.length > 0)
})

// --- P0-5: Makefile recipes and syntax --------------------------------------

test('EG-23: a Makefile is an input of every file that its recipes build', () => {
  const result = scan({
    Makefile: 'all: out.csv\n\nout.csv: in.csv\n\tbuild\n\nlinked.csv: in.csv\n\ninline.csv: ; build\n\nmaybe.csv: in.csv\nifdef X\n\tbuild\nendif\n',
    'in.csv': '', 'out.csv': '', 'linked.csv': '', 'inline.csv': '', 'maybe.csv': '',
  })
  const rules = result.explicitEdges.filter((e) => e.kind === 'make-rule')
  assert.deepEqual(rules.map((e) => [e.from, e.to, e.line]),
    [['Makefile', 'inline.csv', 8], ['Makefile', 'maybe.csv', 10], ['Makefile', 'out.csv', 3]])
  assert.deepEqual(planFor(result, 'Makefile').items.map((i) => i.id), ['out.csv', 'inline.csv', 'maybe.csv', 'Makefile#all'])
})

test('EG-23: a Makefile that rebuilds itself is reported, not linked to itself', () => {
  const result = scan({ Makefile: 'Makefile: config.md\n\tregenerate\nout.md: config.md\n\tbuild\n', 'config.md': '', 'out.md': '' })
  assert.deepEqual(pairs(result.explicitEdges),
    ['Makefile -> out.md', 'config.md -> Makefile', 'config.md -> out.md'])
  assert.deepEqual(issues(result), ['Makefile:1:unsupported-syntax'])
  assert.equal(result.graph.complete, false)
  planReview(result.graph, [])
})

test('EG-23: suffix rules and expansions that can hide a rule are reported once per line', () => {
  for (const [text, count] of [
    ['.c.o:\n\tcc $<\n', 1],
    ['.SUFFIXES: .md .html\n.md.html:\n\trender $<\n', 1],
    ['.c:\n\tcc $<\n', 1],
    ['$(eval $(call RULE,out.md,in.md))\n', 1],
    ['$(eval out.md: in.md)\n', 1],
    ['$(foreach f,$(ALL),$(eval $(f): in.md))\n', 1],
    ['ignored := $(eval $(call RULE,out.md,in.md))\n', 1],
    ['$(call RULE,a=b)\n', 1],
    ['.env: in.md\n\tbuild\n', 0],
    ['X := $(shell date)\n', 1],
    ['X = ${shell cat in.md}\n', 1],
    ['X := $(shell \\\n  cat in.md)\n', 1],
    ['X != cat in.md\n', 1],
    ['export X := $(shell cat in.md)\n', 1],
    ['out.md: X := $(shell cat in.md)\n', 1],
    ['X := $$(shell date) $(shell)\n', 0],
    ['X = in.md\nY := $(X)\n', 0],
  ]) {
    const result = scan({ Makefile: text, 'in.md': '', 'out.md': '' })
    assert.deepEqual(result.unresolved.map((u) => u.kind), Array(count).fill('unsupported-syntax'), text)
    assert.equal(result.graph.complete, count === 0, text)
    assert.ok(!result.graph.nodes.some((n) => n.id.includes('#.c') || n.id.includes('$')), text)
  }
})

// --- P0-6: a certificate never hides a changed guess ------------------------

const node = (id, ...inputs) => ({ scope: 'w', id, version: '1', inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })) })
const update = (id) => ({ scope: 'w', id, from: '1', to: '2' })

test('EG-23: an explicit item that also names a changed file is not certified', () => {
  const graph = { scope: 'w', complete: true, nodes: [node('method'), node('source'), node('notes', 'method'),
    node('guide', 'notes'), node('reader', 'guide'), node('last', 'reader'), node('other', 'notes')] }
  const changes = [update('method'), update('source')]
  const before = planReview(graph, changes)
  const after = planReview(graph, changes, { inferredEdges: [{ from: 'source', to: 'guide' }] })
  assert.equal(before.clearsIfUnchangedCount, 4)
  const item = (plan, id) => plan.items.find((i) => i.id === id)
  assert.deepEqual(item(after, 'guide').inferredInputs, ['source'])
  for (const id of ['guide', 'reader', 'last']) {
    assert.deepEqual([item(after, id).clearsIfUnchanged, item(after, id).clearance], [false, 'uncertified'], id)
  }
  assert.equal(item(after, 'other').clearance, 'certified')
  assert.equal(after.clearsIfUnchangedCount, 1)
  assert.equal(after.uncertifiedIfUnchangedCount, 3)
  // The tier, the path, the action and the order are the ones without the guess.
  const kept = ({ id, tier, action, shortestPath, reasons, needsConfirmation }) => ({ id, tier, action, shortestPath, reasons, needsConfirmation })
  assert.deepEqual(after.items.map(kept), before.items.map(kept))
})

test('EG-23: an affected guess, a must-check item and an alternative follow the same rule', () => {
  const graph = { scope: 'w', complete: true, nodes: [node('a'), node('b', 'a'), node('c', 'b'), node('d', 'c'), node('e', 'b')] }
  // `b` is only affected, not changed itself after the update of `a`.
  const plan = planReview(graph, [update('a')], { inferredEdges: [{ from: 'e', to: 'c' }] })
  assert.deepEqual(plan.items.map((i) => [i.id, i.clearance]), [['b', null], ['c', 'uncertified'], ['d', 'uncertified'], ['e', 'certified']])
  // A must-check item shows the guess and does not spoil what follows it.
  const must = planReview(graph, [update('a')], { inferredEdges: [{ from: 'c', to: 'b' }] })
  assert.deepEqual(must.items.map((i) => [i.id, i.inferredInputs.length, i.clearance]),
    [['b', 1, null], ['c', 0, 'certified'], ['d', 0, 'certified'], ['e', 0, 'certified']])

  const alt = (id, ...groups) => ({ scope: 'w', id, version: '1', groups })
  const any = (...ids) => ({ mode: 'any-of', inputs: ids.map((id) => ({ id, consumedVersion: '1' })) })
  const alternatives = { scope: 'w', complete: true, nodes: [alt('s'), alt('t'), alt('b', any('s')), alt('x', any('b', 't'), any('b'))] }
  const deleted = [update('s'), { scope: 'w', id: 't', kind: 'delete', from: '1' }]
  const plain = planReview(alternatives, deleted).items.at(-1)
  const guessed = planReview(alternatives, deleted, { inferredEdges: [{ from: 's', to: 'x' }] }).items.at(-1)
  assert.deepEqual([plain.clearance, guessed.clearance, guessed.action], ['certified', 'uncertified', plain.action])
})

test('EG-23: a long chain below a hidden guess is walked without recursion', () => {
  const nodes = [node('0'), node('g')]
  for (let i = 1; i < 6000; i++) nodes.push(node(String(i), String(i - 1)))
  const plan = planReview({ scope: 'w', complete: true, nodes }, [update('0'), update('g')], { inferredEdges: [{ from: 'g', to: '2' }] })
  assert.equal(plan.clearsIfUnchangedCount, 0)
  assert.equal(plan.uncertifiedIfUnchangedCount, 5998)
})

// --- P0-7: Markdown that silently hid links ---------------------------------

test('EG-23: a fence opened inside a list item closes, so later links survive', () => {
  for (const [open, close] of [
    ['- ```sh', '  ```'], ['* ~~~', '  ~~~'], ['1. ```sh', '   ```'], ['10. ```sh', '    ```'], ['12) ```', '```'],
    ['- - ```', '    ```'], ['  - ```sh', '    ```'], ['- ```sh', '     ```'], ['-\t```sh', '\t```'],
    ['- item\n\n  ```sh', '  ```'], ['10. item\n\n    ```sh', '    ```'], ['- a\n  - b\n\n    ```sh', '    ```'],
  ]) {
    const result = scan({ 'doc.md': `${open}\n    [code](ignored.md)\n${close}\n\n[a](a.md)`, 'a.md': '', 'ignored.md': '' })
    assert.deepEqual(pairs(result.explicitEdges), ['a.md -> doc.md'], open)
    assert.deepEqual(result.unresolved, [], open)
    assert.equal(result.graph.complete, true, open)
  }
})

test('EG-23: text that leaves a list fence is still read, and the fence is reported', () => {
  const result = scan({ 'doc.md': '- ```sh\n[a](a.md)\n```\n[b](b.md)', 'a.md': '', 'b.md': '' })
  assert.deepEqual(pairs(result.explicitEdges), ['a.md -> doc.md', 'b.md -> doc.md'])
  assert.deepEqual(issues(result), ['doc.md:1:unsupported-syntax'])
})

test('EG-23: an unclosed fence or comment is reported at its opening line', () => {
  for (const [text, line] of [
    ['one\n```sh\n[a](a.md)', 2], ['- ```sh\n  [a](a.md)\n', 1], ['~~~\n```\n', 1],
    ['one\n\n<!-- note\n[a](a.md)', 3], ['<!--', 1],
  ]) {
    const result = scan({ 'doc.md': text, 'a.md': '' })
    assert.deepEqual(issues(result), [`doc.md:${line}:unsupported-syntax`], text)
    assert.equal(result.graph.complete, false, text)
  }
  const closed = scan({ 'doc.md': '<!-->\n[a](a.md)\n<!-- x\n\ny -->\n[b](b.md)', 'a.md': '', 'b.md': '' })
  assert.deepEqual(pairs(closed.explicitEdges), ['a.md -> doc.md', 'b.md -> doc.md'])
  assert.deepEqual(closed.unresolved, [])
  // In a paragraph, a comment cannot cross a blank line: the later text is visible.
  const inline = scan({ 'doc.md': 'text <!-- open\n\n[a](a.md)\n\n<!-- end -->', 'a.md': '' })
  assert.deepEqual(pairs(inline.explicitEdges), ['a.md -> doc.md'])
  assert.deepEqual(issues(inline), ['doc.md:1:unsupported-syntax'])
})

test('EG-23: a link with a bare space is reported and never guesses another file', () => {
  for (const text of ['[r](Q3 report.md)', '![r](Q3 report.md)', '[r](<Q3 report.md> x)', '[r]: Q3 report.md', '[r](Q3 report.md "t")']) {
    const result = scan({ 'doc.md': `intro\n${text}`, 'report.md': '', 'Q3 report.md': '' })
    assert.deepEqual(result.explicitEdges, [], text)
    if (!text.includes('<')) assert.deepEqual(result.inferredEdges, [], text)
    assert.deepEqual(issues(result), ['doc.md:2:unsupported-syntax'], text)
  }
  // A real link beside or inside the broken one survives, and the line is reported once.
  const mixed = scan({ 'doc.md': '[r](Q3 report.md) [a](a.md) [open', 'a.md': '', 'report.md': '' })
  assert.deepEqual(pairs(mixed.explicitEdges), ['a.md -> doc.md'])
  assert.deepEqual(issues(mixed), ['doc.md:1:unsupported-syntax'])
  // Text after a target makes the definition invalid, so its link is only a guess.
  const trailing = scan({ 'doc.md': '[r]: a.md and more\n\n[x][r]', 'a.md': '' })
  assert.deepEqual([pairs(trailing.explicitEdges), pairs(trailing.inferredEdges)], [[], ['a.md -> doc.md']])
  assert.deepEqual(issues(trailing), ['doc.md:1:unsupported-syntax'])
  // A bracketed note that only looks like a definition keeps its link.
  const note = scan({ 'doc.md': '[Budget]: see [schedule](a.md)', 'a.md': '' })
  assert.deepEqual(pairs(note.explicitEdges), ['a.md -> doc.md'])
  assert.equal(note.graph.complete, true)
})

test('EG-23: links in front matter are guesses, and missing ones are reported', () => {
  const result = scan({
    'doc.md': ['---', 'source: "[[Other Note]]"', 'links:', '  - "[[notes/deep|Deep]]"', '  - "[a](my%20file.md)"',
      'gone: "[[Nowhere]]"', 'matrix: [[1, 2]]', '---', 'Body'].join('\n'),
    'Other Note.md': '', 'notes/deep.md': '', 'my file.md': '',
  })
  assert.deepEqual(result.explicitEdges, [])
  assert.deepEqual(result.inferredEdges.map((e) => [e.from, e.kind, e.line]), [
    ['Other Note.md', 'markdown-frontmatter', 2], ['my file.md', 'markdown-frontmatter', 5], ['notes/deep.md', 'markdown-frontmatter', 4],
  ])
  assert.deepEqual(issues(result), ['doc.md:6:missing-target'])
})

test('EG-23: local file links outside the folder are reported', () => {
  for (const text of ['[x](file:///srv/a.csv)', '![x](FILE:///srv/a.png)', '[x][r]\n\n[r]: file:///srv/a.csv', '[x](C:/data/a.csv)',
    '<file:///srv/a.csv>', '<a href="file:///srv/a.csv">x</a>']) {
    const result = scan({ 'doc.md': text })
    assert.deepEqual(issues(result), ['doc.md:1:outside-root'], text)
  }
  assert.deepEqual(scan({ 'doc.md': '[x](https://example.org/a.csv) <https://example.org> <mailto:a@example.org>' }).unresolved, [])
})

test('EG-23: HTML links and images in Markdown are guesses or reports, never silent', () => {
  const result = scan({
    'docs/doc.md': ['<a href="my%20page.md">x</a>', "<img src='pic.png' alt=\"a > b\">", '<img', '  alt="x"', '  src=wide.png', '/>',
      '<source srcset="one.png 1x, two.png 2x">', '<img src="gone.png"><img src="also-gone.png">', '<a href="../../up.md">x</a>',
      '<a href="https://example.org/x.md">y</a> <a href="#top">z</a> <img data-src="lazy.md">', '`<img src="code.png">`',
      '<!-- <img src="comment.png"> -->', '[x](gone.md) <a href="gone.md">x</a>'].join('\n'),
    'docs/my page.md': '', 'docs/pic.png': '', 'docs/wide.png': '', 'docs/one.png': '', 'docs/two.png': '', 'page.md': '',
  })
  assert.deepEqual(result.explicitEdges, [])
  assert.deepEqual(result.inferredEdges.map((e) => [e.from, e.kind, e.line]), [
    ['docs/my page.md', 'markdown-prose', 1], ['docs/one.png', 'markdown-prose', 7], ['docs/pic.png', 'markdown-prose', 2],
    ['docs/two.png', 'markdown-prose', 7], ['docs/wide.png', 'markdown-prose', 5],
  ])
  assert.deepEqual(issues(result), ['docs/doc.md:8:missing-target', 'docs/doc.md:9:outside-root', 'docs/doc.md:13:missing-target'])
})

test('EG-23: links nested in a label are both found', () => {
  const result = scan({ 'doc.md': '[a [x](b.md)](d.md) and [[![i](e.png)](f.md)](g.md)', 'b.md': '', 'd.md': '', 'e.png': '', 'f.md': '', 'g.md': '' })
  assert.deepEqual(result.explicitEdges.map((e) => e.from), ['b.md', 'd.md', 'e.png', 'f.md', 'g.md'])
})

test('EG-23: file names with letters outside ASCII are guessed in prose', () => {
  const result = scan({ 'doc.md': 'Based on résumé.md and data/数据.csv; 见source.md的内容', 'résumé.md': '', 'data/数据.csv': '', 'source.md': '' })
  assert.deepEqual(result.inferredEdges.map((e) => e.from), ['data/数据.csv', 'résumé.md', 'source.md'])
})

test('EG-23: deep nesting and long lines stay bounded and never throw a raw error', () => {
  const n = 20_000
  const nested = `${'['.repeat(n)}![i](a.png)${'](a.md)'.repeat(n)}`
  const cases = [nested, '['.repeat(n), `${'['.repeat(n)}${']'.repeat(n)}`, '[a]('.repeat(n), '[a](<'.repeat(n), '[a](b ('.repeat(n),
    '[a](b c '.repeat(n), `${'[a](b c '.repeat(n)}${')'.repeat(n)}`, '[['.repeat(n), 'x'.repeat(4 * n), `${'x.'.repeat(n)}!`, '<a '.repeat(n), '<a href="'.repeat(n), '\\['.repeat(n)]
  const start = performance.now()
  for (const text of cases) {
    const result = scan({ 'doc.md': text, 'a.md': '', 'a.png': '' })
    if (text === nested) assert.deepEqual(pairs(result.explicitEdges), ['a.md -> doc.md', 'a.png -> doc.md'])
  }
  const elapsed = performance.now() - start
  assert.ok(elapsed < 10_000, `long lines took ${Math.round(elapsed)} ms`)
})

// --- CLI --------------------------------------------------------------------

const river = {
  'readings.csv': 'a\n1\n', 'totals.csv': 'a\n1\n', Makefile: 'totals.csv: readings.csv\n\tbuild\n',
  'summary.md': '[t](totals.csv)', 'note.md': 'Uses readings.csv.', 'sites.md': '# Sites', 'chart.png': 'png', 'briefing.docx': 'docx',
}

test('EG-23: --help explains flags, JSON shapes and words, and exits 0', () => {
  for (const args of [['--help'], ['-h'], ['checklist', '--help'], ['compare', '-h'], ['checklist', 'missing', '--help']]) {
    const run = cli(...args)
    assert.equal(run.status, 0)
    assert.equal(run.stderr, '')
    for (const word of ['checklist', 'compare', '--changed', '--changes', '--confirmations', '--assume-complete', '--json', '"confirm"', '"reject"',
      '"scope"', 'mustCheck', 'afterUpstream', 'blocked', 'needs confirmation', 'not certified', 'Not read']) {
      assert.ok(run.stdout.includes(word), word)
    }
  }
})

test('EG-23: the checklist names files it did not read', () => withTempDir((dir) => {
  writeFiles(dir, river)
  const text = cli('checklist', dir, '--changed', 'readings.csv')
  assert.equal(text.status, 0)
  assert.match(text.stdout, /^2 must check first; 0 clear if unchanged; 1 not certified; 0 blocked;/m)
  assert.match(text.stdout, /^mustCheck: "note.md" \(needs confirmation\) — confirmInput;/m)
  assert.match(text.stdout, /^afterUpstream: "summary.md" — none;.*not certified/m)
  assert.ok(text.stdout.includes('\nNot read, so not checked: 2 files ("briefing.docx", "chart.png"). They may also depend on the change.\n'))
  const json = JSON.parse(cli('checklist', dir, '--changed', 'readings.csv', '--json').stdout)
  assert.deepEqual(json.discovery, {
    truncated: { files: false, bytes: false }, unresolved: [],
    unread: ['briefing.docx', 'chart.png', 'readings.csv', 'totals.csv'].map((file) => ({ file, kind: 'unsupported-format' })),
  })
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `x${i}.txt`), '')
  assert.ok(cli('checklist', dir, '--changed', 'readings.csv').stdout.includes(
    'Not read, so not checked: 8 files ("briefing.docx", "chart.png", "x0.txt", "x1.txt", "x2.txt", and 3 more).'))
}))

test('EG-23: zeros are never printed alone', () => withTempDir((dir) => {
  writeFiles(dir, river)
  const none = cli('checklist', dir).stdout
  assert.match(none, /^No changed file given\. Add --changed <file> or run compare <old-dir> <new-dir>\.$/m)
  assert.match(none, /^0 must check first;/m)
  assert.doesNotMatch(none, /No link to the changed file/)
  const alone = cli('checklist', dir, '--changed', 'sites.md').stdout
  assert.match(alone, /^No link to the changed file was found\. This does not prove that nothing uses it\.$/m)
  assert.match(alone, /^Not read, so not checked: 4 files/m)
  assert.doesNotMatch(alone, /No changed file given/)
  // Always present in JSON, also when the scan found no problem.
  writeFiles(dir, { 'only/a.md': '' })
  assert.deepEqual(JSON.parse(cli('checklist', path.join(dir, 'only'), '--json').stdout).discovery,
    { truncated: { files: false, bytes: false }, unresolved: [], unread: [] })
}))

test('EG-23: unresolved references are named', () => withTempDir((dir) => {
  writeFiles(dir, { 'a.md': Array.from({ length: 7 }, (_, i) => `[x](gone-${i}.md)`).join('\n') })
  const { stdout } = cli('checklist', dir, '--changed', 'a.md')
  assert.match(stdout, /^Incomplete scan \(truncated: none; 7 unresolved\)$/m)
  assert.equal(stdout.match(/^ {2}"a\.md":\d missing-target$/gm).length, 5)
  assert.match(stdout, /^ {2}\.\.\. and 2 more$/m)
}))

test('EG-23: an item with a changed guess names it in the text', () => withTempDir((dir) => {
  writeFiles(dir, { 'method.md': '', 'source.md': '', 'notes.md': '[m](method.md)', 'guide.md': '[n](notes.md), after source.md' })
  const { stdout } = cli('checklist', dir, '--changed', 'method.md', '--changed', 'source.md', '--assume-complete')
  assert.match(stdout, /^1 must check first; 0 clear if unchanged; 1 not certified;/m)
  assert.match(stdout, /^afterUpstream: "guide.md" — none;.*"source.md"/m)
}))

test('EG-23: --changed accepts common spellings of the same file', () => withTempDir((dir) => {
  writeFiles(dir, { 'sub/a.md': '', 'sub/b.md': '[a](a.md)', './x': '' })
  const plan = (...args) => JSON.parse(cli('checklist', dir, ...args, '--json').stdout)
  const expected = plan('--changed', 'sub/a.md')
  assert.deepEqual(expected.items.map((i) => i.id), ['sub/b.md'])
  for (const args of [['--changed', './sub/a.md'], ['--changed=sub/a.md'], ['--changed=./sub//a.md'], ['--changed', path.join(dir, 'sub', 'a.md')],
    ['--changed', 'sub/a.md', '--changed', './sub/a.md'], ['--changed', 'sub/a.md', '--changed=sub/a.md']]) {
    assert.deepEqual(plan(...args), expected, args.join(' '))
  }
}))

test('EG-23: JSON files may carry a byte-order mark and use the = form', () => withTempDir((dir) => {
  writeFiles(dir, { 'docs/a.md': '# A', 'docs/b.md': 'See a.md.' })
  const changes = path.join(dir, 'changes.json')
  const confirmations = path.join(dir, 'confirmations.json')
  fs.writeFileSync(changes, '\uFEFF' + JSON.stringify([{ scope: 'workspace', id: 'a.md', from: sha('# A'), to: '2' }]))
  fs.writeFileSync(confirmations, '\uFEFF' + JSON.stringify({ confirm: [{ from: 'a.md', to: 'b.md' }] }))
  const run = cli('checklist', path.join(dir, 'docs'), `--changes=${changes}`, `--confirmations=${confirmations}`, '--json')
  assert.equal(run.status, 0, run.stderr)
  const [item] = JSON.parse(run.stdout).items
  assert.deepEqual([item.id, item.needsConfirmation], ['b.md', false])
}))

test('EG-23: every failure prints a fixed hint and no caller value', () => withTempDir((dir) => {
  writeFiles(dir, { 'docs/a.md': '', 'secret.json': 'not json', 'graph.json': '{"scope":"w","complete":false,"nodes":[]}' })
  const docs = path.join(dir, 'docs')
  const seen = new Set()
  for (const args of [
    [], ['secret-command'], ['checklist'], ['checklist', docs, '--secret'], ['checklist', docs, '--changed'], ['checklist', docs, '--changed='],
    ['checklist', docs, '--changed', 'secret.md'], ['checklist', docs, '--changed', '../secret.json'], ['checklist', docs, 'secret-extra'],
    ['checklist', path.join(dir, 'secret-folder')], ['checklist', docs, '--changes', path.join(dir, 'secret.json')],
    ['checklist', docs, '--confirmations', path.join(dir, 'secret.json')], ['checklist', path.join(dir, 'secret.json')],
    ['checklist', docs, '--json', '--changes', 'x', '--changes', 'secret'], ['checklist', path.join(dir, 'graph.json'), '--assume-complete'],
    ['checklist', path.join(dir, 'graph.json'), '--changed', 'secret'],
  ]) {
    const run = cli(...args)
    assert.equal(run.status, 2, args.join(' '))
    assert.equal(run.stdout, '')
    assert.match(run.stderr, /^Invalid checklist input\. .+ Usage: open-evidence-graph checklist /)
    assert.ok(!run.stderr.includes('secret') && !run.stderr.includes(dir), run.stderr)
    seen.add(run.stderr)
  }
  assert.ok(seen.size >= 8, 'each cause has its own hint')
  assert.match(cli('checklist', docs, '--changed', 'nope').stderr, /--changed must name a file inside the folder\./)
}))

// --- Review of 4aa37aa: Make variables, decoding, linear time ---------------

test('EG-23: a recipe that reads a Make variable is reported once per line and blocks a complete graph', () => {
  const files = { 'x.md': 'x', 'y.md': 'y', 'mid.md': '[y](y.md)', 'doc.md': 'doc' }
  const makefile = (recipe, before = 'SRC = x.md\n') => before + 'doc.md: mid.md' + recipe + '\n'
  for (const recipe of ['\n\tcat $(SRC) > doc.md', '\n\tcat ${SRC} $(SRC) > doc.md', '\n\tcat $S > doc.md', '\n\techo $$HOME; cat $(SRC:.md=.txt)',
    '\n\tcat $(shell ls x.md) > doc.md', '\n\tcat $$$(SRC) > doc.md', '\n\tcat $(dir $@)x.md > doc.md']) {
    const result = scan({ ...files, Makefile: makefile(recipe) })
    assert.deepEqual(issues(result), ['Makefile:3:unsupported-syntax'], recipe)
    assert.equal(result.graph.complete, false, recipe)
    const plan = planFor(result, 'x.md', 'y.md')
    assert.ok(plan.items.every((i) => i.clearance !== 'certified'), recipe)
  }
  // A continued recipe is reported at the line that holds the variable; one after ";" at the rule.
  assert.deepEqual(issues(scan({ ...files, Makefile: makefile('\n\tcat \\\n  $(SRC) \\\n  > doc.md') })), ['Makefile:4:unsupported-syntax'])
  assert.deepEqual(issues(scan({ ...files, Makefile: makefile(' ; cat $(SRC) > doc.md') })), ['Makefile:2:unsupported-syntax'])
  assert.deepEqual(issues(scan({ ...files, Makefile: makefile(' $(DEPS) ; cat $(SRC) > doc.md') })), ['Makefile:2:unsupported-syntax'])

  // Automatic variables name what the rule already declares, and $$ is for the shell.
  for (const recipe of ['cat $< $^ $+ $? $* $% $| > $@', 'cat $(<) $(^) $(+) $(?) $(*) > $(@)', 'cat ${<} > ${@}',
    'ls $(@D) $(@F) $(<D) $(<F) ${^D}', "awk '{print $$3, $$(NF), $${HOME}}' $< > $@"]) {
    const result = scan({ ...files, Makefile: makefile('\n\t' + recipe) })
    assert.deepEqual(result.unresolved, [], recipe)
    assert.equal(result.graph.complete, true, recipe)
  }
})

test('EG-23: a Make variable filled by a command blocks a complete graph', () => {
  const result = scan({ 'x.md': 'x', 'mid.md': '', 'doc.md': '', Makefile: 'V := $(shell cat x.md)\nexport V\ndoc.md: mid.md\n\techo "$$V" > $@\n' })
  assert.deepEqual(issues(result), ['Makefile:1:unsupported-syntax'])
  assert.equal(result.graph.complete, false)
})

test('EG-23: every POSIX assignment form is a variable, not a rule', () => {
  for (const operator of ['=', ':=', '::=', ':::=', '+=', '?=']) {
    for (const space of [' ', '']) {
      const result = scan({ Makefile: 'FOO' + space + operator + space + 'bar\n' })
      assert.deepEqual([result.unresolved, result.graph.nodes.map((n) => n.id), result.graph.complete], [[], ['Makefile'], true], operator)
    }
  }
  const scoped = scan({ Makefile: 'out.md: FOO :::= bar\n', 'out.md': '' })
  assert.deepEqual([scoped.unresolved, scoped.explicitEdges], [[], []])
})

test('EG-23: bytes that are not UTF-8 are reported as not text, never replaced', () => {
  const latin1 = (text) => Buffer.from(text, 'latin1')
  const cases = {
    'Makefile': latin1('r\xe9sum\xe9.md: a.md\n'),
    'bin.md': Buffer.from([0x80, 0x81, 0xfe, 0x82, 0xff, 0xc0, 0xaf]),
    'bom.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), latin1('caf\xe9')]),
    'cut.md': Buffer.from('é').subarray(0, 1),
    'doc.md': latin1('See r\xe9sum\xe9.md'),
    'package.json': latin1('{"main":"r\xe9sum\xe9.md"}'),
    'quotes.md': Buffer.from([0x93, 0x61, 0x2e, 0x6d, 0x64, 0x94]),
  }
  for (const [file, bytes] of Object.entries(cases)) {
    const result = scan({ [file]: bytes, 'résumé.md': '# R', 'a.md': '' })
    assert.deepEqual(result.unread, [{ file, kind: 'not-text' }], file)
    assert.equal(result.graph.complete, false, file)
    assert.deepEqual([result.explicitEdges, result.inferredEdges], [[], []], file)
    assert.equal(result.graph.nodes.find((n) => n.id === file).version, sha(bytes), file)
  }
  // The replacement character itself is valid UTF-8.
  assert.deepEqual(scan({ 'ok.md': 'a \uFFFD b' }).unread, [])
})

test('EG-23: a UTF-16 mark decides the encoding when few bytes are NUL', () => {
  const text = '这是关于河流流量数据的说明文档，请参阅方法文件。'.repeat(8) + '[方法](a.md)'
  const files = {
    'be.md': Buffer.concat([Buffer.from([0xfe, 0xff]), utf16(text, true)]),
    'le.md': Buffer.concat([Buffer.from([0xff, 0xfe]), utf16(text)]),
  }
  const result = scan({ ...files, 'a.md': '' })
  assert.deepEqual(result.unread, [])
  assert.deepEqual(pairs(result.explicitEdges), ['a.md -> be.md', 'a.md -> le.md'])
  assert.equal(result.graph.complete, true)
})

test('EG-23: a saved result cannot claim full coverage beside a limit or an unresolved link', () => {
  const found = scan({ 'a.md': '', 'doc.md': 'See a.md.' })
  assert.equal(found.graph.complete, true)
  const request = { confirm: [{ from: 'a.md', to: 'doc.md' }] }
  assert.equal(confirmInferredEdges(found, request).graph.complete, true)
  const { unread, ...saved } = found
  for (const gap of [{ truncated: { files: true, bytes: false } }, { truncated: { files: false, bytes: true } },
    { unresolved: [{ file: 'doc.md', line: 1, kind: 'missing-target' }] }]) {
    for (const base of [found, saved]) {
      assert.throws(() => confirmInferredEdges({ ...base, ...gap }, request), { message: 'invalid options' })
      const open = { ...base, ...gap, graph: { ...found.graph, complete: false } }
      assert.equal(confirmInferredEdges(open, request).graph.complete, false)
    }
  }
})

test('EG-23: a link destination is not read as an HTML tag, but a label still is', () => {
  for (const text of ['[a](<dir/file?x=1 href=bar.md>)', '![a](<dir/file?x=1 src=bar.md>)', '[[a](<dir/file?x=1 href=bar.md>)](<dir/file?y href=bar.md>)']) {
    const result = scan({ 'doc.md': text, 'dir/file': '' }, {})
    assert.deepEqual(pairs(result.explicitEdges), ['dir/file -> doc.md'], text)
    assert.deepEqual(result.unresolved, [], text)
  }
  const label = scan({ 'doc.md': '[<img src="pic.png">](target.md) <img src="gone.png">', 'pic.png': '', 'target.md': '' })
  assert.deepEqual([pairs(label.explicitEdges), pairs(label.inferredEdges)], [['target.md -> doc.md'], ['pic.png -> doc.md']])
  assert.deepEqual(issues(label), ['doc.md:1:missing-target'])
})

test('EG-23: package.json lines are found from their section on', () => {
  const result = scan({ 'package.json': JSON.stringify({
    description: 'about "a"', a: 'b', dependencies: { a: 'file:./gone', 'q"\\': 'file:./gone' }, devDependencies: { a: 'file:./gone' }, main: './é.js',
  }, null, 2) })
  assert.deepEqual(issues(result), [5, 6, 9, 11].map((line) => 'package.json:' + line + ':missing-target'))
})

// Each input took one to four seconds at 4aa37aa, because its time grew faster
// than its length. The best of three runs keeps a busy machine from failing it.
const LINEAR = {
  'closed labels in a code span': { 'doc.md': '`' + '[a]]'.repeat(20_000) + '`' },
  'angle destinations before one closer': { 'doc.md': '[a](<'.repeat(20_000) + '>' },
  'parenthesis titles before one closer': { 'doc.md': '[a](b ('.repeat(20_000) + ')' },
  'code spans that never close': { 'doc.md': Array.from({ length: 1600 }, (_, i) => '`'.repeat(i + 1)).join(' ') },
  'package.json with many dependencies': {
    'package.json': JSON.stringify({ dependencies: Object.fromEntries(Array.from({ length: 16_000 }, (_, i) => ['dep-' + i, 'file:./a.js'])) }, null, 2), 'a.js': '',
  },
  'a path of parent folders': { 'doc.md': '../'.repeat(160_000) },
  'a Makefile line of spaces': { Makefile: 'a' + ' '.repeat(80_000) + 'b\n' },
  'a Makefile prerequisite list of spaces': { Makefile: 'a: b' + ' '.repeat(80_000) + 'c\n' },
}
for (const [name, entries] of Object.entries(LINEAR)) {
  test('EG-23: time stays linear for ' + name, () => {
    let best = Infinity
    for (let run = 0; run < 3 && best >= 250; run++) {
      const start = performance.now()
      scan(entries)
      best = Math.min(best, performance.now() - start)
    }
    assert.ok(best < 250, name + ' took ' + Math.round(best) + ' ms')
  })
}

test('EG-23: the linear readers give the same answers as before', () => {
  const inferred = (text) => scan({ 'doc.md': text, 'a.md': '', 'b.md': '' }, {}).inferredEdges.map((e) => e.from)
  const t = '`'
  // Runs of another length, an escaped first backtick and a closer inside a longer run.
  assert.deepEqual(inferred(t + t + ' a.md ' + t + ' b.md ' + t + t), ['a.md', 'b.md'])
  assert.deepEqual(scan({ 'doc.md': t + '[x](a.md)' + t + t + ' [y](b.md) ' + t, 'a.md': '', 'b.md': '' }, {}).explicitEdges, [])
  assert.deepEqual(pairs(scan({ 'doc.md': '\\' + t + t + '[x](a.md)' + t + ' ' + t + t + t + ' [y](b.md)', 'a.md': '', 'b.md': '' }, {}).explicitEdges), ['b.md -> doc.md'])
  assert.deepEqual(inferred(t + 'x]] [[a.md]] b.md' + t), ['b.md'])
  // Escaped closers do not end a destination or a title.
  for (const text of ['[x](<a.md> "q \\" q")', "[x](a.md 'q \\' q')", '[x](a.md (q \\) q))']) {
    assert.deepEqual(pairs(scan({ 'doc.md': text, 'a.md': '' }).explicitEdges), ['a.md -> doc.md'], text)
  }
})

test('EG-23: --help states what the scan skips and what --assume-complete asserts', () => {
  const help = cli('--help').stdout.replace(/\s+/g, ' ')
  for (const text of ['Dot-folders and node_modules are skipped.', 'leaves out files that are already listed', 'discovery.unread lists every one',
    'fenced code', 'names with spaces']) assert.ok(help.includes(text), text)
})

test('EG-23: Make recipe wildcards and conditional shell calls block a complete graph', () => {
  const files = { 'style.md': '# S', 'outline.md': '[s](style.md)', 'chapters/01.md': '# 1', 'chapters/02.md': '# 2', 'book.md': '' }
  for (const recipe of ['cat chapters/*.md > book.md', 'cat chapters/0?.md > book.md', 'cat *.md > $@']) {
    const result = scan({ ...files, Makefile: 'book.md: outline.md\n\t' + recipe + '\n' })
    assert.deepEqual(issues(result), ['Makefile:2:unsupported-syntax'], recipe)
    assert.equal(result.graph.complete, false, recipe)
    const plan = planFor(result, 'chapters/01.md', 'style.md')
    assert.ok(plan.items.every((i) => i.clearance !== 'certified'), recipe)
  }
  const cond = scan({ 'x.md': '1', 'mid.md': '', 'doc.md': '', Makefile: 'ifeq ($(shell cat x.md),1)\ndoc.md: mid.md\nendif\n' })
  assert.deepEqual(issues(cond), ['Makefile:1:unsupported-syntax'])
  assert.equal(cond.graph.complete, false)
})
