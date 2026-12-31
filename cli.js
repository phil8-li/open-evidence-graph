#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { planReview } from './index.js'

const USAGE = {
  checklist: 'open-evidence-graph checklist <dir | snapshot.json> [--changed <id>] [--changes <changes.json>] ' +
    '[--confirmations <confirmations.json>] [--assume-complete] [--json]',
  compare: 'open-evidence-graph compare <old-dir> <new-dir> [--confirmations <confirmations.json>] [--json]',
}

const HELP = `Find the files that need review after a source changes. Reads only; writes nothing.

Usage:
  ${USAGE.checklist}
  ${USAGE.compare}

checklist  You know what changed: list the files that depend on it.
compare    You have two versions of a folder: find what changed, then list what needs review.

Flags:
  --changed <file>        A changed file, relative to the folder. Repeat it for more files.
  --changes <file>        JSON array of exact changes:
                          [{ "scope": "workspace", "id": "a.md", "from": "<old version>", "to": "<new version>" }]
  --confirmations <file>  JSON object that accepts or rejects guessed links:
                          { "confirm": [{ "from": "source.md", "to": "memo.md" }], "reject": [] }
                          "from" is the source and "to" is the file that uses it.
  --assume-complete       checklist only: you state that no link comes from outside the folder, and that
                          no dependency is hidden in fenced code, in skipped folders or in file names
                          with spaces in a sentence.
                          It has no effect while a file is unread or a link is unresolved.
  --json                  Print the full result as JSON.
  --help, -h              Print this text.

Words in the output:
  mustCheck           Check this item first. Something it uses changed or is gone.
  afterUpstream       Check this item only if an item before it changes.
  blocked             The first checks alone cannot clear this item.
  needs confirmation  The link is a guess, for example a file name in a sentence. Open the file and decide.
  not certified       Nothing proves that this item is up to date.
  Not read            The scan reads Markdown, package.json and Makefiles. It hashes every other file,
                      but cannot see what that file uses. Check those files by hand.
                      Dot-folders and node_modules are skipped. The scan does not list or hash them.
                      The text output leaves out files that are already listed as changed or for review.
                      With --json, discovery.unread lists every one (discovery.old and discovery.new
                      for compare).
  Makefile#name       A target in a Makefile, not a file on disk.
`

// Hints are fixed strings. They never contain a value that the caller typed.
class InputError extends Error {}

function attempt(hint, run) {
  try {
    return run()
  } catch (error) {
    throw error instanceof InputError ? error : new InputError(hint)
  }
}

function parse(command, args) {
  const paths = []
  const options = { changed: [], json: false, assumeComplete: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) {
      paths.push(arg)
      continue
    }
    if (arg === '--json') options.json = true
    else if (arg === '--assume-complete') {
      if (command === 'compare') throw new InputError('compare never assumes complete coverage. Remove --assume-complete.')
      options.assumeComplete = true
    } else {
      const equals = arg.indexOf('=')
      const flag = equals === -1 ? arg : arg.slice(0, equals)
      const known = command === 'compare' ? ['--confirmations'] : ['--changed', '--changes', '--confirmations']
      if (!known.includes(flag)) throw new InputError('A flag is not known. Run --help for the list.')
      const value = equals === -1 ? args[++i] : arg.slice(equals + 1)
      if (!value || (equals === -1 && value.startsWith('--'))) throw new InputError('A flag needs a value.')
      const name = flag.slice(2)
      if (name === 'changed') options.changed.push(value)
      else if (options[name] === undefined) options[name] = value
      else throw new InputError('Use --changes and --confirmations only once.')
    }
  }
  return { paths, options }
}

function readJson(file, hint) {
  // Some editors start a file with a byte-order mark.
  return attempt(hint, () => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
}

const readConfirmations = (file) => readJson(file, '--confirmations must name a readable JSON file.')

async function loadInput(input, options) {
  if (attempt('The first argument must be a folder or a snapshot file that exists.', () => statSync(input).isDirectory())) {
    const { discoverGraph, confirmInferredEdges } = await import('./discover.js')
    let found = attempt('The folder must be a real folder, not a symbolic link.',
      () => discoverGraph(input, { assumeComplete: options.assumeComplete }))
    if (options.confirmations) {
      const confirmations = readConfirmations(options.confirmations)
      found = attempt('--confirmations must list guessed links of this folder, each one once.',
        () => confirmInferredEdges(found, confirmations))
    }
    const { graph, inferredEdges, truncated, unresolved, unread } = found
    return { graph, inferredEdges, discovery: { truncated, unresolved, unread } }
  }
  if (options.confirmations || options.assumeComplete) {
    throw new InputError('--confirmations and --assume-complete work with a folder only.')
  }
  return { graph: readJson(input, 'The snapshot must be valid JSON.'), inferredEdges: [] }
}

// The exact id wins. For a folder, also accept other spellings of a path in it.
function findId(value, versions, folder) {
  if (versions.has(value)) return value
  if (folder !== null) {
    const posix = (file) => file.split(path.sep).join('/')
    for (const candidate of [
      path.posix.normalize(posix(value)),
      posix(path.relative(path.resolve(folder), path.resolve(value))),
    ]) if (versions.has(candidate)) return candidate
    throw new InputError('--changed must name a file inside the folder.')
  }
  throw new InputError('--changed must name an id in the snapshot.')
}

function changesFor(graph, options, folder) {
  const changes = options.changes ? readJson(options.changes, '--changes must name a readable JSON file.') : []
  if (!Array.isArray(changes)) throw new InputError('--changes must hold a JSON array.')
  const versions = attempt('The snapshot is not valid.', () => new Map(graph.nodes.map(n => [n.id, n.version])))
  for (const id of new Set(options.changed.map(value => findId(value, versions, folder)))) {
    const from = versions.get(id)
    changes.push({ scope: graph.scope, id, from, to: from === 'changed' ? 'changed-2' : 'changed' })
  }
  return changes
}

const quote = (value) => JSON.stringify(value)
const count = (n, word = 'file') => `${n} ${word}${n === 1 ? '' : 's'}`

function printItem(item, note = '') {
  const guess = item.needsConfirmation ? ' (needs confirmation)' : ''
  const route = item.shortestPath.map(quote)
  if (item.pathTruncated) route.splice(1, 0, '...')
  const names = item.inferredInputs.map(quote).join(', ')
  const plain = []
  if (item.needsConfirmation && names) plain.push(`confirm that it uses ${names}`)
  else if (names) plain.push(`it also names ${names}, so check that too`)
  if (item.tier === 'afterUpstream') {
    plain.push('check only if an item before it changes', item.clearance === 'certified' ? 'certified' : 'not certified')
  }
  if (note) plain.push(note)
  console.log(`${item.tier}: ${quote(item.id)}${guess} — ${item.action}; ` +
    `${item.reasons.join(', ')}; ${route.join(' -> ')}; downstream: ${item.downstreamAffected ?? 'not counted'}` +
    plain.map(text => `; ${text}`).join(''))
}

function printCoverage({ truncated, unresolved }, label = 'Incomplete scan') {
  const limits = Object.keys(truncated).filter(key => truncated[key])
  if (limits.length === 0 && unresolved.length === 0) return
  console.log(`${label} (truncated: ${limits.join(', ') || 'none'}; ${unresolved.length} unresolved)`)
  for (const { file, line, kind } of unresolved.slice(0, 5)) console.log(`  ${quote(file)}:${line} ${kind}`)
  if (unresolved.length > 5) console.log(`  ... and ${unresolved.length - 5} more`)
  if (truncated.files) console.log('  The file limit was reached. Some files were not scanned.')
  if (truncated.bytes) console.log('  At least one file is over the size limit and was not scanned.')
}

// Leave out files that the reader already sees as changed or listed.
function printUnread(unread, shown, traced) {
  const files = [...new Set(unread.map(entry => entry.file))].filter(file => !shown.has(file))
  if (files.length === 0) return false
  const names = files.slice(0, 5).map(quote)
  if (files.length > 5) names.push(`and ${files.length - 5} more`)
  console.log(`Not read, so not checked: ${count(files.length)} (${names.join(', ')}).` +
    (traced ? ` ${files.length === 1 ? 'It' : 'They'} may also depend on the change.` : ''))
  return true
}

function printChecklist(plan, changes) {
  const { discovery } = plan
  if (discovery) {
    printCoverage(discovery)
    if (changes.length === 0) console.log('No changed file given. Add --changed <file> or run compare <old-dir> <new-dir>.')
  }
  console.log(`${plan.mustCheckFirstCount} must check first; ${plan.clearsIfUnchangedCount} clear if unchanged; ` +
    `${plan.uncertifiedIfUnchangedCount} not certified; ${plan.blockedCount} blocked; ` +
    `up to ${plan.remainingIfChangedCount} remaining on this list if changed`)
  for (const item of plan.items) printItem(item)
  if (!discovery) return
  if (changes.length > 0 && plan.items.length === 0) {
    console.log('No link to the changed file was found. This does not prove that nothing uses it.')
  }
  printUnread(discovery.unread, new Set([...changes, ...plan.items].map(entry => entry.id)), changes.length > 0)
}

function printFiles(title, files) {
  console.log(`${title}: ${count(files.length)}`)
  for (const file of files.slice(0, 20)) console.log(`  ${quote(file)}`)
  if (files.length > 20) console.log(`  ... and ${files.length - 20} more (use --json for the full list)`)
}

function printComparison(result) {
  const changed = result.changed.map(entry => entry.id)
  const { plan } = result
  printFiles('Changed', changed)
  printFiles('Added', result.added)
  printFiles('Removed', result.removed)
  for (const { from, to } of result.possiblyMoved.slice(0, 20)) console.log(`  possibly moved: ${quote(from)} -> ${quote(to)} (same content)`)
  if (result.possiblyMoved.length > 20) console.log(`  ... and ${result.possiblyMoved.length - 20} more (use --json for the full list)`)
  if (result.notCompared.length) printFiles('Not compared (unreadable, oversized, or symlink in one or both folders)', result.notCompared)

  console.log(`\nNeeds review: ${plan.mustCheckFirstCount} to check first, ${plan.remainingIfChangedCount} after that`)
  const gone = new Set([...result.removed, ...result.notCompared])
  const same = new Set(result.unchangedDerived)
  for (const item of plan.items) {
    const root = item.shortestPath[0]
    printItem(item, !same.has(item.id) ? ''
      : `it did not change although ${quote(root)} ${gone.has(root) ? 'is gone' : 'did'}: it may be out of date`)
  }
  const { old, new: now } = result.discovery
  const traced = changed.length + result.removed.length > 0
  // Say that nothing changed only when both scans read every file that they met.
  const readAll = result.notCompared.length === 0 && [old, now].every(({ truncated, unresolved }) =>
    !truncated.files && !truncated.bytes && unresolved.every(({ kind }) => kind !== 'unreadable'))
  if (plan.items.length === 0) {
    console.log(traced ? 'No link to a changed or removed file was found. This does not prove that nothing uses it.'
      : readAll ? 'No file changed or disappeared, so there is nothing to trace.'
        : 'No change was found in the files that both scans read.')
  }

  console.log('')
  const shown = new Set([...changed, ...gone, ...plan.items.map(item => item.id)])
  if (!printUnread(result.unread, shown, traced || plan.items.length > 0)) {
    console.log('Not read, so not checked: no other files in the scanned folders (dot-folders and node_modules are skipped).')
  }

  if ([old, now].some(({ truncated, unresolved }) => truncated.files || truncated.bytes || unresolved.length)) {
    console.log('\nScan warnings: the lists above can be incomplete')
    printCoverage(old, 'Old folder')
    printCoverage(now, 'New folder')
  }
}

async function runChecklist(paths, options) {
  if (paths.length !== 1) throw new InputError('Give one folder or one snapshot file.')
  const { graph, inferredEdges, discovery } = await loadInput(paths[0], options)
  const changes = changesFor(graph, options, discovery ? paths[0] : null)
  const plan = attempt('The snapshot or a change is not valid. A change needs the scope, id and current version of its node.',
    () => planReview(graph, changes, { inferredEdges }))
  if (discovery) plan.discovery = discovery
  if (options.json) console.log(JSON.stringify(plan))
  else printChecklist(plan, changes)
}

async function runCompare(paths, options) {
  if (paths.length !== 2) throw new InputError('Give two folders: the old one, then the new one.')
  for (const dir of paths) {
    if (!attempt('Both arguments must be folders that exist.', () => statSync(dir).isDirectory())) {
      throw new InputError('Both arguments must be folders that exist.')
    }
  }
  const { compareDirectories } = await import('./discover.js')
  const confirmations = options.confirmations ? readConfirmations(options.confirmations) : undefined
  const hint = confirmations === undefined ? 'Both folders must be real folders, not symbolic links.'
    : 'Both folders must be real folders, and --confirmations must list guessed links of this comparison, each one once.'
  const result = attempt(hint, () => compareDirectories(...paths, { confirmations }))
  if (options.json) console.log(JSON.stringify(result))
  else printComparison(result)
}

const [command, ...args] = process.argv.slice(2)
try {
  if ([command, ...args].some(arg => arg === '--help' || arg === '-h')) console.log(HELP)
  else if (command === 'compare' || command === 'checklist') {
    const { paths, options } = parse(command, args)
    await (command === 'compare' ? runCompare : runChecklist)(paths, options)
  } else throw new InputError('The first word must be checklist or compare.')
} catch (error) {
  const name = command === 'compare' ? 'compare' : 'checklist'
  const hint = error instanceof InputError ? error.message : 'Run --help for the input format.'
  console.error(`Invalid ${name} input. ${hint} Usage: ${USAGE[name]}`)
  process.exitCode = 2
}
