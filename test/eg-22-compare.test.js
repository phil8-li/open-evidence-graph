// EG-22: Compare two versions of a folder (`compareDirectories`, `cli.js compare`).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareDirectories } from '../discover.js'
import * as core from '../index.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PATH = path.join(ROOT_DIR, 'cli.js')
const CORPUS = path.join(ROOT_DIR, 'test', 'fixtures', 'real-files', 'files')

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')
const cli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' })
const ids = (items) => items.map((item) => item.id)
const byId = (result, id) => result.plan.items.find((item) => item.id === id)

function writeFiles(root, entries) {
  fs.mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

function withFolders(before, after, fn) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-22-'))
  try {
    const v1 = path.join(work, 'v1')
    const v2 = path.join(work, 'v2')
    writeFiles(v1, before)
    writeFiles(v2, after)
    return fn(v1, v2, work)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const compare = (before, after, options) => withFolders(before, after, (v1, v2) => compareDirectories(v1, v2, options))

test('EG-22: changed files lead to an ordered plan and to outputs that were not rebuilt', () => {
  const shared = {
    'totals.csv': 'old totals', Makefile: 'totals.csv: data.csv\n\tbuild\n', 'summary.md': '[t](totals.csv)',
    'sites.md': '# Sites', 'chart.png': 'png',
  }
  const result = compare({ ...shared, 'data.csv': '1' }, { ...shared, 'data.csv': '2' })
  assert.deepEqual(result.changed, [{ id: 'data.csv', oldVersion: sha('1'), newVersion: sha('2') }])
  assert.deepEqual([result.added, result.removed, result.possiblyMoved, result.notCompared], [[], [], [], []])
  assert.deepEqual(result.plan.items.map((i) => [i.id, i.tier]), [['totals.csv', 'mustCheck'], ['summary.md', 'afterUpstream']])
  assert.deepEqual(result.unchangedDerived, ['totals.csv', 'summary.md'])
  assert.equal(result.plan.complete, false)
  assert.equal(result.plan.clearsIfUnchangedCount, 0)

  // A rebuilt output still needs a look, but it is not called unchanged.
  const rebuilt = compare({ ...shared, 'data.csv': '1' }, { ...shared, 'data.csv': '2', 'totals.csv': 'new totals' })
  assert.deepEqual(ids(rebuilt.changed), ['data.csv', 'totals.csv'])
  assert.ok(ids(rebuilt.plan.items).includes('totals.csv'))
  assert.deepEqual(rebuilt.unchangedDerived, ['summary.md'])
})

test('EG-22: a changed recipe leads to the file that it builds', () => {
  const shared = { 'in.csv': 'x', 'out.csv': 'y', 'report.md': '[o](out.csv)' }
  const result = compare({ ...shared, Makefile: 'out.csv: in.csv\n\tsum\n' }, { ...shared, Makefile: 'out.csv: in.csv\n\tmean\n' })
  assert.deepEqual(ids(result.changed), ['Makefile'])
  assert.deepEqual(ids(result.plan.items), ['out.csv', 'report.md'])
})

test('EG-22: a removed file is lost access, never a deletion, and needs no review itself', () => {
  const result = compare(
    { 'raw.md': '1', 'a.md': '[raw](raw.md)', 'doc.md': '[a](a.md)', 'end.md': '[d](doc.md)' },
    { 'raw.md': '2', 'doc.md': '[a](a.md)', 'end.md': '[d](doc.md)' },
  )
  assert.deepEqual(result.removed, ['a.md'])
  assert.deepEqual(result.plan.items.map((i) => [i.id, i.action, i.provenInvalid]),
    [['doc.md', 'recoverVersion', false], ['end.md', 'waitForUpstream', false]])
  assert.deepEqual(byId(result, 'doc.md').shortestPath, ['a.md', 'doc.md'])
  assert.deepEqual(result.unchangedDerived, ['doc.md', 'end.md'])
  assert.doesNotMatch(JSON.stringify(result), /delete|provenInvalid":true|"certified"/)
  assert.deepEqual(result.discovery.new.unresolved, [{ file: 'doc.md', line: 1, kind: 'missing-target' }])
})

test('EG-22: the same content under another path is possibly moved', () => {
  const result = compare(
    { 'a.md': 'same', 'b.md': 'same', 'only.md': 'other', 'doc.md': '[a](a.md)' },
    { 'docs/b.md': 'same', 'docs/z.md': 'same', 'new.md': 'new', 'doc.md': '[a](docs/z.md)' },
  )
  assert.deepEqual(result.removed, ['a.md', 'b.md', 'only.md'])
  assert.deepEqual(result.added, ['docs/b.md', 'docs/z.md', 'new.md'])
  assert.deepEqual(result.possiblyMoved, [
    { from: 'a.md', to: 'docs/z.md', version: sha('same') }, { from: 'b.md', to: 'docs/b.md', version: sha('same') },
  ])
  assert.equal(byId(result, 'doc.md').tier, 'mustCheck')
})

test('EG-22: added files and new links ask for confirmation and never throw', () => {
  const result = compare(
    { 'data.csv': '1', 'kept.md': 'Nothing.', 'missing.md': '[x](gone.md)' },
    { 'data.csv': '2', 'kept.md': '[d](data.csv)', 'missing.md': '[x](gone.md)', 'note.md': 'Uses data.csv.', 'linked.md': '[n](note.md) [d](data.csv) [x](nowhere.md)', 'free.md': '' },
  )
  assert.deepEqual(result.added, ['free.md', 'linked.md', 'note.md'])
  assert.deepEqual(result.plan.items.map((i) => [i.id, i.tier, i.needsConfirmation, i.inferredInputs]).sort(), [
    ['kept.md', 'mustCheck', true, ['data.csv']],
    ['linked.md', 'mustCheck', true, ['data.csv', 'note.md']],
    ['note.md', 'mustCheck', true, ['data.csv']],
  ])
  assert.deepEqual(result.unchangedDerived, [])
})

test('EG-22: confirmations accept or discard the guessed links of the comparison', () => {
  const before = { 'data.csv': '1', 'old.md': 'Uses data.csv.' }
  const after = { ...before, 'data.csv': '2', 'note.md': 'Uses data.csv.', 'last.md': '[n](note.md)' }
  const pair = (to) => ({ from: 'data.csv', to })
  const result = compare(before, after, { confirmations: { confirm: [pair('note.md')], reject: [pair('old.md')] } })
  assert.deepEqual(result.plan.items.map((i) => [i.id, i.needsConfirmation, i.action]),
    [['note.md', false, 'reverify'], ['last.md', true, 'confirmInput']])
  for (const confirmations of [
    { confirm: [pair('nowhere.md')] }, { confirm: [pair('old.md'), pair('old.md')] },
    { confirm: [pair('old.md')], reject: [pair('old.md')] }, { confirmAll: true }, 'all', null, { confirm: 'all' },
  ]) assert.throws(() => compare(before, after, { confirmations }), { message: 'invalid options' })
  // A declared link is not a guess, so it cannot be rejected.
  assert.throws(() => compare({ 'a.md': '1', 'b.md': '[a](a.md)' }, { 'a.md': '2', 'b.md': '[a](a.md)' },
    { confirmations: { reject: [{ from: 'a.md', to: 'b.md' }] } }), { message: 'invalid options' })
})

test('EG-22: a Make target that becomes a file, or stops being one, is traced', () => {
  const Makefile = 'all: out.csv\n\nout.csv: in.csv\n\tbuild\n'
  const built = compare({ Makefile, 'in.csv': '1' }, { Makefile, 'in.csv': '2', 'out.csv': 'built' })
  assert.deepEqual(built.added, ['out.csv'])
  assert.deepEqual([built.removed, built.unchangedDerived], [[], []])
  assert.ok(ids(built.plan.items).includes('out.csv') && !ids(built.plan.items).includes('Makefile#out.csv'))
  const cleaned = compare({ Makefile, 'in.csv': '1', 'out.csv': 'built' }, { Makefile, 'in.csv': '1' })
  assert.deepEqual(cleaned.removed, ['out.csv'])
  assert.deepEqual([byId(cleaned, 'Makefile#all').action], ['recoverVersion'])
  // A target whose rule changed is not a changed file.
  const edited = compare({ Makefile: 'all: x\n\nx:\n\tone\n' }, { Makefile: 'all: x\n\nx:\n\ttwo\n' })
  assert.deepEqual(ids(edited.changed), ['Makefile'])
  assert.deepEqual(ids(edited.plan.items), ['Makefile#all'])
})

test('EG-22: a file that one scan could not read is neither changed nor removed', () => withFolders(
  { 'big.csv': 'x', 'link.md': 'text', 'sub/a.md': 'a', 'doc.md': '[b](big.csv) [l](link.md) [s](sub/a.md)', 'grown.csv': 'y'.repeat(200) },
  { 'big.csv': 'x'.repeat(200), 'doc.md': '[b](big.csv) [l](link.md) [s](sub/a.md)', 'grown.csv': 'y', 'use.md': '[g](grown.csv)' },
  (v1, v2) => {
    fs.symlinkSync('doc.md', path.join(v2, 'link.md'))
    fs.symlinkSync(path.join(v1, 'sub'), path.join(v2, 'sub'))
    const result = compareDirectories(v1, v2, { maxFileBytes: 100 })
    assert.deepEqual(result.notCompared, ['big.csv', 'grown.csv', 'link.md', 'sub/a.md'])
    assert.deepEqual([result.changed, result.removed, result.added], [[], [], ['use.md']])
    assert.deepEqual(result.plan.items.map((i) => [i.id, i.action]).sort(), [['doc.md', 'recoverVersion'], ['use.md', 'confirmInput']])
    assert.deepEqual([result.discovery.old.truncated.bytes, result.discovery.new.truncated.bytes], [true, true])
    const cut = compareDirectories(v1, v2, { maxFiles: 1 })
    assert.deepEqual([cut.removed, cut.added], [[], []])
    assert.equal(cut.discovery.new.truncated.files, true)
  },
))

test('EG-22: unread, unresolved and truncated keep both scans', () => {
  const result = compare({ 'a.md': '[x](gone.md)', 'old.pdf': '', 'both.png': '1' }, { 'a.md': '\n[y](gone.md)', 'both.png': '1', 'new.docx': '', 'odd.md': 'text\0' })
  const other = (file) => ({ file, kind: 'unsupported-format' })
  assert.deepEqual(result.unread, [other('both.png'), other('new.docx'), { file: 'odd.md', kind: 'not-text' }, other('old.pdf')])
  assert.deepEqual(result.discovery.old, {
    truncated: { files: false, bytes: false }, unresolved: [{ file: 'a.md', line: 1, kind: 'missing-target' }], unread: [other('both.png'), other('old.pdf')],
  })
  assert.deepEqual(result.discovery.new.unresolved, [{ file: 'a.md', line: 2, kind: 'missing-target' }])
})

test('EG-22: two equal folders and empty folders give an empty plan', () => {
  const files = { 'a.md': '', 'b.md': '[a](a.md)', 'c.csv': '' }
  const same = compare(files, files)
  assert.deepEqual([same.changed, same.added, same.removed, same.plan.items, same.unchangedDerived], [[], [], [], [], []])
  assert.equal(same.unread.length, 1)
  assert.equal(compare({}, {}).plan.totalCount, 0)
})

test('EG-22: options are read once, checked, and never leak; results are frozen', () => withFolders({ 'a.md': '1', 'b.md': 'a.md' }, { 'a.md': '2', 'b.md': 'a.md' }, (v1, v2, work) => {
  const once = (object) => {
    const seen = new Set()
    return new Proxy(object, {
      get(target, key, receiver) {
        if (Object.hasOwn(target, key)) {
          assert.ok(!seen.has(key), `${String(key)} read twice`)
          seen.add(key)
        }
        return Reflect.get(target, key, receiver)
      },
    })
  }
  const pair = { from: 'a.md', to: 'b.md' }
  const plain = { maxFiles: 10, maxFileBytes: 100, confirmations: { confirm: [pair] } }
  const result = compareDirectories(v1, v2, once({ ...plain, confirmations: once({ confirm: [once(pair)] }) }))
  assert.deepEqual(result, compareDirectories(v1, v2, plain))
  const stack = [result]
  while (stack.length) {
    const value = stack.pop()
    if (value === null || typeof value !== 'object') continue
    assert.ok(Object.isFrozen(value))
    stack.push(...Object.values(value))
  }
  assert.ok(!JSON.stringify(result).includes(work))
  for (const options of [null, [], { assumeComplete: true }, { assumeComplete: false }, { secret: 1 }, { maxFiles: -1 }, { maxFileBytes: 0.5 }]) {
    assert.throws(() => compareDirectories(v1, v2, options), { message: 'invalid options' })
  }
  for (const bad of [path.join(work, 'secret'), path.join(v1, 'a.md'), '', null, undefined, `${v1}\0`]) {
    assert.throws(() => compareDirectories(bad, v2), { message: 'invalid path' })
    assert.throws(() => compareDirectories(v1, bad), { message: 'invalid path' })
  }
  // The comparison needs the file system, so the browser-safe entry does not have it.
  assert.equal('compareDirectories' in core, false)
}))

test('EG-22: the comparison only reads', () => withFolders({ 'a.md': '1' }, { 'a.md': '2' }, (v1, v2, work) => {
  const list = () => fs.readdirSync(work, { recursive: true }).map((name) => `${name}:${fs.statSync(path.join(work, name)).mtimeMs}`).sort()
  const start = list()
  compareDirectories(v1, v2)
  cli('compare', v1, v2)
  assert.deepEqual(list(), start)
}))

// The stranger-b folders: v2 corrects one reading and adds a field note.
function withRiver(fn) {
  const names = ['Makefile', 'briefing.docx', 'briefing.md', 'chart.png', 'method.md', 'readings.csv', 'sites.md', 'summary.md', 'totals.csv']
  const v1 = Object.fromEntries(names.map((name) => [name, fs.readFileSync(path.join(CORPUS, 'river', name))]))
  const v2 = { ...v1 }
  for (const name of ['readings.csv', 'field-note.md']) v2[name] = fs.readFileSync(path.join(CORPUS, 'river-v2', name))
  return withFolders(v1, v2, fn)
}

test('EG-22: real files answer what changed, what needs review and what was not read', () => withRiver((v1, v2) => {
  const result = compareDirectories(v1, v2)
  assert.deepEqual(ids(result.changed), ['readings.csv'])
  assert.deepEqual([result.added, result.removed, result.possiblyMoved], [['field-note.md'], [], []])
  assert.deepEqual(ids(result.plan.items), ['totals.csv', 'field-note.md', 'summary.md', 'Makefile#all', 'Makefile#clean', 'briefing.md'])
  assert.deepEqual(result.plan.items.filter((i) => i.needsConfirmation).map((i) => i.id), ['field-note.md', 'Makefile#clean'])
  assert.deepEqual([byId(result, 'field-note.md').tier, byId(result, 'field-note.md').action], ['mustCheck', 'confirmInput'])
  assert.deepEqual(result.unchangedDerived, ['totals.csv', 'summary.md', 'briefing.md'])
  assert.deepEqual(result.unread.map((entry) => entry.file), ['briefing.docx', 'chart.png', 'readings.csv', 'totals.csv'])
  assert.equal(result.plan.clearsIfUnchangedCount, 0)
}))

test('EG-22: CLI compare prints the sections in plain words', () => withRiver((v1, v2) => {
  const { status, stdout, stderr } = cli('compare', v1, v2)
  assert.deepEqual([status, stderr], [0, ''])
  assert.ok(stdout.startsWith('Changed: 1 file\n  "readings.csv"\nAdded: 1 file\n  "field-note.md"\nRemoved: 0 files\n\nNeeds review: 2 to check first, 4 after that\n'))
  const lines = stdout.split('\n').filter((line) => /^(?:mustCheck|afterUpstream|blocked): /.test(line))
  assert.equal(lines.length, 6)
  assert.match(lines[0], /^mustCheck: "totals\.csv" — reverify;.*it did not change although "readings\.csv" did: it may be out of date$/)
  assert.match(lines[1], /^mustCheck: "field-note\.md" \(needs confirmation\) — confirmInput;.*confirm that it uses "readings\.csv"$/)
  assert.ok(stdout.endsWith('\nNot read, so not checked: 2 files ("briefing.docx", "chart.png"). They may also depend on the change.\n'))
  assert.doesNotMatch(stdout, /Scan warnings|"sites\.md"/)
  const json = cli('compare', v1, v2, '--json')
  assert.deepEqual(JSON.parse(json.stdout), JSON.parse(JSON.stringify(compareDirectories(v1, v2))))
}))

test('EG-22: CLI compare shows moves, lost files, limits of lists and scan warnings', () => {
  const many = Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`x${String(i).padStart(2, '0')}.txt`, String(i)]))
  withFolders({ 'a.md': 'same', 'doc.md': '[a](a.md)' }, { 'b/a.md': 'same', 'doc.md': '[a](a.md)', ...many }, (v1, v2) => {
    const { stdout } = cli('compare', v1, v2)
    assert.match(stdout, /^Removed: 1 file\n {2}"a\.md"\n {2}possibly moved: "a\.md" -> "b\/a\.md" \(same content\)$/m)
    assert.match(stdout, /^Added: 24 files$/m)
    assert.match(stdout, /^ {2}\.\.\. and 4 more \(use --json for the full list\)$/m)
    assert.match(stdout, /^mustCheck: "doc\.md" — recoverVersion;.*although "a\.md" is gone: it may be out of date$/m)
    assert.match(stdout, /^Not read, so not checked: 23 files \("x00\.txt", .*"x04\.txt", and 18 more\)/m)
    assert.match(stdout, /^Scan warnings: .*\nNew folder \(truncated: none; 1 unresolved\)\n {2}"doc\.md":1 missing-target$/m)
  })
  withFolders({ 'a.md': '' }, { 'a.md': '' }, (v1, v2) => {
    const { stdout } = cli('compare', v1, v2)
    assert.match(stdout, /^No file changed or disappeared, so there is nothing to trace\.$/m)
    assert.match(stdout, /^Not read, so not checked: no other files in the scanned folders \(dot-folders and node_modules are skipped\)\.$/m)
  })
  withFolders({ 'a.md': '1' }, { 'a.md': '2' }, (v1, v2) => {
    assert.match(cli('compare', v1, v2).stdout, /^No link to a changed or removed file was found\. This does not prove that nothing uses it\.$/m)
  })
})

test('EG-22: CLI compare applies confirmations', () => withRiver((v1, v2, work) => {
  const file = path.join(work, 'decisions.json')
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({
    confirm: [{ from: 'readings.csv', to: 'field-note.md' }], reject: [{ from: 'totals.csv', to: 'Makefile#clean' }],
  }))
  for (const args of [['--confirmations', file], [`--confirmations=${file}`]]) {
    const { plan } = JSON.parse(cli('compare', v1, v2, ...args, '--json').stdout)
    assert.equal(plan.needsConfirmationCount, 0)
    assert.deepEqual(ids(plan.items), ['totals.csv', 'field-note.md', 'summary.md', 'Makefile#all', 'briefing.md'])
  }
}))

test('EG-22: CLI compare refuses bad input with fixed hints', () => withFolders({ 'a.md': '' }, { 'a.md': '' }, (v1, v2, work) => {
  fs.writeFileSync(path.join(work, 'secret.json'), '{"confirm":[{"from":"secret","to":"a.md"}]}')
  fs.symlinkSync(v1, path.join(work, 'secret-link'))
  const refused = cli('compare', v1, v2, '--assume-complete')
  assert.equal(refused.status, 2)
  assert.equal(refused.stderr, 'Invalid compare input. compare never assumes complete coverage. Remove --assume-complete. ' +
    'Usage: open-evidence-graph compare <old-dir> <new-dir> [--confirmations <confirmations.json>] [--json]\n')
  for (const args of [
    [], [v1], [v1, v2, 'secret'], [v1, path.join(work, 'secret')], [path.join(work, 'secret.json'), v2], [path.join(work, 'secret-link'), v2],
    [v1, v2, '--changed', 'secret'], [v1, v2, '--secret'], [v1, v2, '--confirmations'], [v1, v2, '--confirmations', path.join(work, 'secret.json')],
    [v1, v2, '--confirmations', path.join(work, 'secret-missing.json')],
  ]) {
    const run = cli('compare', ...args)
    assert.equal(run.status, 2, args.join(' '))
    assert.equal(run.stdout, '')
    assert.match(run.stderr, /^Invalid compare input\. .+ Usage: open-evidence-graph compare /)
    assert.ok(!run.stderr.includes('secret') && !run.stderr.includes(work))
  }
}))

const NOT_COMPARED = 'Not compared (unreadable, oversized, or symlink in one or both folders)'
const NOTHING_CHANGED = 'No file changed or disappeared, so there is nothing to trace.'
const NOTHING_FOUND = 'No change was found in the files that both scans read.'

test('EG-22: a file over the size limit in both folders is named, never called unchanged', () => withFolders(
  { 'a.md': '', 'data.csv': 'a'.repeat(200), 'gone.csv': 'x'.repeat(200) }, { 'a.md': '', 'data.csv': 'b'.repeat(200), 'new.csv': 'y'.repeat(200) },
  (v1, v2) => {
    const result = compareDirectories(v1, v2, { maxFileBytes: 100 })
    // A path that only one folder has cannot be compared either.
    assert.deepEqual(result.notCompared, ['data.csv', 'gone.csv', 'new.csv'])
    assert.deepEqual([result.changed, result.added, result.removed, result.plan.items], [[], [], [], []])
    assert.ok(Object.isFrozen(result.notCompared))

    for (const [dir, letter] of [[v1, 'a'], [v2, 'b']]) {
      for (const name of fs.readdirSync(dir)) if (name !== 'a.md') fs.unlinkSync(path.join(dir, name))
      fs.writeFileSync(path.join(dir, 'data.csv'), letter.repeat(5 * 1024 * 1024 + 1))
    }
    const { status, stdout } = cli('compare', v1, v2)
    assert.equal(status, 0)
    assert.ok(stdout.includes(NOT_COMPARED + ': 1 file\n  "data.csv"\n'), stdout)
    assert.ok(stdout.includes('\n' + NOTHING_FOUND + '\n'), stdout)
    assert.ok(!stdout.includes(NOTHING_CHANGED) && !stdout.includes('No link to a changed'), stdout)
    assert.match(stdout, /^Scan warnings: /m)
  },
))

test('EG-22: a file that neither scan may read is named, never called unchanged', { skip: process.getuid?.() === 0 }, () => withFolders(
  { 'a.md': '', 'data.md': 'old', 'locked/b.md': 'old' }, { 'a.md': '', 'data.md': 'new', 'locked/b.md': 'new' },
  (v1, v2) => {
    const names = ['data.md', 'locked']
    const modes = (file, dir) => { for (const root of [v1, v2]) names.forEach((name, i) => fs.chmodSync(path.join(root, name), [file, dir][i])) }
    modes(0o000, 0o000)
    try {
      const result = compareDirectories(v1, v2)
      assert.deepEqual(result.notCompared, ['data.md', 'locked'])
      assert.deepEqual([result.changed, result.added, result.removed], [[], [], []])
      const { stdout } = cli('compare', v1, v2)
      assert.ok(stdout.includes(NOT_COMPARED + ': 2 files\n  "data.md"\n  "locked"\n'), stdout)
      assert.ok(stdout.includes('\n' + NOTHING_FOUND + '\n') && !stdout.includes(NOTHING_CHANGED), stdout)
    } finally {
      modes(0o600, 0o700)
    }
  },
))

test('EG-22: a folder that neither scan read in full is named beside the files below it', () => withFolders(
  { 'sub/a.md': 'a', 'sub/ ': 'old', ' ': 'old', 'b.md': '' }, { 'sub/ ': 'new', ' ': 'new', 'b.md': '' },
  // A blank name cannot be a node id, so the folder that holds it is named.
  (v1, v2) => {
    const { notCompared, removed } = compareDirectories(v1, v2)
    assert.deepEqual([notCompared, removed], [['.', 'sub', 'sub/a.md'], []])
  },
))

test('EG-22: a symbolic link in both folders is not compared, and no change is claimed for it', () => withFolders({ 'a.md': '', 'x.csv': '' }, { 'a.md': '', 'x.csv': '' }, (v1, v2) => {
  fs.symlinkSync('a.md', path.join(v1, 'link.md'))
  fs.symlinkSync('x.csv', path.join(v2, 'link.md'))
  assert.deepEqual(compareDirectories(v1, v2).notCompared, ['link.md'])
  const { stdout } = cli('compare', v1, v2)
  assert.ok(stdout.includes('\n' + NOTHING_FOUND + '\n') && !stdout.includes(NOTHING_CHANGED), stdout)
  // Without a known change, no file can "depend on the change".
  assert.match(stdout, /^Not read, so not checked: 1 file \("x\.csv"\)\.$/m)
}))
