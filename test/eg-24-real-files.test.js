// EG-24: 30 real files from real programs. Checks the corpus itself, then that
// no scan, plan, command or comparison of it is wrong and certain.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { compareDirectories, discoverGraph } from '../discover.js'
import { planReview } from '../index.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PATH = path.join(ROOT_DIR, 'cli.js')
const BASE = path.join(ROOT_DIR, 'test', 'fixtures', 'real-files')
const FILES = path.join(BASE, 'files')
const manifest = JSON.parse(fs.readFileSync(path.join(BASE, 'manifest.json'), 'utf8'))
const idOf = (entry) => entry.path.replace(/^files\//, '')
const allIds = manifest.files.map(idOf).sort()

// The formats that the scan reads. Everything else must be reported.
const isParsed = (id) => /(?:\.md|(?:^|\/)(?:Makefile|package\.json))$/.test(id)
const allUnread = allIds.filter((id) => !isParsed(id))

const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })

function planFor({ graph, inferredEdges }, id) {
  const { version } = graph.nodes.find((n) => n.id === id)
  return planReview(graph, [{ scope: graph.scope, id, from: version, to: 'changed' }], { inferredEdges })
}

// Read every member of a zip archive through its central directory.
function unzip(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]))
  assert.notEqual(end, -1, 'not a zip archive')
  const members = []
  let at = buffer.readUInt32LE(end + 16)
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50)
    const method = buffer.readUInt16LE(at + 10)
    const size = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength)
    const local = buffer.readUInt32LE(at + 42)
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    const data = buffer.subarray(start, start + size)
    members.push({ name, data: method === 0 ? data : zlib.inflateRawSync(data) })
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32)
  }
  return members
}

test('EG-24: the manifest lists exactly the 30 files on disk, with matching bytes', () => {
  assert.equal(manifest.fileCount, 30)
  assert.equal(manifest.files.length, 30)
  assert.equal(new Set(manifest.files.map((f) => f.id)).size, 30)
  const onDisk = fs.readdirSync(FILES, { recursive: true }).map((name) => name.split(path.sep).join('/'))
    .filter((name) => fs.lstatSync(path.join(FILES, name)).isFile()).sort()
  assert.deepEqual(onDisk, allIds)
  let total = 0
  for (const entry of manifest.files) {
    const data = fs.readFileSync(path.join(BASE, entry.path))
    assert.equal(data.length, entry.bytes, entry.path)
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), entry.sha256, entry.path)
    total += data.length
  }
  assert.equal(total, manifest.totalBytes)
  assert.ok(total < 1024 * 1024)
  // Git must not change line endings, or the hashes stop matching.
  assert.match(fs.readFileSync(path.join(BASE, '.gitattributes'), 'utf8'), /^files\/\*\* -text$/m)
})

test('EG-24: every file has a program, a source and a license that is present', () => {
  for (const file of manifest.licenseFiles) assert.ok(fs.statSync(path.join(BASE, file)).size > 100, file)
  for (const entry of manifest.files) {
    for (const key of ['program', 'command', 'source', 'license', 'expected_behavior']) assert.ok(entry[key]?.length > 0, `${entry.path} ${key}`)
    assert.match(entry.license, /^(?:CC0-1\.0|MIT|Apache-2\.0)/)
    if (entry.license !== 'CC0-1.0') {
      assert.ok(manifest.licenseFiles.includes(entry.license_file), entry.path)
      const text = fs.readFileSync(path.join(BASE, entry.license_file), 'utf8')
      assert.match(text, entry.license.startsWith('Apache') ? /Apache License/ : /Permission is hereby granted/)
    }
    if (entry.source_url !== null) assert.ok(entry.source_url.startsWith('https://github.com/') && entry.source_url.includes(entry.commit))
    if (entry.notice_file) assert.ok(manifest.licenseFiles.includes(entry.notice_file))
  }
})

test('EG-24: no file holds a local path, a file URL or an email address', () => {
  const leak = /\/Users\/|\/home\/\w|[A-Z]:\\Users\\|\/var\/folders|\/private\/|\/tmp\/|file:\/\/|localhost|127\.0\.0\.1|\.local\b|\.corp\b|[\w.+-]+@[\w-]+\.[a-z]{2,}/i
  let archives = 0
  for (const entry of manifest.files) {
    const data = fs.readFileSync(path.join(BASE, entry.path))
    const parts = [{ name: 'raw', data }]
    if (/\.(?:docx|xlsx|odt|ods)$/.test(entry.path)) {
      const members = unzip(data)
      assert.ok(members.some((m) => /\.xml$/.test(m.name)), entry.path)
      archives++
      parts.push(...members)
    }
    for (const { name, data: bytes } of parts) {
      for (const encoding of ['latin1', 'utf16le']) {
        const found = bytes.toString(encoding).match(leak)
        assert.equal(found, null, `${entry.path} ${name} ${encoding}: ${found?.[0]}`)
      }
    }
  }
  assert.equal(archives, 8)
})

test('EG-24: the whole corpus gives the recorded links and an exact unread list', () => {
  const result = discoverGraph(FILES, { assumeComplete: true })
  assert.deepEqual(result.unread, allUnread.map((file) => ({ file, kind: 'unsupported-format' })))
  assert.equal(allUnread.length, 19)
  assert.equal(result.graph.complete, false)
  for (const entry of manifest.files) {
    assert.equal(result.graph.nodes.find((n) => n.id === idOf(entry)).version, entry.sha256)
  }
  const explicit = result.explicitEdges.filter((e) => !e.to.startsWith('public/')).map((e) => [e.from, e.to, e.kind])
  assert.deepEqual(explicit, [
    ['notebook/analysis_files/analysis_1_1.png', 'notebook/analysis.md', 'markdown-image'],
    ['river/Makefile', 'river/totals.csv', 'make-rule'],
    ['river/chart.png', 'river/summary.md', 'markdown-image'],
    ['river/method.md', 'river/briefing.md', 'markdown-wikilink'],
    ['river/method.md', 'river/summary.md', 'markdown-reference-link'],
    ['river/method.md', 'windows/notes.md', 'markdown-link'],
    ['river/readings.csv', 'river/totals.csv', 'make-prerequisite'],
    ['river/summary.md', 'river/briefing.md', 'markdown-link'],
    ['river/totals.csv', 'river/Makefile#all', 'make-prerequisite'],
    ['river/totals.csv', 'river/summary.md', 'markdown-link'],
  ])
  assert.deepEqual(result.inferredEdges.map((e) => [e.from, e.to, e.kind]), [
    ['river-v2/readings.csv', 'river-v2/field-note.md', 'markdown-prose'],
    ['river/readings.csv', 'notebook/analysis.md', 'markdown-code-span'],
    ['river/totals.csv', 'river/Makefile#clean', 'make-recipe'],
  ])
  assert.deepEqual([...new Set(result.unresolved.map((u) => u.file))], ['public/make/Makefile', 'public/pkg/package.json', 'public/readme/README.md'])
})

test('EG-24: the public Makefile, README and package.json report what they cannot resolve', () => {
  const { unresolved } = discoverGraph(path.join(FILES, 'public'))
  const lines = (file) => unresolved.filter((u) => u.file === file).map((u) => `${u.line}:${u.kind}`)
  assert.deepEqual(lines('readme/README.md'), ['3:missing-target', '4:missing-target', '8:missing-target', '30:missing-target', '30:missing-target', '38:missing-target'])
  // Two export targets and three import targets.
  assert.deepEqual(lines('pkg/package.json').map((s) => s.split(':')[1]), Array(5).fill('missing-target'))
  const make = lines('make/Makefile')
  assert.equal(make.length, 17)
  assert.ok(make.includes('82:unsupported-syntax'), 'the suffix rule .c.o is reported')
})

test('EG-24: real package imports become links when their files exist', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-24-'))
  try {
    fs.copyFileSync(path.join(FILES, 'public/pkg/package.json'), path.join(work, 'package.json'))
    const targets = ['source/index.d.ts', 'source/index.js', 'source/vendor/ansi-styles/index.js', 'source/vendor/supports-color/browser.js', 'source/vendor/supports-color/index.js']
    for (const file of targets) {
      fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true })
      fs.writeFileSync(path.join(work, file), '')
    }
    const result = discoverGraph(work)
    assert.deepEqual(result.explicitEdges.map((e) => e.from), targets)
    assert.deepEqual(result.explicitEdges.filter((e) => e.kind === 'package-import').length, 3)
    assert.deepEqual(result.unresolved, [])
    for (const file of targets) assert.deepEqual(planFor(result, file).items.map((i) => i.id), ['package.json'])
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

// What really uses each source, from the way the files were made. A scan can
// miss one of these, but it must then name the file as not read.
const TRUTH = {
  'river/readings.csv': ['river/totals.csv', 'river/readings-table.html', 'river/readings.xlsx', 'river/method.docx', 'river/chart.png',
    'river/summary.md', 'river/briefing.md', 'river/briefing.docx', 'river/briefing.odt', 'river/briefing.rtf', 'river/briefing.pdf',
    'river/briefing-scan.pdf', 'notebook/analysis.ipynb', 'notebook/analysis.md', 'notebook/analysis_files/analysis_1_1.png',
    'web/saved-page.html', 'odf/readings.ods'],
  'river/Makefile': ['river/totals.csv', 'river/summary.md', 'river/briefing.md'],
  'river/method.md': ['river/summary.md', 'river/briefing.md', 'windows/notes.md'],
  'river/chart.png': ['river/summary.md', 'river/briefing.md', 'web/saved-page.html'],
  'notebook/analysis_files/analysis_1_1.png': ['notebook/analysis.md'],
  'notebook/analysis.ipynb': ['notebook/analysis_files/analysis_1_1.png'],
}

test('EG-24: no change to any of the 30 files gives a wrong and certain answer', () => {
  const result = discoverGraph(FILES, { assumeComplete: true })
  const unread = new Set(result.unread.map((entry) => entry.file))
  for (const id of allIds) {
    const plan = planFor(result, id)
    const listed = new Set(plan.items.map((i) => i.id))
    assert.equal(plan.complete, false, id)
    assert.ok(plan.items.every((i) => !i.clearsIfUnchanged && i.clearance !== 'certified' && !i.provenInvalid), id)
    for (const user of TRUTH[id] ?? []) assert.ok(listed.has(user) || unread.has(user), `${id} is used by ${user}`)
    assert.ok(!listed.has('river/sites.md'), 'an unrelated file is never listed')
  }
  // The same corpus, one folder at a time, as a person would scan it.
  for (const folder of ['river', 'river-v2', 'notebook', 'web', 'windows', 'odf', 'public', 'public/make', 'public/readme', 'public/pkg']) {
    const part = discoverGraph(path.join(FILES, folder), { assumeComplete: true })
    assert.equal(part.graph.complete, false, folder)
    assert.ok(part.unread.length + part.unresolved.length > 0, folder)
    for (const { id } of part.graph.nodes) assert.equal(planFor(part, id).clearsIfUnchangedCount, 0, `${folder} ${id}`)
  }
})

test('EG-24: the command names a gap for every one of the 30 files', () => {
  for (const id of allIds) {
    const run = cli('checklist', FILES, '--changed', id, '--assume-complete')
    assert.equal(run.status, 0, id)
    assert.match(run.stdout, /^\d+ must check first; 0 clear if unchanged;/m, id)
    assert.match(run.stdout, /^Not read, so not checked: \d+ files \(/m, id)
    assert.match(run.stdout, /^Incomplete scan \(truncated: none; \d+ unresolved\)$/m, id)
    if (/^0 must check first; 0 clear if unchanged; 0 not certified; 0 blocked/m.test(run.stdout)) {
      assert.match(run.stdout, /^No link to the changed file was found\. This does not prove that nothing uses it\.$/m, id)
    }
    assert.doesNotMatch(run.stdout, /; certified/, id)
    assert.ok(!run.stdout.includes(FILES), id)
  }
  const plan = JSON.parse(cli('checklist', path.join(FILES, 'river'), '--changed', 'readings.csv', '--assume-complete', '--json').stdout)
  assert.equal(plan.complete, false)
  assert.equal(plan.clearsIfUnchangedCount, 0)
  assert.equal(plan.discovery.unread.length, 11)
})

test('EG-24: comparing the real river folder with its correction is right and honest', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-24-'))
  try {
    fs.cpSync(path.join(FILES, 'river'), path.join(work, 'new'), { recursive: true })
    fs.cpSync(path.join(FILES, 'river-v2'), path.join(work, 'new'), { recursive: true })
    const result = compareDirectories(path.join(FILES, 'river'), path.join(work, 'new'))
    assert.deepEqual(result.changed.map((c) => c.id), ['readings.csv'])
    assert.deepEqual([result.added, result.removed], [['field-note.md'], []])
    assert.deepEqual(result.unchangedDerived, ['totals.csv', 'summary.md', 'briefing.md'])
    const known = new Set([...result.plan.items.map((i) => i.id), ...result.unread.map((u) => u.file)])
    for (const user of TRUTH['river/readings.csv']) if (user.startsWith('river/')) assert.ok(known.has(user.slice(6)), user)
    assert.equal(result.plan.clearsIfUnchangedCount, 0)
    assert.ok(!known.has('sites.md') && !known.has('method.md'))

    // Backwards, and against an unrelated folder: still no certificate and no deletion.
    for (const [from, to] of [[path.join(work, 'new'), path.join(FILES, 'river')], [FILES, path.join(FILES, 'river')], [path.join(FILES, 'river'), path.join(FILES, 'notebook')]]) {
      const other = compareDirectories(from, to)
      assert.equal(other.plan.clearsIfUnchangedCount, 0)
      assert.ok(other.plan.items.every((i) => !i.provenInvalid))
    }
    const { stdout } = cli('compare', path.join(FILES, 'river'), path.join(work, 'new'))
    assert.match(stdout, /^Not read, so not checked: 9 files \("briefing-scan\.pdf", "briefing\.docx", "briefing\.odt", "briefing\.pdf", "briefing\.rtf", and 4 more\)\. They may also depend on the change\.$/m)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
