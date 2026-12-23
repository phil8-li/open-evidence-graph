#!/usr/bin/env node
// Static server for the explorer demo. Zero dependencies.
//
//   node demo/serve.mjs [port]      (default 4173)
//
// Bound to 127.0.0.1 only. Serves `demo/**`, `index.js` and `src/*.js` and
// nothing else: no directory listing, no path traversal, no symlink escape.

import { createServer } from 'node:http'
import { realpath, readFile, stat } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveAllowedPath } from './allowlist.js'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 4173
const MAX_FILE_BYTES = 4 * 1024 * 1024

const demoDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = await realpath(join(demoDir, '..'))
const allowedRoots = [join(repoRoot, 'demo') + sep, join(repoRoot, 'src') + sep]
const allowedFiles = new Set([join(repoRoot, 'index.js')])

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

function parsePort(argument) {
  if (argument === undefined) return DEFAULT_PORT
  if (!/^\d{1,5}$/.test(argument)) return null
  const port = Number(argument)
  return port <= 65535 ? port : null
}

function send(response, status, headers, body) {
  response.writeHead(status, { ...SECURITY_HEADERS, ...headers })
  response.end(body)
}

function sendText(response, status, text) {
  send(response, status, { 'Content-Type': 'text/plain; charset=utf-8' }, `${text}\n`)
}

/** Only loopback names are accepted, so a rebound DNS name cannot read the files. */
function isLoopbackHost(header, port) {
  if (typeof header !== 'string') return false
  return header === `${HOST}:${port}` || header === `localhost:${port}` || header === HOST || header === 'localhost'
}

async function handle(request, response, port) {
  if (!isLoopbackHost(request.headers.host, port)) return sendText(response, 403, 'forbidden')

  const resolved = resolveAllowedPath(request.url, request.method)
  if (!resolved.ok) {
    const headers = resolved.status === 405 ? { Allow: 'GET, HEAD' } : {}
    return send(
      response,
      resolved.status,
      { 'Content-Type': 'text/plain; charset=utf-8', ...headers },
      resolved.status === 405 ? 'method not allowed\n' : resolved.status === 400 ? 'bad request\n' : 'not found\n',
    )
  }
  if (resolved.redirect !== undefined) {
    return send(response, 302, { Location: resolved.redirect, 'Content-Type': 'text/plain; charset=utf-8' }, 'found\n')
  }

  let real
  try {
    real = await realpath(join(repoRoot, resolved.path))
  } catch {
    return sendText(response, 404, 'not found')
  }
  // The allowlist decided on the request text; this decides on the file itself,
  // so a symlink inside an allowed directory cannot point anywhere else.
  if (!allowedFiles.has(real) && !allowedRoots.some((root) => real.startsWith(root))) {
    return sendText(response, 404, 'not found')
  }

  let body
  try {
    const info = await stat(real)
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return sendText(response, 404, 'not found')
    body = await readFile(real)
  } catch {
    return sendText(response, 404, 'not found')
  }
  const headers = { 'Content-Type': resolved.type, 'Content-Length': body.length }
  send(response, 200, headers, request.method === 'HEAD' ? undefined : body)
}

const port = parsePort(process.argv[2])
if (port === null || process.argv.length > 3) {
  process.stderr.write('usage: node demo/serve.mjs [port]\n')
  process.exit(2)
}

const server = createServer((request, response) => {
  const bound = server.address()
  handle(request, response, bound && typeof bound === 'object' ? bound.port : port).catch(() => {
    if (!response.headersSent) sendText(response, 500, 'internal error')
    else response.end()
  })
})
server.requestTimeout = 10_000
server.headersTimeout = 10_000

server.on('error', (error) => {
  process.stderr.write(`cannot start server: ${error.code ?? 'error'}\n`)
  process.exit(1)
})

server.listen(port, HOST, () => {
  const bound = server.address()
  process.stdout.write(`open-evidence-graph explorer: http://${HOST}:${bound.port}/demo/\n`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
    // Idle keep-alive sockets would otherwise hold the process open.
    server.closeAllConnections()
  })
}
