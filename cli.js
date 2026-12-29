#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs'
import { planReview } from './index.js'

function parse(args) {
  const [command, path, ...flags] = args
  if (command !== 'checklist' || !path || path.startsWith('--')) throw new Error('invalid usage')
  const options = { changed: [], json: false, assumeComplete: false }
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]
    if (flag === '--json') options.json = true
    else if (flag === '--assume-complete') options.assumeComplete = true
    else {
      const value = flags[++i]
      if (!value || value.startsWith('--')) throw new Error('invalid usage')
      if (flag === '--changed') options.changed.push(value)
      else if (flag === '--changes' && !options.changes) options.changes = value
      else if (flag === '--confirmations' && !options.confirmations) options.confirmations = value
      else throw new Error('invalid usage')
    }
  }
  return { path, options }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

async function loadInput(path, options) {
  if (statSync(path).isDirectory()) {
    const { discoverGraph, confirmInferredEdges } = await import('./discover.js')
    let discovery = discoverGraph(path, { assumeComplete: options.assumeComplete })
    if (options.confirmations) {
      discovery = confirmInferredEdges(discovery, readJson(options.confirmations))
    }
    const { graph, inferredEdges, truncated, unresolved } = discovery
    return { graph, inferredEdges, discovery: { truncated, unresolved } }
  }
  if (options.confirmations || options.assumeComplete) throw new Error('invalid options')
  return { graph: readJson(path), inferredEdges: [] }
}

function changesFor(graph, options) {
  const changes = options.changes ? readJson(options.changes) : []
  if (!Array.isArray(changes)) throw new Error('invalid change')
  const versions = new Map(graph.nodes.map(n => [n.id, n.version]))
  for (const id of options.changed) {
    const from = versions.get(id)
    changes.push({ scope: graph.scope, id, from, to: from === 'changed' ? 'changed-2' : 'changed' })
  }
  return changes
}

function print(plan) {
  console.log(`${plan.mustCheckFirstCount} must check first; ${plan.clearsIfUnchangedCount} clear if unchanged; ` +
    `${plan.uncertifiedIfUnchangedCount} not certified; ${plan.blockedCount} blocked; ` +
    `up to ${plan.remainingIfChangedCount} remaining on this list if changed`)
  for (const item of plan.items) {
    const note = item.needsConfirmation ? ' (needs confirmation)' : ''
    const path = item.shortestPath.map(id => JSON.stringify(id))
    if (item.pathTruncated) path.splice(1, 0, '...')
    console.log(`${item.tier}: ${JSON.stringify(item.id)}${note} — ${item.action}; ` +
      `${item.reasons.join(', ')}; ${path.join(' -> ')}; downstream: ${item.downstreamAffected ?? 'not counted'}`)
  }
}

try {
  const { path, options } = parse(process.argv.slice(2))
  const { graph, inferredEdges, discovery } = await loadInput(path, options)
  const plan = planReview(graph, changesFor(graph, options), { inferredEdges })
  if (discovery && (discovery.truncated.files || discovery.truncated.bytes || discovery.unresolved.length)) {
    plan.discovery = discovery
    if (!options.json) {
      const limits = Object.keys(discovery.truncated).filter(key => discovery.truncated[key])
      console.log(`Incomplete scan (truncated: ${limits.join(', ') || 'none'}; ${discovery.unresolved.length} unresolved)`)
    }
  }
  if (options.json) console.log(JSON.stringify(plan))
  else print(plan)
} catch {
  console.error('Invalid checklist input. Usage: open-evidence-graph checklist <dir | snapshot.json> [--changed <id>] [--changes <changes.json>] [--confirmations <confirmations.json>] [--assume-complete] [--json]')
  process.exitCode = 2
}
