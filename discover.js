// EG-20: Optional Node-only workspace dependency discovery.
//
// Scans a local directory read-only and builds a versioned snapshot containing
// ONLY explicit relationships. Heuristic relationships (ambiguous wikilinks,
// file paths in prose/front matter/code spans, package.json scripts, Makefile
// recipes) are returned separately in `inferredEdges` and never enter `graph`
// until a caller explicitly passes them to `confirmInferredEdges`.
//
// Trust boundary: error messages are fixed strings and never contain caller
// paths, file names, node IDs, versions, scopes, option keys, or OS details.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readSnapshot, writeSnapshot } from './src/lifecycle.js'
import { isBudgetInteger, isNonEmptyCode, isRecord, readArray } from './src/validation.js'

const SCOPE = 'workspace'
const DEFAULT_MAX_FILES = 10_000
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

const DISCOVER_OPTION_KEYS = new Set(['maxFiles', 'maxFileBytes', 'assumeComplete'])
const DISCOVERY_KEYS = new Set(['graph', 'explicitEdges', 'inferredEdges', 'unresolved', 'truncated'])
const TRUNCATED_KEYS = new Set(['files', 'bytes'])
const EDGE_KEYS = new Set(['from', 'to', 'kind', 'line'])
const UNRESOLVED_KEYS = new Set(['file', 'line', 'kind'])
const CONFIRM_OPTION_KEYS = new Set(['confirm', 'reject'])

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.mkd'])
const MAKEFILE_NAMES = new Set(['Makefile', 'GNUmakefile', 'makefile'])
const SPECIAL_MAKE_TARGETS = new Set([
  '.PHONY',
  '.SUFFIXES',
  '.DEFAULT',
  '.PRECIOUS',
  '.INTERMEDIATE',
  '.NOTINTERMEDIATE',
  '.SECONDARY',
  '.SECONDEXPANSION',
  '.DELETE_ON_ERROR',
  '.IGNORE',
  '.LOW_RESOLUTION_TIME',
  '.SILENT',
  '.EXPORT_ALL_VARIABLES',
  '.NOTPARALLEL',
  '.ONESHELL',
  '.POSIX',
  '.NOEXPORT',
  '.MAKE',
])
const MAKE_DIRECTIVES = new Set([
  'ifeq',
  'ifneq',
  'ifdef',
  'ifndef',
  'else',
  'endif',
  'define',
  'endef',
  'undefine',
  'export',
  'unexport',
  'override',
  'private',
])
const MAKE_INCLUDES = new Set(['include', '-include', 'sinclude'])
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const URL_IN_TEXT_RE = /\b(?:https?|ftp|mailto|file|data):[^\s<>'"`)\]]+/gi
const PATH_TOKEN_RE = /[A-Za-z0-9._~/@+-]+/g
const HAS_EXTENSION_RE = /\/?[^/]+\.[A-Za-z0-9]{1,16}$/
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))/
const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/
const MAKE_VAR_ASSIGN_RE = /^([^:=\s][^:=]*?)\s*(?::::=|::=|:=|\+=|\?=|!=|=)/
const MAKE_UNSUPPORTED_RE = /[$%*?[]/

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function pairKey(from, to) {
  return `${from.length}:${from}:${to}`
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) deepFreeze(value[i])
    } else {
      for (const key of Object.keys(value)) deepFreeze(value[key])
    }
  }
  return value
}

function validateDirPath(dir) {
  if (typeof dir !== 'string' || dir.trim().length === 0 || dir.includes('\0')) {
    throw new Error('invalid path')
  }
  return path.resolve(dir)
}

function readDiscoverOptions(options) {
  let maxFiles = DEFAULT_MAX_FILES
  let maxFileBytes = DEFAULT_MAX_FILE_BYTES
  let assumeComplete = false
  if (options === undefined) return { maxFiles, maxFileBytes, assumeComplete }
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!DISCOVER_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }
  const { maxFiles: rawMaxFiles, maxFileBytes: rawMaxBytes, assumeComplete: rawAssume } = options
  if (rawMaxFiles !== undefined) {
    if (!isBudgetInteger(rawMaxFiles)) throw new Error('invalid options')
    maxFiles = rawMaxFiles
  }
  if (rawMaxBytes !== undefined) {
    if (!isBudgetInteger(rawMaxBytes)) throw new Error('invalid options')
    maxFileBytes = rawMaxBytes
  }
  if (rawAssume !== undefined) {
    if (typeof rawAssume !== 'boolean') throw new Error('invalid options')
    assumeComplete = rawAssume
  }
  return { maxFiles, maxFileBytes, assumeComplete }
}

function readFileNoFollow(fullPath, maxFileBytes) {
  let fd
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | NOFOLLOW_FLAG)
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return { status: 'skip' }
    if (st.size > maxFileBytes) return { status: 'too-large' }
    const chunks = []
    let total = 0
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, maxFileBytes + 1)))
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      total += n
      if (total > maxFileBytes) return { status: 'too-large' }
      chunks.push(Buffer.from(buf.subarray(0, n)))
    }
    return { status: 'ok', buffer: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) }
  } catch {
    return { status: 'unreadable' }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  }
}

function scanDirectory(rootDir, maxFiles, maxFileBytes, collector) {
  const unreadable = rel => collector.addUnresolved(rel || '.', 1, 'unreadable')
  const files = []
  const truncated = { files: false, bytes: false }
  let rootStat
  try {
    rootStat = fs.lstatSync(rootDir)
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      unreadable('.')
      return { files, truncated }
    }
    throw new Error('invalid path')
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('invalid path')
  }

  // Iterative pre-order DFS in ascending code-unit order.
  const stack = [{ kind: 'dir', abs: rootDir, rel: '' }]

  while (stack.length > 0) {
    const current = stack.pop()
    if (current.kind === 'file') {
      if (files.length >= maxFiles) {
        truncated.files = true
        return { files, truncated }
      }
      if (current.size > maxFileBytes) {
        truncated.bytes = true
        continue
      }
      const read = readFileNoFollow(current.abs, maxFileBytes)
      if (read.status === 'too-large') {
        truncated.bytes = true
        continue
      }
      if (read.status !== 'ok') {
        unreadable(current.rel)
        continue
      }
      files.push({
        rel: current.rel,
        version: sha256Hex(read.buffer),
        buffer: read.buffer,
      })
      continue
    }

    let names
    try {
      names = fs.readdirSync(current.abs)
    } catch {
      unreadable(current.rel)
      continue
    }
    names.sort(compareCodeUnits)

    const pending = []
    for (let i = 0; i < names.length; i++) {
      const name = names[i]
      if (name.includes('\0') || name.trim().length === 0) continue
      const childRel = current.rel === '' ? name : `${current.rel}/${name}`
      const childAbs = path.join(current.abs, name)
      let st
      try {
        st = fs.lstatSync(childAbs)
      } catch {
        unreadable(childRel)
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (name.startsWith('.') || name === 'node_modules') continue
        pending.push({ kind: 'dir', abs: childAbs, rel: childRel })
      } else if (st.isFile()) {
        pending.push({ kind: 'file', abs: childAbs, rel: childRel, size: st.size })
      }
    }

    // Push in reverse so the earliest code-unit entry is popped first.
    for (let i = pending.length - 1; i >= 0; i--) {
      stack.push(pending[i])
    }
  }

  return { files, truncated }
}

function isBinaryBuffer(buffer) {
  const limit = Math.min(buffer.length, 8192)
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true
  }
  return false
}

function fileCategory(rel) {
  const base = path.posix.basename(rel)
  if (base === 'package.json') return 'package'
  const ext = path.posix.extname(base).toLowerCase()
  if (MAKEFILE_NAMES.has(base) || ext === '.mk') return 'makefile'
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  return 'other'
}

function addToIndex(map, key, value) {
  let list = map.get(key)
  if (list === undefined) {
    list = []
    map.set(key, list)
  }
  if (!list.includes(value)) list.push(value)
}

function dirOf(rel) {
  const idx = rel.lastIndexOf('/')
  return idx === -1 ? '' : rel.slice(0, idx)
}

// Resolve a POSIX path relative to `baseDir` (which is relative to root, '' for root).
// Returns `{ status: 'ok', rel }`, `{ status: 'outside' }`, or `{ status: 'invalid' }`.
function resolveInsideRoot(baseDir, rawTarget) {
  if (typeof rawTarget !== 'string' || rawTarget.length === 0 || rawTarget.includes('\0')) {
    return { status: 'invalid' }
  }
  if (rawTarget.startsWith('/')) return { status: 'outside' }
  const joined = baseDir === '' ? rawTarget : `${baseDir}/${rawTarget}`
  const normalized = path.posix.normalize(joined)
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { status: 'outside' }
  }
  const clean = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  if (clean === '' || clean === '.') return { status: 'ok', rel: '.' }
  return { status: 'ok', rel: clean }
}

function trimTokenPunctuation(token) {
  let start = 0
  let end = token.length
  while (start < end) {
    const ch = token[start]
    if (ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') start++
    else break
  }
  while (end > start) {
    const ch = token[end - 1]
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') end--
    else break
  }
  return token.slice(start, end)
}

function stripFragmentAndQuery(raw) {
  let end = raw.length
  const hash = raw.indexOf('#')
  if (hash !== -1 && hash < end) end = hash
  const query = raw.indexOf('?')
  if (query !== -1 && query < end) end = query
  return raw.slice(0, end)
}

function safeDecodeUri(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function createCollector() {
  const explicit = new Map()
  const inferred = new Map()
  const unresolved = []

  function recordEdge(map, from, to, kind, line) {
    if (from === to) return
    const key = pairKey(from, to)
    const prev = map.get(key)
    if (prev === undefined || line < prev.line || (line === prev.line && compareCodeUnits(kind, prev.kind) < 0)) {
      map.set(key, { from, to, kind, line })
    }
  }

  return {
    addExplicit(from, to, kind, line) {
      recordEdge(explicit, from, to, kind, line)
    },
    addInferred(from, to, kind, line) {
      recordEdge(inferred, from, to, kind, line)
    },
    addUnresolved(file, line, kind) {
      unresolved.push({ file, line, kind })
    },
    finalize() {
      // Explicit wins on the same (from, to) pair.
      for (const key of explicit.keys()) {
        inferred.delete(key)
      }
      const sortEdges = (a, b) =>
        compareCodeUnits(a.from, b.from) ||
        compareCodeUnits(a.to, b.to) ||
        a.line - b.line ||
        compareCodeUnits(a.kind, b.kind)
      const explicitEdges = [...explicit.values()].sort(sortEdges)
      const inferredEdges = [...inferred.values()].sort(sortEdges)
      unresolved.sort(
        (a, b) =>
          compareCodeUnits(a.file, b.file) ||
          a.line - b.line ||
          compareCodeUnits(a.kind, b.kind),
      )
      return { explicitEdges, inferredEdges, unresolved }
    },
  }
}

// Resolve a heuristic file token in prose, front matter, code spans, scripts, or recipes.
function resolveHeuristicToken(token, baseDir, ctx) {
  const cleaned = trimTokenPunctuation(stripFragmentAndQuery(token))
  if (cleaned.length === 0 || cleaned.includes('://') || cleaned.startsWith('/')) return null
  if (!cleaned.includes('/') && !HAS_EXTENSION_RE.test(cleaned)) return null

  const rel = resolveInsideRoot(baseDir, cleaned)
  if (rel.status === 'ok' && rel.rel !== '.' && ctx.fileSet.has(rel.rel)) return rel.rel

  if (!cleaned.startsWith('./') && !cleaned.startsWith('../')) {
    const fromRoot = resolveInsideRoot('', cleaned)
    if (fromRoot.status === 'ok' && fromRoot.rel !== '.' && ctx.fileSet.has(fromRoot.rel)) {
      return fromRoot.rel
    }
    if (!cleaned.includes('/')) {
      const matches = ctx.byBasename.get(cleaned)
      if (matches !== undefined && matches.length === 1) return matches[0]
    }
  }
  return null
}

function scanTextForInferredPaths(text, fileRel, baseDir, line, kind, ctx, collector) {
  if (text.length === 0) return
  const withoutUrls = text.replace(URL_IN_TEXT_RE, ' ')
  PATH_TOKEN_RE.lastIndex = 0
  let match
  while ((match = PATH_TOKEN_RE.exec(withoutUrls)) !== null) {
    const resolved = resolveHeuristicToken(match[0], baseDir, ctx)
    if (resolved !== null && resolved !== fileRel) {
      collector.addInferred(resolved, fileRel, kind, line)
    }
  }
}

// --- Markdown parser --------------------------------------------------------

function normalizeRefLabel(raw) {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase()
}

function isEscaped(line, index) {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i--) backslashes++
  return (backslashes & 1) === 1
}

function maskRange(chars, start, end) {
  for (let i = start; i < end; i++) chars[i] = ' '
}

function stripCommentsAndCodeSpans(line, inComment, codeSpans, lineNum) {
  const chars = line.split('')
  let i = 0
  const len = line.length

  while (i < len) {
    if (inComment) {
      const close = line.indexOf('-->', i)
      if (close === -1) {
        maskRange(chars, i, len)
        return { prose: chars.join(''), inComment: true }
      }
      maskRange(chars, i, close + 3)
      inComment = false
      i = close + 3
      continue
    }
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (line.startsWith('<!--', i)) {
      const close = line.indexOf('-->', i + 4)
      if (close === -1) {
        maskRange(chars, i, len)
        return { prose: chars.join(''), inComment: true }
      }
      maskRange(chars, i, close + 3)
      i = close + 3
      continue
    }
    if (line[i] === '`') {
      let tickLen = 1
      while (i + tickLen < len && line[i + tickLen] === '`') tickLen++
      let j = i + tickLen
      let found = -1
      while (j < len) {
        if (line[j] === '`') {
          let closeLen = 1
          while (j + closeLen < len && line[j + closeLen] === '`') closeLen++
          if (closeLen === tickLen) {
            found = j
            break
          }
          j += closeLen
        } else {
          j++
        }
      }
      if (found !== -1) {
        let inner = line.slice(i + tickLen, found)
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
          inner = inner.slice(1, -1)
        }
        codeSpans.push({ text: inner, line: lineNum })
        maskRange(chars, i, found + tickLen)
        i = found + tickLen
        continue
      }
      i += tickLen
      continue
    }
    i++
  }

  return { prose: chars.join(''), inComment }
}

function stripLinkSyntaxForCodeSpan(text) {
  // Links written inside code spans (e.g. `[label](file.md)` or `[[page]]`) are
  // documentation examples of link syntax, not path tokens.
  return text
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/!?\[[^\]]*\]\[[^\]]*\]/g, ' ')
    .replace(/!?\[\[[^\]]*\]\]/g, ' ')
}

function findMatchingBracket(line, openIdx) {
  let depth = 0
  for (let i = openIdx; i < line.length; i++) {
    if (line[i] === '\\') {
      i++
      continue
    }
    if (line[i] === '[') depth++
    else if (line[i] === ']') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function parseInlineDestination(line, openParen) {
  let i = openParen + 1
  const len = line.length
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
  if (i >= len) return null

  let dest
  if (line[i] === '<') {
    i++
    const start = i
    while (i < len && line[i] !== '>') {
      if (line[i] === '\\') i++
      i++
    }
    if (i >= len || line[i] !== '>') return null
    dest = line.slice(start, i)
    i++
  } else {
    const start = i
    let parenDepth = 0
    while (i < len) {
      const ch = line[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '(') parenDepth++
      else if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth--
      } else if (ch === ' ' || ch === '\t') {
        break
      }
      i++
    }
    dest = line.slice(start, i)
  }

  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
  if (i < len && line[i] !== ')') {
    const quote = line[i]
    if (quote === '"' || quote === "'" || quote === '(') {
      const closeQuote = quote === '(' ? ')' : quote
      i++
      while (i < len && line[i] !== closeQuote) {
        if (line[i] === '\\') i++
        i++
      }
      if (i >= len) return null
      i++
      while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
    }
  }
  if (i >= len || line[i] !== ')') return null
  return { dest, end: i + 1 }
}

function resolveMarkdownLink(rawTarget, fileRel, baseDir, line, kind, ctx, collector) {
  const trimmed = rawTarget.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//') || URL_SCHEME_RE.test(trimmed)) {
    return
  }
  const stripped = stripFragmentAndQuery(trimmed)
  if (stripped.length === 0) return
  const decoded = safeDecodeUri(stripped)
  if (decoded === null || decoded.includes('\0')) {
    collector.addUnresolved(fileRel, line, 'invalid-target')
    return
  }
  const resolved = resolveInsideRoot(baseDir, decoded)
  if (resolved.status === 'outside') {
    collector.addUnresolved(fileRel, line, 'outside-root')
    return
  }
  if (resolved.status !== 'ok' || resolved.rel === '.' || !ctx.fileSet.has(resolved.rel)) {
    collector.addUnresolved(fileRel, line, 'missing-target')
    return
  }
  collector.addExplicit(resolved.rel, fileRel, kind, line)
}

function lookupMarkdownPath(baseDir, target, ctx) {
  const candidates = [target]
  const lower = target.toLowerCase()
  if (!lower.endsWith('.md') && !lower.endsWith('.markdown')) {
    candidates.push(`${target}.md`, `${target}.markdown`)
  }
  let sawOutside = false
  for (const candidate of candidates) {
    const resolved = resolveInsideRoot(baseDir, candidate)
    if (resolved.status === 'outside') {
      sawOutside = true
      continue
    }
    if (resolved.status === 'ok' && resolved.rel !== '.' && ctx.fileSet.has(resolved.rel)) {
      return { status: 'ok', rel: resolved.rel }
    }
  }
  return sawOutside ? { status: 'outside' } : { status: 'missing' }
}

function resolveWikilink(rawInner, fileRel, baseDir, line, ctx, collector) {
  const pipe = rawInner.indexOf('|')
  const beforeAlias = pipe === -1 ? rawInner : rawInner.slice(0, pipe).replace(/\\$/, '')
  const target = stripFragmentAndQuery(beforeAlias).trim()
  if (target.length === 0 || URL_SCHEME_RE.test(target)) return
  const decoded = safeDecodeUri(target)
  if (decoded === null || decoded.includes('\0')) {
    collector.addUnresolved(fileRel, line, 'invalid-target')
    return
  }

  if (decoded.includes('/')) {
    const relative = decoded.startsWith('./') || decoded.startsWith('../')
    let res = lookupMarkdownPath(relative ? baseDir : '', decoded, ctx)
    if (res.status === 'missing' && !relative && baseDir !== '') {
      res = lookupMarkdownPath(baseDir, decoded, ctx)
    }
    if (res.status === 'outside') {
      collector.addUnresolved(fileRel, line, 'outside-root')
    } else if (res.status === 'ok') {
      collector.addExplicit(res.rel, fileRel, 'markdown-wikilink', line)
    } else {
      collector.addUnresolved(fileRel, line, 'missing-target')
    }
    return
  }

  const matched = new Set()
  const byBase = ctx.byBasename.get(decoded)
  if (byBase !== undefined) for (const rel of byBase) matched.add(rel)
  const byStem = ctx.byStem.get(decoded)
  if (byStem !== undefined) for (const rel of byStem) matched.add(rel)
  if (matched.size === 0) {
    collector.addUnresolved(fileRel, line, 'missing-target')
  } else if (matched.size === 1) {
    const only = matched.values().next().value
    collector.addExplicit(only, fileRel, 'markdown-wikilink', line)
  } else {
    const sorted = [...matched].sort(compareCodeUnits)
    for (const rel of sorted) {
      collector.addInferred(rel, fileRel, 'markdown-wikilink-ambiguous', line)
    }
  }
}

function parseMarkdownLinksInLine(prose, fileRel, baseDir, lineNum, refDefs, ctx, collector, isRefDef) {
  const masked = prose.split('')
  if (isRefDef) {
    return ''
  }

  const len = prose.length
  let i = 0
  while (i < len) {
    if (prose[i] === '\\') {
      // Mask escaped markdown link/wikilink syntax so prose scanning does not
      // treat literal examples like `\[text](file.md)` as file mentions.
      if (prose[i + 1] === '[' || (prose[i + 1] === '!' && prose[i + 2] === '[')) {
        const open = prose[i + 1] === '!' ? i + 2 : i + 1
        if (prose[open + 1] === '[') {
          const close = prose.indexOf(']]', open + 2)
          if (close !== -1 && !prose.slice(open + 2, close).includes('[')) {
            maskRange(masked, i, close + 2)
            i = close + 2
            continue
          }
        }
        const close = findMatchingBracket(prose, open)
        if (close !== -1 && prose[close + 1] === '(') {
          const parsed = parseInlineDestination(prose, close + 1)
          if (parsed !== null) {
            maskRange(masked, i, parsed.end)
            i = parsed.end
            continue
          }
        }
      }
      i += 2
      continue
    }
    const isImage = prose[i] === '!' && prose[i + 1] === '['
    if (isImage || prose[i] === '[') {
      const open = isImage ? i + 1 : i
      // Wikilink `[[...]]` or `![[...]]` (avoid matching `[[1]](url)`).
      if (prose[open + 1] === '[') {
        const close = prose.indexOf(']]', open + 2)
        if (close !== -1 && prose[close + 2] !== '(' && !prose.slice(open + 2, close).includes('[')) {
          const inner = prose.slice(open + 2, close)
          resolveWikilink(inner, fileRel, baseDir, lineNum, ctx, collector)
          maskRange(masked, i, close + 2)
          i = close + 2
          continue
        }
      }
      const close = findMatchingBracket(prose, open)
      if (close !== -1) {
        const label = prose.slice(open + 1, close)
        const next = close + 1
        if (prose[next] === '(') {
          const parsed = parseInlineDestination(prose, next)
          if (parsed !== null) {
            resolveMarkdownLink(
              parsed.dest,
              fileRel,
              baseDir,
              lineNum,
              isImage ? 'markdown-image' : 'markdown-link',
              ctx,
              collector,
            )
            // Also extract nested image links like `[![alt](img.png)](page.md)`.
            if (!isImage && label.includes('![')) {
              parseMarkdownLinksInLine(label, fileRel, baseDir, lineNum, refDefs, ctx, collector, false)
            }
            maskRange(masked, i, parsed.end)
            i = parsed.end
            continue
          }
        } else if (prose[next] === '[') {
          const refClose = findMatchingBracket(prose, next)
          if (refClose !== -1) {
            const rawRef = prose.slice(next + 1, refClose)
            const key = normalizeRefLabel(rawRef.length === 0 ? label : rawRef)
            const def = refDefs.get(key)
            if (def !== undefined) {
              resolveMarkdownLink(
                def.dest,
                fileRel,
                baseDir,
                lineNum,
                isImage ? 'markdown-image' : 'markdown-reference-link',
                ctx,
                collector,
              )
              if (!isImage && label.includes('![')) {
                parseMarkdownLinksInLine(label, fileRel, baseDir, lineNum, refDefs, ctx, collector, false)
              }
              maskRange(masked, i, refClose + 1)
              i = refClose + 1
              continue
            }
          }
        } else if (prose[next] !== ':') {
          // Shortcut reference link `[label]` (if defined).
          const key = normalizeRefLabel(label)
          const def = refDefs.get(key)
          if (def !== undefined) {
            resolveMarkdownLink(
              def.dest,
              fileRel,
              baseDir,
              lineNum,
              isImage ? 'markdown-image' : 'markdown-reference-link',
              ctx,
              collector,
            )
            maskRange(masked, i, close + 1)
            i = close + 1
            continue
          }
        }
      }
    }
    i++
  }

  return masked.join('')
}

// Check only for unfinished syntax. Never consume text from the next line
// or change which paths the single-line parser sees.
function hasOpenMarkdown(prose, remainder) {
  const definition = /^ {0,3}\[((?:\\.|[^\\\]])+)\]:[ \t]*(.*)$/.exec(prose)
  if (definition && !definition[1].startsWith('^')) {
    const body = definition[2]
    if (!body) return true
    const target = body.startsWith('<') ? /^<(?:\\.|[^\\>])*>/.exec(body) : /^\S+/.exec(body)
    if (!target) return true
    if (!body.startsWith('<')) {
      let depth = 0
      for (let i = 0; i < target[0].length; i++) {
        if (body[i] === '\\') i++
        else if (body[i] === '(') depth++
        else if (body[i] === ')' && depth) depth--
      }
      if (depth) return true
    }
    const title = body.slice(target[0].length).trimStart()
    if (/^["'(]/.test(title)) {
      const end = title[0] === '(' ? ')' : title[0]
      for (let i = 1; i < title.length; i++) {
        if (title[i] === '\\') i++
        else if (title[i] === end) return false
      }
      return true
    }
  }

  // Completed links, comments and code spans are already masked.
  let brackets = 0
  let parens = 0
  let delimiter = null
  for (let i = 0; i < remainder.length; i++) {
    const ch = remainder[i]
    if (ch === '\\') i++
    else if (delimiter) {
      if (ch === delimiter) delimiter = null
    } else if (parens) {
      if (ch === '(') parens++
      else if (ch === ')') parens--
      else if (ch === '<') delimiter = '>'
      else if ((ch === '"' || ch === "'") && /\s/.test(remainder[i - 1])) delimiter = ch
    } else if (ch === '[') brackets++
    else if (ch === ']') {
      if (brackets) brackets--
      if (remainder[i + 1] === '(') {
        parens++
        i++
      }
    }
  }
  return brackets > 0 || parens > 0
}

function parseMarkdown(fileRel, text, ctx, collector) {
  const baseDir = dirOf(fileRel)
  const lines = text.split(/\r?\n/)
  const stripped = []
  const codeSpans = []
  const frontMatter = []

  let idx = 0
  if (lines.length > 0 && /^---[ \t]*$/.test(lines[0])) {
    let closeIdx = -1
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j])) {
        closeIdx = j
        break
      }
    }
    if (closeIdx !== -1) {
      for (let j = 1; j < closeIdx; j++) {
        frontMatter.push({ text: lines[j], line: j + 1 })
      }
      idx = closeIdx + 1
    }
  }

  let fenceChar = null
  let fenceLen = 0
  let inComment = false

  for (; idx < lines.length; idx++) {
    const line = lines[idx]
    const lineNum = idx + 1
    if (!inComment) {
      if (fenceChar === null) {
        const openFence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
        if (openFence !== null) {
          const marker = openFence[1]
          const info = openFence[2]
          if (marker[0] === '~' || !info.includes('`')) {
            fenceChar = marker[0]
            fenceLen = marker.length
            continue
          }
        }
      } else {
        const trimmed = line.replace(/^ {0,3}/, '').trimEnd()
        if (
          trimmed.length >= fenceLen &&
          trimmed[0] === fenceChar &&
          [...trimmed].every((ch) => ch === fenceChar)
        ) {
          fenceChar = null
          fenceLen = 0
        }
        continue
      }
    }

    const res = stripCommentsAndCodeSpans(line, inComment, codeSpans, lineNum)
    inComment = res.inComment
    stripped.push({ prose: res.prose, line: lineNum, isRefDef: false })
  }

  // Pass 1: collect reference link definitions.
  const refDefs = new Map()
  for (const entry of stripped) {
    if (isEscaped(entry.prose, entry.prose.indexOf('['))) continue
    const m = entry.prose.match(REF_DEF_RE)
    if (m === null) continue
    const key = normalizeRefLabel(m[1])
    if (key.length === 0 || key.startsWith('^')) continue
    entry.isRefDef = true
    if (!refDefs.has(key)) {
      refDefs.set(key, { dest: m[2] !== undefined ? m[2] : m[3], line: entry.line })
    }
  }

  // Pass 2: explicit links, images, wikilinks, then inferred prose paths.
  for (const entry of stripped) {
    const remainder = parseMarkdownLinksInLine(
      entry.prose,
      fileRel,
      baseDir,
      entry.line,
      refDefs,
      ctx,
      collector,
      entry.isRefDef,
    )
    if (hasOpenMarkdown(entry.prose, remainder)) {
      collector.addUnresolved(fileRel, entry.line, 'unsupported-syntax')
    }
    scanTextForInferredPaths(remainder, fileRel, baseDir, entry.line, 'markdown-prose', ctx, collector)
  }

  // Front matter inferred paths.
  for (const entry of frontMatter) {
    const m = entry.text.match(FRONTMATTER_KEY_RE)
    const valueText = m === null ? entry.text : m[2]
    scanTextForInferredPaths(valueText, fileRel, baseDir, entry.line, 'markdown-frontmatter', ctx, collector)
  }

  // Code span inferred paths (ignoring markdown link syntax written as examples).
  for (const span of codeSpans) {
    const cleaned = stripLinkSyntaxForCodeSpan(span.text)
    scanTextForInferredPaths(cleaned, fileRel, baseDir, span.line, 'markdown-code-span', ctx, collector)
  }
}

// --- package.json parser ----------------------------------------------------

function findJsonLine(lines, needle, fallback = 1, fromLine = 1) {
  const quoted = JSON.stringify(needle)
  const start = Math.max(0, fromLine - 1)
  for (let i = start; i < lines.length; i++) {
    if (lines[i].includes(quoted)) return i + 1
  }
  return fallback
}

function matchWorkspacePattern(pkgRel, rootBaseDir, pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.startsWith('!')) return false
  const cleanPat = pattern.replace(/\/+$/, '')
  const pkgDir = dirOf(pkgRel)
  if (cleanPat.endsWith('/**')) {
    const prefix = resolveInsideRoot(rootBaseDir, cleanPat.slice(0, -3))
    if (prefix.status !== 'ok') return false
    return prefix.rel === '.' ? pkgDir !== '' : pkgDir.startsWith(`${prefix.rel}/`)
  }
  if (cleanPat.endsWith('/*')) {
    const prefix = resolveInsideRoot(rootBaseDir, cleanPat.slice(0, -2))
    if (prefix.status !== 'ok') return false
    if (prefix.rel === '.') return pkgDir !== '' && !pkgDir.includes('/')
    if (!pkgDir.startsWith(`${prefix.rel}/`)) return false
    return !pkgDir.slice(prefix.rel.length + 1).includes('/')
  }
  if (cleanPat.includes('*')) return false
  const exact = resolveInsideRoot(rootBaseDir, cleanPat)
  if (exact.status !== 'ok') return false
  return exact.rel === '.' ? pkgDir === '' : pkgDir === exact.rel
}

function resolvePackageEntry(baseDir, rawTarget, kind, ctx) {
  const resolved = resolveInsideRoot(baseDir, rawTarget)
  if (resolved.status !== 'ok' || resolved.rel === '.') return resolved
  if (ctx.fileSet.has(resolved.rel)) return resolved
  if (kind !== 'exports' && path.posix.extname(resolved.rel) === '') {
    const exts = kind === 'types' ? ['.d.ts', '/index.d.ts'] : ['.js', '.mjs', '.cjs', '/index.js']
    for (const ext of exts) {
      const candidate = `${resolved.rel}${ext}`
      if (ctx.fileSet.has(candidate)) return { status: 'ok', rel: candidate }
    }
  }
  return { status: 'missing' }
}

function collectPackageIndex(packageFiles) {
  const parsed = new Map()
  const packagesByName = new Map()
  const workspacePackagesByName = new Map()
  const workspaceRules = []

  for (const file of packageFiles) {
    let data
    try {
      data = JSON.parse(file.text)
    } catch {
      parsed.set(file.rel, null)
      continue
    }
    if (!isRecord(data)) {
      parsed.set(file.rel, null)
      continue
    }
    parsed.set(file.rel, data)
    if (typeof data.name === 'string' && data.name.length > 0 && !packagesByName.has(data.name)) {
      packagesByName.set(data.name, file.rel)
    }
    const wsRaw = Array.isArray(data.workspaces)
      ? data.workspaces
      : isRecord(data.workspaces) && Array.isArray(data.workspaces.packages)
        ? data.workspaces.packages
        : null
    if (wsRaw !== null) {
      const baseDir = dirOf(file.rel)
      for (const pat of wsRaw) {
        if (typeof pat === 'string') workspaceRules.push({ baseDir, pat })
      }
    }
  }

  for (const file of packageFiles) {
    const data = parsed.get(file.rel)
    if (data === null || typeof data.name !== 'string' || data.name.length === 0) continue
    for (const rule of workspaceRules) {
      if (matchWorkspacePattern(file.rel, rule.baseDir, rule.pat)) {
        if (!workspacePackagesByName.has(data.name)) {
          workspacePackagesByName.set(data.name, file.rel)
        }
        break
      }
    }
  }

  return { parsed, packagesByName, workspacePackagesByName }
}

function parsePackageJson(file, pkgIndex, ctx, collector) {
  const { rel: fileRel, text } = file
  const data = pkgIndex.parsed.get(fileRel)
  if (data === null || data === undefined) {
    collector.addUnresolved(fileRel, 1, 'invalid-json')
    return
  }
  const baseDir = dirOf(fileRel)
  const lines = text.split(/\r?\n/)

  const addEntryPath = (rawTarget, field, kind) => {
    if (typeof rawTarget !== 'string' || rawTarget.length === 0) return
    const line = findJsonLine(lines, rawTarget, findJsonLine(lines, field, 1))
    if (rawTarget.includes('*')) {
      collector.addUnresolved(fileRel, line, 'unsupported-syntax')
      return
    }
    const res = resolvePackageEntry(baseDir, rawTarget, field, ctx)
    if (res.status === 'outside') collector.addUnresolved(fileRel, line, 'outside-root')
    else if (res.status === 'ok') collector.addExplicit(res.rel, fileRel, kind, line)
    else collector.addUnresolved(fileRel, line, 'missing-target')
  }

  if (typeof data.main === 'string') addEntryPath(data.main, 'main', 'package-main')
  if (typeof data.module === 'string') addEntryPath(data.module, 'module', 'package-module')
  if (typeof data.types === 'string') addEntryPath(data.types, 'types', 'package-types')
  if (typeof data.typings === 'string') addEntryPath(data.typings, 'typings', 'package-types')

  if (typeof data.bin === 'string') {
    addEntryPath(data.bin, 'bin', 'package-bin')
  } else if (isRecord(data.bin)) {
    for (const key of Object.keys(data.bin).sort(compareCodeUnits)) {
      if (typeof data.bin[key] === 'string') addEntryPath(data.bin[key], 'bin', 'package-bin')
    }
  }

  if (data.exports !== undefined) {
    // The file byte budget bounds this iterative walk over parsed JSON.
    const stack = [data.exports]
    while (stack.length > 0) {
      const value = stack.pop()
      if (typeof value === 'string') {
        addEntryPath(value, 'exports', 'package-export')
      } else if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) stack.push(value[i])
      } else if (isRecord(value)) {
        const keys = Object.keys(value).sort(compareCodeUnits)
        for (let i = keys.length - 1; i >= 0; i--) {
          stack.push(value[keys[i]])
        }
      }
    }
  }

  for (const section of DEP_SECTIONS) {
    const deps = data[section]
    if (!isRecord(deps)) continue
    const sectionLine = findJsonLine(lines, section, 1)
    for (const depName of Object.keys(deps).sort(compareCodeUnits)) {
      const spec = deps[depName]
      if (typeof spec !== 'string') continue
      const line = findJsonLine(lines, depName, sectionLine, sectionLine)
      if (spec.startsWith('file:') || spec.startsWith('link:')) {
        const target = spec.slice(5)
        const res = resolveInsideRoot(baseDir, target)
        if (res.status === 'outside') {
          collector.addUnresolved(fileRel, line, 'outside-root')
        } else if (res.status === 'ok') {
          if (res.rel !== '.' && ctx.fileSet.has(res.rel)) {
            collector.addExplicit(res.rel, fileRel, 'package-dependency', line)
          } else {
            const manifest = res.rel === '.' ? 'package.json' : `${res.rel}/package.json`
            if (ctx.fileSet.has(manifest)) {
              collector.addExplicit(manifest, fileRel, 'package-dependency', line)
            } else {
              collector.addUnresolved(fileRel, line, 'missing-target')
            }
          }
        } else {
          collector.addUnresolved(fileRel, line, 'missing-target')
        }
      } else if (spec.startsWith('workspace:')) {
        const targetPkg = pkgIndex.packagesByName.get(depName)
        if (targetPkg !== undefined) {
          collector.addExplicit(targetPkg, fileRel, 'package-dependency', line)
        } else {
          collector.addUnresolved(fileRel, line, 'missing-target')
        }
      } else {
        const wsPkg = pkgIndex.workspacePackagesByName.get(depName)
        if (wsPkg !== undefined) {
          collector.addExplicit(wsPkg, fileRel, 'package-dependency', line)
        }
      }
    }
  }

  if (isRecord(data.scripts)) {
    const scriptsLine = findJsonLine(lines, 'scripts', 1)
    for (const name of Object.keys(data.scripts).sort(compareCodeUnits)) {
      const cmd = data.scripts[name]
      if (typeof cmd !== 'string') continue
      const line = findJsonLine(lines, name, scriptsLine, scriptsLine)
      scanTextForInferredPaths(cmd, fileRel, baseDir, line, 'package-script', ctx, collector)
    }
  }
}

// --- Makefile parser --------------------------------------------------------

function stripMakeComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '#' && !isEscaped(line, i)) return line.slice(0, i)
  }
  return line
}

function findRuleColon(line) {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === ':') {
      const next = line[i + 1]
      if (next === '=') return -1
      if (next === ':') {
        if (line[i + 2] === '=') return -1
        return i
      }
      return i
    }
    if (ch === '=') return -1
  }
  return -1
}

function splitLogicalMakeLines(text) {
  const rawLines = text.split(/\r?\n/)
  const out = []
  let i = 0
  let inRecipeContinuation = false
  while (i < rawLines.length) {
    const startLine = i + 1
    let current = rawLines[i]
    const isRecipe = current.startsWith('\t') || inRecipeContinuation
    if (isRecipe) {
      inRecipeContinuation = current.endsWith('\\') && !isEscaped(current, current.length - 1)
    } else {
      inRecipeContinuation = false
      while (current.endsWith('\\') && !isEscaped(current, current.length - 1) && i + 1 < rawLines.length) {
        i++
        current = `${current.slice(0, -1)} ${rawLines[i].trimStart()}`
      }
    }
    out.push({ text: current, line: startLine, isRecipe })
    i++
  }
  return out
}

function parseMakefile(fileRel, text, ctx, collector, virtualNodes) {
  const baseDir = dirOf(fileRel)
  const logical = splitLogicalMakeLines(text)

  // target raw name -> { nodeId, virtual, ruleParts: string[] }
  const targetMeta = new Map()
  const rules = []
  let currentTargets = []

  const registerTarget = (rawTarget, headerText, line) => {
    if (SPECIAL_MAKE_TARGETS.has(rawTarget)) return null
    if (MAKE_UNSUPPORTED_RE.test(rawTarget)) {
      collector.addUnresolved(fileRel, line, 'unsupported-syntax')
      return null
    }
    const existing = targetMeta.get(rawTarget)
    if (existing !== undefined) {
      existing.ruleParts.push(headerText)
      return existing
    }
    const resolved = resolveInsideRoot(baseDir, rawTarget)
    if (resolved.status === 'outside') {
      collector.addUnresolved(fileRel, line, 'outside-root')
      return null
    }
    if (resolved.status === 'ok' && resolved.rel !== '.' && ctx.fileSet.has(resolved.rel)) {
      const meta = { nodeId: resolved.rel, virtual: false, ruleParts: [headerText] }
      targetMeta.set(rawTarget, meta)
      return meta
    }
    const virtualId = `${fileRel}#${rawTarget}`
    const meta = { nodeId: virtualId, virtual: !ctx.fileSet.has(virtualId), ruleParts: [headerText] }
    targetMeta.set(rawTarget, meta)
    return meta
  }

  for (const entry of logical) {
    if (entry.isRecipe) {
      for (const meta of currentTargets) {
        meta.ruleParts.push(entry.text)
      }
      if (rules.length > 0 && currentTargets.length > 0) {
        const recipeText = entry.text.startsWith('\t') ? entry.text.slice(1) : entry.text
        rules[rules.length - 1].recipes.push({ text: recipeText, line: entry.line })
      }
      continue
    }

    const stripped = stripMakeComment(entry.text).trim()
    if (stripped.length === 0) continue

    const firstWord = stripped.split(/\s+/, 1)[0]
    if (MAKE_INCLUDES.has(firstWord)) {
      collector.addUnresolved(fileRel, entry.line, 'unsupported-syntax')
      currentTargets = []
      continue
    }
    if (firstWord === 'vpath') {
      collector.addUnresolved(fileRel, entry.line, 'unsupported-syntax')
      currentTargets = []
      continue
    }
    if (MAKE_DIRECTIVES.has(firstWord)) {
      currentTargets = []
      continue
    }

    const colon = findRuleColon(stripped)
    if (colon === -1) {
      if (MAKE_VAR_ASSIGN_RE.test(stripped)) currentTargets = []
      continue
    }

    const lhs = stripped.slice(0, colon).trim()
    const rhsStart = stripped[colon + 1] === ':' ? colon + 2 : colon + 1
    let rhs = stripped.slice(rhsStart)
    let inlineRecipe = null
    const semi = rhs.indexOf(';')
    if (semi !== -1 && !isEscaped(rhs, semi)) {
      inlineRecipe = rhs.slice(semi + 1)
      rhs = rhs.slice(0, semi)
    }
    rhs = rhs.trim()

    // Skip target-specific variable assignments like `target: VAR = val`.
    if (MAKE_VAR_ASSIGN_RE.test(rhs)) {
      currentTargets = []
      continue
    }
    // Skip static pattern rules like `$(OBJS): %.o: %.c`.
    if (rhs.includes(':') && !MAKE_UNSUPPORTED_RE.test(lhs)) {
      // Only treat as static pattern if rhs contains `%` with `:`.
      if (rhs.includes('%')) {
        collector.addUnresolved(fileRel, entry.line, 'unsupported-syntax')
        currentTargets = []
        continue
      }
    }

    const rawTargets = lhs.split(/\s+/).filter(Boolean)
    const metas = []
    for (const rawTarget of rawTargets) {
      const meta = registerTarget(rawTarget, stripped, entry.line)
      if (meta !== null) metas.push(meta)
    }
    currentTargets = metas
    if (metas.length === 0) continue

    const prereqs = rhs.split(/\s+/).filter((tok) => tok.length > 0 && tok !== '|')
    const recipes = inlineRecipe !== null ? [{ text: inlineRecipe, line: entry.line }] : []
    rules.push({ metas, prereqs, recipes, line: entry.line })
  }

  for (const meta of targetMeta.values()) {
    if (meta.virtual) {
      const version = sha256Hex(meta.ruleParts.join('\n'))
      virtualNodes.set(meta.nodeId, version)
    }
  }

  // Pass 2: resolve prerequisites and scan recipes for inferred file paths.
  for (const rule of rules) {
    for (const prereq of rule.prereqs) {
      if (MAKE_UNSUPPORTED_RE.test(prereq)) {
        collector.addUnresolved(fileRel, rule.line, 'unsupported-syntax')
        continue
      }
      const resolved = resolveInsideRoot(baseDir, prereq)
      if (resolved.status === 'outside') {
        collector.addUnresolved(fileRel, rule.line, 'outside-root')
        continue
      }
      let fromId = null
      if (resolved.status === 'ok' && resolved.rel !== '.' && ctx.fileSet.has(resolved.rel)) {
        fromId = resolved.rel
      } else {
        const cleanPrereq = prereq.startsWith('./') ? prereq.slice(2) : prereq
        const targetRef = targetMeta.get(prereq) ?? targetMeta.get(cleanPrereq)
        if (targetRef !== undefined) fromId = targetRef.nodeId
      }
      if (fromId === null) {
        collector.addUnresolved(fileRel, rule.line, 'missing-target')
        continue
      }
      for (const meta of rule.metas) {
        collector.addExplicit(fromId, meta.nodeId, 'make-prerequisite', rule.line)
      }
    }

    for (const recipe of rule.recipes) {
      for (const meta of rule.metas) {
        scanTextForInferredPaths(recipe.text, meta.nodeId, baseDir, recipe.line, 'make-recipe', ctx, collector)
      }
    }
  }
}

// --- Public API -------------------------------------------------------------

export function discoverGraph(dir, options) {
  const rootDir = validateDirPath(dir)
  const { maxFiles, maxFileBytes, assumeComplete } = readDiscoverOptions(options)
  const collector = createCollector()
  const { files, truncated } = scanDirectory(rootDir, maxFiles, maxFileBytes, collector)

  const fileSet = new Set()
  const versions = new Map()
  const byBasename = new Map()
  const byStem = new Map()
  const markdownFiles = []
  const packageFiles = []
  const makeFiles = []

  for (const file of files) {
    fileSet.add(file.rel)
    versions.set(file.rel, file.version)
    const base = path.posix.basename(file.rel)
    addToIndex(byBasename, base, file.rel)
    const ext = path.posix.extname(base).toLowerCase()
    if (ext === '.md' || ext === '.markdown') {
      addToIndex(byStem, base.slice(0, -ext.length), file.rel)
    }

    const cat = fileCategory(file.rel)
    if (cat !== 'other' && !isBinaryBuffer(file.buffer)) {
      const text = file.buffer.toString('utf8')
      if (cat === 'markdown') markdownFiles.push({ rel: file.rel, text })
      else if (cat === 'package') packageFiles.push({ rel: file.rel, text })
      else if (cat === 'makefile') makeFiles.push({ rel: file.rel, text })
    }
  }

  for (const list of byBasename.values()) list.sort(compareCodeUnits)
  for (const list of byStem.values()) list.sort(compareCodeUnits)

  const ctx = { fileSet, byBasename, byStem }
  const virtualNodes = new Map()

  for (const file of markdownFiles) {
    parseMarkdown(file.rel, file.text, ctx, collector)
  }

  if (packageFiles.length > 0) {
    const pkgIndex = collectPackageIndex(packageFiles)
    for (const file of packageFiles) {
      parsePackageJson(file, pkgIndex, ctx, collector)
    }
  }

  for (const file of makeFiles) {
    parseMakefile(file.rel, file.text, ctx, collector, virtualNodes)
  }

  for (const [id, version] of virtualNodes) {
    if (!versions.has(id)) versions.set(id, version)
  }

  const { explicitEdges, inferredEdges, unresolved } = collector.finalize()

  const inputsByConsumer = new Map()
  for (const edge of explicitEdges) {
    let set = inputsByConsumer.get(edge.to)
    if (set === undefined) {
      set = new Set()
      inputsByConsumer.set(edge.to, set)
    }
    set.add(edge.from)
  }

  const allIds = [...versions.keys()].sort(compareCodeUnits)
  const nodes = allIds.map((id) => {
    const inputSet = inputsByConsumer.get(id)
    const inputs =
      inputSet === undefined
        ? []
        : [...inputSet].sort(compareCodeUnits).map((depId) => ({
            id: depId,
            consumedVersion: versions.get(depId),
          }))
    return {
      scope: SCOPE,
      id,
      version: versions.get(id),
      inputs,
    }
  })

  return deepFreeze({
    graph: {
      scope: SCOPE,
      complete: assumeComplete && !truncated.files && !truncated.bytes && unresolved.length === 0,
      nodes,
    },
    explicitEdges,
    inferredEdges,
    unresolved,
    truncated,
  })
}

function readEdgeRecord(raw) {
  if (!isRecord(raw)) throw new Error('invalid options')
  for (const key of Object.keys(raw)) {
    if (!EDGE_KEYS.has(key)) throw new Error('invalid options')
  }
  const { from, to, kind, line } = raw
  if (!isNonEmptyCode(from) || !isNonEmptyCode(to) || !isNonEmptyCode(kind) || !isBudgetInteger(line) || line < 1) {
    throw new Error('invalid options')
  }
  return { from, to, kind, line }
}

function readUnresolvedRecord(raw) {
  if (!isRecord(raw)) throw new Error('invalid options')
  for (const key of Object.keys(raw)) {
    if (!UNRESOLVED_KEYS.has(key)) throw new Error('invalid options')
  }
  const { file, line, kind } = raw
  if (!isNonEmptyCode(file) || !isBudgetInteger(line) || line < 1 || !isNonEmptyCode(kind)) {
    throw new Error('invalid options')
  }
  return { file, line, kind }
}

function readPairList(raw, targetSet, otherSet) {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new Error('invalid options')
  const items = readArray(raw)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!isRecord(item)) throw new Error('invalid options')
    const { from, to } = item
    if (!isNonEmptyCode(from) || !isNonEmptyCode(to)) throw new Error('invalid options')
    const key = pairKey(from, to)
    if (targetSet.has(key) || (otherSet !== null && otherSet.has(key))) {
      throw new Error('invalid options')
    }
    targetSet.add(key)
  }
}

export function confirmInferredEdges(discovery, request) {
  if (!isRecord(discovery) || !isRecord(request)) throw new Error('invalid options')
  for (const key of Object.keys(discovery)) {
    if (!DISCOVERY_KEYS.has(key)) throw new Error('invalid options')
  }
  for (const key of Object.keys(request)) {
    if (!CONFIRM_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }

  const {
    graph: rawGraph,
    explicitEdges: rawExplicit,
    inferredEdges: rawInferred,
    unresolved: rawUnresolved,
    truncated: rawTruncated,
  } = discovery

  if (!Array.isArray(rawExplicit) || !Array.isArray(rawInferred) || !Array.isArray(rawUnresolved) || !isRecord(rawTruncated)) {
    throw new Error('invalid options')
  }
  for (const key of Object.keys(rawTruncated)) {
    if (!TRUNCATED_KEYS.has(key)) throw new Error('invalid options')
  }
  const { files: truncFiles, bytes: truncBytes } = rawTruncated
  if (typeof truncFiles !== 'boolean' || typeof truncBytes !== 'boolean') {
    throw new Error('invalid options')
  }

  let ws
  try {
    ws = readSnapshot(rawGraph, [], 'invalid options', { shapeHint: 'versioned', strict: true })
  } catch {
    throw new Error('invalid options')
  }

  const explicitEdges = readArray(rawExplicit).map(readEdgeRecord)
  const inferredEdges = readArray(rawInferred).map(readEdgeRecord)
  const unresolved = readArray(rawUnresolved).map(readUnresolvedRecord)

  const { confirm: rawConfirm, reject: rawReject } = request
  const confirmSet = new Set()
  const rejectSet = new Set()
  readPairList(rawConfirm, confirmSet, null)
  readPairList(rawReject, rejectSet, confirmSet)

  const currentInferred = new Map()
  for (const edge of inferredEdges) {
    const key = pairKey(edge.from, edge.to)
    let list = currentInferred.get(key)
    if (list === undefined) {
      list = []
      currentInferred.set(key, list)
    }
    list.push(edge)
  }

  for (const key of confirmSet) {
    if (!currentInferred.has(key)) throw new Error('invalid options')
    const sample = currentInferred.get(key)[0]
    const fromEntry = ws.byId.get(sample.from)
    const toEntry = ws.byId.get(sample.to)
    if (fromEntry === undefined || toEntry === undefined || toEntry.tombstone !== null || toEntry.unresolved) {
      throw new Error('invalid options')
    }
    if (!toEntry.deps.some((d) => d.id === sample.from)) {
      toEntry.deps.push({
        id: sample.from,
        consumedVersion: fromEntry.version,
        consumedGeneration: fromEntry.generation,
        lapsed: false,
      })
      toEntry.deps.sort((a, b) => compareCodeUnits(a.id, b.id))
    }
  }
  for (const key of rejectSet) {
    if (!currentInferred.has(key)) throw new Error('invalid options')
  }

  const explicitKeys = new Set(explicitEdges.map((e) => pairKey(e.from, e.to)))
  const nextExplicit = explicitEdges.slice()
  const nextInferred = []
  for (const edge of inferredEdges) {
    const key = pairKey(edge.from, edge.to)
    if (confirmSet.has(key)) {
      if (!explicitKeys.has(key)) {
        explicitKeys.add(key)
        nextExplicit.push(edge)
      }
    } else if (!rejectSet.has(key)) {
      nextInferred.push(edge)
    }
  }

  const sortEdges = (a, b) =>
    compareCodeUnits(a.from, b.from) ||
    compareCodeUnits(a.to, b.to) ||
    a.line - b.line ||
    compareCodeUnits(a.kind, b.kind)
  nextExplicit.sort(sortEdges)
  nextInferred.sort(sortEdges)

  return deepFreeze({
    graph: writeSnapshot(ws),
    explicitEdges: nextExplicit,
    inferredEdges: nextInferred,
    unresolved,
    truncated: { files: truncFiles, bytes: truncBytes },
  })
}
