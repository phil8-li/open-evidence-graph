// EG-20: Optional Node-only workspace dependency discovery.
//
// Scans a local directory read-only and builds a versioned snapshot containing
// ONLY explicit relationships. Heuristic relationships (ambiguous wikilinks,
// file paths in prose/front matter/code spans, package.json scripts, Makefile
// recipes) are returned separately in `inferredEdges` and never enter `graph`
// until a caller explicitly passes them to `confirmInferredEdges`.
//
// Coverage: every scanned file that no parser read is listed in `unread` and
// keeps `graph.complete` false. EG-22 compares two folders with the same scan.
//
// Trust boundary: error messages are fixed strings and never contain caller
// paths, file names, node IDs, versions, scopes, option keys, or OS details.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { planReview } from './src/checklist.js'
import { readSnapshot, writeSnapshot } from './src/lifecycle.js'
import { isBudgetInteger, isNonEmptyCode, isRecord, readArray } from './src/validation.js'

const SCOPE = 'workspace'
const DEFAULT_MAX_FILES = 10_000
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0

const DISCOVER_OPTION_KEYS = new Set(['maxFiles', 'maxFileBytes', 'assumeComplete'])
const COMPARE_OPTION_KEYS = new Set(['maxFiles', 'maxFileBytes', 'confirmations'])
const DISCOVERY_KEYS = new Set(['graph', 'explicitEdges', 'inferredEdges', 'unresolved', 'truncated', 'unread'])
const TRUNCATED_KEYS = new Set(['files', 'bytes'])
const EDGE_KEYS = new Set(['from', 'to', 'kind', 'line'])
const UNRESOLVED_KEYS = new Set(['file', 'line', 'kind'])
const UNREAD_KEYS = new Set(['file', 'kind'])
const UNREAD_KINDS = new Set(['unsupported-format', 'not-text', 'symlink'])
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
const MAKE_CONDITIONALS = new Set(['ifeq', 'ifneq', 'ifdef', 'ifndef', 'else', 'endif'])
const MAKE_DIRECTIVES = new Set([
  'define',
  'endef',
  'undefine',
  'export',
  'unexport',
  'override',
  'private',
])
const MAKE_INCLUDES = new Set(['include', '-include', 'sinclude'])
// The suffixes that GNU Make knows before any `.SUFFIXES` line.
const MAKE_SUFFIXES = ('.out .a .ln .o .c .cc .C .cpp .p .f .F .m .r .y .l .ym .yl .s .S .mod .sym .def .h .info .dvi .tex ' +
  '.texinfo .texi .txinfo .w .ch .web .sh .elc .el').split(' ')
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const URL_IN_TEXT_RE = /\b(?:https?|ftp|mailto|file|data):[^\s<>'"`)\]]+/gi
const PATH_TOKEN_RE = /[A-Za-z0-9._~/@+-]+/g
const UNICODE_PATH_TOKEN_RE = /[\p{L}\p{M}\p{N}._~/@+-]+/gu
// A `file:` URL or a drive letter is a local file outside the scanned folder.
const LOCAL_SCHEME_RE = /^(?:file|[a-z]):/i
const FILE_AUTOLINK_RE = /<file:[^<>\s]*>/i
const HTML_TAG_RE = /<[A-Za-z][A-Za-z0-9:-]*(?=[\s/>]|$)/g
const HTML_ATTRIBUTE_RE = /[\s/]*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y
const HTML_TARGETS = new Set(['href', 'src', 'srcset'])
const MAX_REFERENCE_LABEL = 999
const REF_DEF_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))/
const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/
// The name runs to the first `:` or `=`, so a long line needs one pass. It takes
// in the `+`, `?` or `!` of an operator.
const MAKE_VAR_ASSIGN_RE = /^[^:=\s][^:=]*:{0,3}=/
// `V != command` and `$(shell command)` run a command that can read any file.
const MAKE_SHELL_ASSIGN_RE = /^[^:=]*!=/
const MAKE_SHELL_RE = /\$[({]shell\s/
// A variable or function, except automatic variables such as `$@` and `$(<D)`.
const MAKE_EXPANSION_RE = /\$(?:\w|[({](?![@<^+*?%|][DF]?[)}]))/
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
  const unreadable = rel => {
    seen.add(rel || '.')
    collector.addUnresolved(rel || '.', 1, 'unreadable')
  }
  const files = []
  const truncated = { files: false, bytes: false }
  const unread = []
  // Entries that exist here but were not read as files: over the size limit,
  // unreadable or a symbolic link. A comparison must name them, and must not call
  // them removed or unchanged.
  const seen = new Set()
  const done = () => ({ files, truncated, unread, seen })
  let rootStat
  try {
    rootStat = fs.lstatSync(rootDir)
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      unreadable('.')
      return done()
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
        return done()
      }
      if (current.size > maxFileBytes) {
        truncated.bytes = true
        seen.add(current.rel)
        continue
      }
      const read = readFileNoFollow(current.abs, maxFileBytes)
      if (read.status === 'too-large') {
        truncated.bytes = true
        seen.add(current.rel)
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
      if (name.includes('\0') || name.trim().length === 0) {
        // A blank name cannot be a node id. Report the folder that holds it.
        unreadable(current.rel)
        continue
      }
      const childRel = current.rel === '' ? name : `${current.rel}/${name}`
      const childAbs = path.join(current.abs, name)
      let st
      try {
        st = fs.lstatSync(childAbs)
      } catch {
        unreadable(childRel)
        continue
      }
      if (st.isSymbolicLink()) {
        seen.add(childRel)
        unread.push({ file: childRel, kind: 'symlink' })
        continue
      }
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

  return done()
}

// Name the UTF-16 byte order of a file without a byte-order mark: ASCII text
// has a NUL in more than 30% of the bytes of one parity and in none of the other.
function utf16WithoutMark(buffer) {
  if (buffer.length === 0 || buffer.length % 2 !== 0) return null
  const nuls = [0, 0]
  for (let i = 0; i < buffer.length; i++) if (buffer[i] === 0) nuls[i & 1]++
  const threshold = (buffer.length / 2) * 0.3
  if (nuls[0] === 0 && nuls[1] > threshold) return 'utf-16le'
  if (nuls[1] === 0 && nuls[0] > threshold) return 'utf-16be'
  return null
}

// Decode a supported text file, or return `null`. The raw buffer is only read:
// versions hash its bytes.
function decodeText(buffer) {
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
    : buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be'
      : buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 'utf-8'
        : buffer.includes(0) ? utf16WithoutMark(buffer) : 'utf-8'
  if (encoding === null) return null
  try {
    // A replaced byte would hide the name that holds it, so an invalid sequence,
    // an odd UTF-16 length or a lone surrogate is not text. The mark is dropped.
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer)
    return text.includes('\0') ? null : text
  } catch {
    return null
  }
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
  // `path.posix.normalize` needs quadratic time for a long run of `../`.
  const parts = []
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (parts.pop() === undefined) return { status: 'outside' }
  }
  return { status: 'ok', rel: parts.length === 0 ? '.' : parts.join('/') }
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

function hasExtension(token) {
  const dot = token.lastIndexOf('.')
  return dot > 0 && token[dot - 1] !== '/' && /^[A-Za-z0-9]{1,16}$/.test(token.slice(dot + 1))
}

// Resolve a heuristic file token in prose, front matter, code spans, scripts, or recipes.
function resolveHeuristicToken(token, baseDir, ctx) {
  const cleaned = trimTokenPunctuation(stripFragmentAndQuery(token))
  if (cleaned.length === 0 || cleaned.includes('://') || cleaned.startsWith('/')) return null
  if (!cleaned.includes('/') && !hasExtension(cleaned)) return null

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
  // Text without spaces can join a name to the words around it, so names with
  // other letters are a second reading, not a replacement for the first.
  const patterns = /[^\0-\x7f]/.test(withoutUrls) ? [PATH_TOKEN_RE, UNICODE_PATH_TOKEN_RE] : [PATH_TOKEN_RE]
  for (const pattern of patterns) {
    for (const [token] of withoutUrls.matchAll(pattern)) {
      const resolved = resolveHeuristicToken(token, baseDir, ctx)
      if (resolved !== null && resolved !== fileRel) {
        collector.addInferred(resolved, fileRel, kind, line)
      }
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

// Index the backtick runs of one line by length. Each list holds the start
// positions from right to left, so the next run is always the last entry.
function indexBacktickRuns(line) {
  const runs = new Map()
  for (let end = line.length; end > 0;) {
    const last = line.lastIndexOf('`', end - 1)
    if (last === -1) break
    let start = last
    while (start > 0 && line[start - 1] === '`') start--
    const starts = runs.get(last - start + 1)
    if (starts === undefined) runs.set(last - start + 1, [start])
    else starts.push(start)
    end = start
  }
  return runs
}

function stripCommentsAndCodeSpans(line, inComment, codeSpans, lineNum) {
  const chars = line.split('')
  let i = 0
  let runs = null
  const len = line.length

  while (i < len) {
    if (inComment) {
      const close = line.indexOf('-->', i)
      if (close === -1) {
        maskRange(chars, i, len)
        return { prose: chars.join(''), inComment: true, opened: null }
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
      // `<!-->` and `<!--->` are complete comments.
      const close = line.indexOf('-->', i + 2)
      if (close === -1) {
        const block = /^(?:[\s>*+-]|\d{1,9}[.)])*$/.test(chars.slice(0, i).join(''))
        maskRange(chars, i, len)
        return { prose: chars.join(''), inComment: true, opened: block ? 'block' : 'inline' }
      }
      maskRange(chars, i, close + 3)
      i = close + 3
      continue
    }
    if (line[i] === '`') {
      let tickLen = 1
      while (i + tickLen < len && line[i + tickLen] === '`') tickLen++
      runs ??= indexBacktickRuns(line)
      const starts = runs.get(tickLen) ?? []
      while (starts.length > 0 && starts.at(-1) < i + tickLen) starts.pop()
      const found = starts.at(-1) ?? -1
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

  return { prose: chars.join(''), inComment, opened: null }
}

function stripLinkSyntaxForCodeSpan(text) {
  // Links written inside code spans (e.g. `[label](file.md)` or `[[page]]`) are
  // documentation examples of link syntax, not path tokens. Every `[` before one
  // `]` shares that closer, so each step can go on after it.
  let out = ''
  let kept = 0
  let at = 0
  let noParen = false
  // The first `[[` at or after `open`, or -1 when no more follow.
  let pair = text.indexOf('[[')
  while (true) {
    let open = text.indexOf('[', at)
    const close = open === -1 ? -1 : text.indexOf(']', open)
    if (close === -1) return out + text.slice(kept)
    let end = -1
    if (text[close + 1] === '(' && !noParen) {
      end = text.indexOf(')', close + 2)
      noParen = end === -1
    } else if (text[close + 1] === '[') {
      end = text.indexOf(']', close + 2)
      if (end === -1) return out + text.slice(kept)
      // In `[a][b](c)`, the link is the second part.
      if (text[end + 1] === '(') end = -1
    } else if (text[close + 1] === ']') {
      if (pair !== -1 && pair < open) pair = text.indexOf('[[', open)
      if (pair !== -1 && pair < close) {
        open = pair
        end = close + 1
      }
    }
    at = end === -1 ? close + 1 : end + 1
    if (end !== -1) {
      out += `${text.slice(kept, open)} `
      kept = at
    }
  }
}

// Index one line in a single right-to-left pass, so that no later lookup has to
// scan the rest of the line again. For `[` and `(`, `close*` is the first closer
// that is not paired with an opener in between, or -1. `next*` is the first
// position at or after an index, or the line length. `closers` holds the same
// for each unescaped character that can end a destination or a title.
function indexLine(line) {
  const n = line.length
  const escaped = new Uint8Array(n + 1)
  for (let i = 0; i < n; i++) if (line[i] === '\\') escaped[++i] = 1
  const index = {
    closeBracket: new Int32Array(n).fill(-1),
    closeParen: new Int32Array(n).fill(-1),
    nextSpace: new Int32Array(n + 1).fill(n),
    nextOpen: new Int32Array(n + 1).fill(n),
    nextPair: new Int32Array(n + 1).fill(n),
    closers: Object.fromEntries(['>', ')', '"', "'"].map((closer) => [closer, new Int32Array(n + 1).fill(n)])),
  }
  const closers = Object.entries(index.closers)
  const brackets = []
  const parens = []
  for (let i = n - 1; i >= 0; i--) {
    const ch = line[i]
    const plain = escaped[i] === 0
    index.nextSpace[i] = plain && (ch === ' ' || ch === '\t') ? i : index.nextSpace[i + 1]
    index.nextOpen[i] = ch === '[' ? i : index.nextOpen[i + 1]
    index.nextPair[i] = ch === ']' && line[i + 1] === ']' ? i : index.nextPair[i + 1]
    for (const [closer, next] of closers) next[i] = plain && ch === closer ? i : next[i + 1]
    // An escaped `[` pairs with a closer for masking, but does not consume it.
    if (ch === '[') index.closeBracket[i] = (plain ? brackets.pop() : brackets.at(-1)) ?? -1
    else if (!plain) continue
    else if (ch === ']') brackets.push(i)
    else if (ch === ')') parens.push(i)
    else if (ch === '(') index.closeParen[i] = parens.pop() ?? -1
  }
  return index
}

function skipSpaces(line, from, end) {
  let i = from
  while (i < end && (line[i] === ' ' || line[i] === '\t')) i++
  return i
}

// Read `(destination "title")` inside `line.slice(0, end)`. Returns the link, or
// `{ dest: null, close, bare }` when the parentheses are closed but hold no valid
// link. `bare` marks a destination with an unencoded space.
function parseInlineDestination(line, openParen, end, index) {
  const close = index.closeParen[openParen]
  const invalid = (bare) => (close === -1 || close >= end ? null : { dest: null, close, bare })
  let i = skipSpaces(line, openParen + 1, end)
  if (i >= end) return null

  let dest
  const angle = line[i] === '<'
  if (angle) {
    const stop = index.closers['>'][i + 1]
    if (stop >= end) return invalid(false)
    dest = line.slice(i + 1, stop)
    i = stop + 1
  } else {
    const stop = Math.min(close === -1 ? end : close, index.nextSpace[i], end)
    dest = line.slice(i, stop)
    i = stop
  }

  i = skipSpaces(line, i, end)
  const quote = i < end ? line[i] : null
  if (quote === '"' || quote === "'" || quote === '(') {
    const stop = index.closers[quote === '(' ? ')' : quote][i + 1]
    if (stop >= end) return invalid(false)
    i = skipSpaces(line, stop + 1, end)
  }
  if (i >= end || line[i] !== ')') return invalid(!angle && quote !== '"' && quote !== "'")
  return { dest, end: i + 1 }
}

// `external` targets need no report. A local target is a scanned file or the
// kind of its problem.
function resolveLocalTarget(rawTarget, baseDir, ctx) {
  const trimmed = rawTarget.trim()
  if (LOCAL_SCHEME_RE.test(trimmed)) return { problem: 'outside-root' }
  if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//') || URL_SCHEME_RE.test(trimmed)) {
    return { external: true }
  }
  const stripped = stripFragmentAndQuery(trimmed)
  if (stripped.length === 0) return { external: true }
  const decoded = safeDecodeUri(stripped)
  if (decoded === null || decoded.includes('\0')) return { problem: 'invalid-target' }
  const resolved = resolveInsideRoot(baseDir, decoded)
  if (resolved.status === 'outside') return { problem: 'outside-root' }
  if (resolved.status !== 'ok' || resolved.rel === '.' || !ctx.fileSet.has(resolved.rel)) return { problem: 'missing-target' }
  return { rel: resolved.rel }
}

function resolveMarkdownLink(rawTarget, fileRel, baseDir, line, kind, ctx, collector) {
  const { rel, problem } = resolveLocalTarget(rawTarget, baseDir, ctx)
  if (problem !== undefined) collector.addUnresolved(fileRel, line, problem)
  else if (rel !== undefined) collector.addExplicit(rel, fileRel, kind, line)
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
  if (LOCAL_SCHEME_RE.test(target)) {
    collector.addUnresolved(fileRel, line, 'outside-root')
    return
  }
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

// Read every link on one line. Labels are pushed on a stack instead of read
// recursively, so nesting depth cannot exhaust the call stack. Returns the text
// with complete links blanked, the text with only their destinations blanked, and
// whether a closed link was not valid.
function parseMarkdownLinksInLine(prose, fileRel, baseDir, lineNum, refDefs, ctx, collector) {
  if (!prose.includes('[')) return { remainder: prose, labels: prose, broken: false }
  const masked = prose.split('')
  let labels = null
  const index = indexLine(prose)
  let broken = false
  let maskedTo = 0
  const segments = [{ i: 0, end: prose.length, top: true }]

  const addLink = (dest, isImage, kind) => {
    resolveMarkdownLink(dest, fileRel, baseDir, lineNum, isImage ? 'markdown-image' : kind, ctx, collector)
  }

  while (segments.length > 0) {
    let { i, end, top } = segments.pop()
    // Blank a finished link, then read its label before the text after it.
    const finish = (stop, open, close, isImage) => {
      if (top) maskRange(masked, i, stop)
      segments.push({ i: stop, end, top })
      if (!isImage) segments.push({ i: open + 1, end: close, top: false })
    }
    while (i < end) {
      if (prose[i] === '\\') {
        // Mask escaped markdown link/wikilink syntax so prose scanning does not
        // treat literal examples like `\[text](file.md)` as file mentions.
        const open = prose[i + 1] === '!' ? i + 2 : i + 1
        if (open < end && prose[open] === '[') {
          let stop = -1
          const pair = index.nextPair[Math.min(open + 2, prose.length)]
          if (prose[open + 1] === '[' && pair + 2 <= end && index.nextOpen[open + 2] >= pair) stop = pair + 2
          else {
            const close = index.closeBracket[open]
            const parsed = close !== -1 && close + 1 < end && prose[close + 1] === '('
              ? parseInlineDestination(prose, close + 1, end, index)
              : null
            if (parsed !== null && parsed.dest !== null) stop = parsed.end
          }
          if (stop !== -1) {
            if (top) maskRange(masked, i, stop)
            i = stop
            continue
          }
        }
        i += 2
        continue
      }
      const isImage = prose[i] === '!' && prose[i + 1] === '['
      const open = isImage ? i + 1 : i
      if (open >= end || prose[open] !== '[') {
        i++
        continue
      }
      // Wikilink `[[...]]` or `![[...]]` (avoid matching `[[1]](url)`).
      if (prose[open + 1] === '[') {
        const pair = index.nextPair[open + 2]
        if (pair + 2 <= end && (pair + 2 === end || prose[pair + 2] !== '(') && index.nextOpen[open + 2] >= pair) {
          resolveWikilink(prose.slice(open + 2, pair), fileRel, baseDir, lineNum, ctx, collector)
          if (top) maskRange(masked, i, pair + 2)
          i = pair + 2
          continue
        }
      }
      const close = index.closeBracket[open]
      if (close === -1 || close >= end) {
        i++
        continue
      }
      const next = close + 1
      const after = next < end ? prose[next] : ''
      const reference = (from, to) => (to - from > MAX_REFERENCE_LABEL ? undefined : refDefs.get(normalizeRefLabel(prose.slice(from, to))))
      if (after === '(') {
        const parsed = parseInlineDestination(prose, next, end, index)
        if (parsed !== null && parsed.dest !== null) {
          addLink(parsed.dest, isImage, 'markdown-link')
          labels ??= prose.split('')
          maskRange(labels, next, parsed.end)
          finish(parsed.end, open, close, isImage)
          break
        }
        if (parsed !== null) {
          broken = true
          // Part of a name with a space can be the name of another file.
          if (parsed.bare && top) {
            maskRange(masked, Math.max(next, maskedTo), parsed.close + 1)
            maskedTo = Math.max(maskedTo, parsed.close + 1)
          }
        }
      } else if (after === '[') {
        const refClose = index.closeBracket[next]
        if (refClose !== -1 && refClose < end) {
          const def = refClose === next + 1 ? reference(open + 1, close) : reference(next + 1, refClose)
          if (def !== undefined) {
            addLink(def.dest, isImage, 'markdown-reference-link')
            finish(refClose + 1, open, close, isImage)
            break
          }
        }
      } else if (after !== ':') {
        // Shortcut reference link `[label]` (if defined).
        const def = reference(open + 1, close)
        if (def !== undefined) {
          addLink(def.dest, isImage, 'markdown-reference-link')
          if (top) maskRange(masked, i, close + 1)
          i = close + 1
          continue
        }
      }
      i++
    }
  }

  return { remainder: masked.join(''), labels: labels === null ? prose : labels.join(''), broken }
}

// Read `href`, `src` and `srcset` in the HTML tags of one line. A tag can go on
// over several lines; `inTag` carries that state. Returns the state and the
// ranges whose text must not be read again as prose.
function scanHtmlTargets(prose, inTag, onTarget) {
  const ranges = []
  let at = 0
  while (at < prose.length) {
    if (!inTag) {
      HTML_TAG_RE.lastIndex = at
      const tag = HTML_TAG_RE.exec(prose)
      if (tag === null) break
      at = HTML_TAG_RE.lastIndex
      if (isEscaped(prose, tag.index)) continue
      inTag = true
    }
    HTML_ATTRIBUTE_RE.lastIndex = at
    const attribute = HTML_ATTRIBUTE_RE.exec(prose)
    if (attribute === null) {
      // Skip spaces and stray quotes; stop at the end of the tag or at a new one.
      while (at < prose.length && /[\s/"'=`]/.test(prose[at])) at++
      if (at < prose.length && (prose[at] === '>' || prose[at] === '<')) {
        inTag = false
        if (prose[at] === '>') at++
      }
      continue
    }
    at = HTML_ATTRIBUTE_RE.lastIndex
    const name = attribute[1].toLowerCase()
    const value = attribute[2] ?? attribute[3] ?? attribute[4]
    if (value === undefined || !HTML_TARGETS.has(name)) continue
    const targets = name === 'srcset' ? value.split(/,\s+/).map((part) => part.trim().split(/\s/, 1)[0].replace(/,$/, '')) : [value]
    let blank = /[\s%]/.test(value) && name !== 'srcset'
    for (const target of targets) if (onTarget(target)) blank = true
    if (blank) ranges.push([attribute.index, at])
  }
  return { inTag, ranges }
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

// Read the indentation, the list markers and a possible fence at the start of a
// line. `base` is the column where the text of the innermost list item starts:
// `listBase` when the line continues an open item, else 0.
function readLineStart(line, listBase) {
  let i = 0
  let col = 0
  const skip = () => {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) {
      col += line[i] === '\t' ? 4 - (col % 4) : 1
      i++
    }
  }
  skip()
  const start = { blank: i === line.length, indent: col, base: col >= listBase ? listBase : 0, marker: false, fence: null }
  while (col - start.base <= 3) {
    const marker = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t])/.exec(line.slice(i, i + 11))
    if (marker === null) break
    i += marker[0].length
    col += marker[0].length
    const textCol = col + 1
    skip()
    start.marker = true
    // Five or more spaces after a marker start indented code, not a fence.
    start.base = col - textCol >= 4 ? textCol : col
  }
  if (col - start.base > 3 || (line[i] !== '`' && line[i] !== '~')) return start
  let end = i
  while (line[end] === line[i]) end++
  if (end - i < 3) return start
  const info = line.slice(end)
  start.fence = {
    char: line[i],
    length: end - i,
    closes: !start.marker && info.trim().length === 0,
    opens: line[i] === '~' || !info.includes('`'),
    base: start.base,
    // CommonMark allows 3 columns; an item's own opener can sit further right.
    limit: start.base === 0 ? 3 : col + 3,
  }
  return start
}

function parseMarkdown(fileRel, text, ctx, collector) {
  const baseDir = dirOf(fileRel)
  const lines = text.split(/\r?\n/)
  const stripped = []
  const codeSpans = []
  const frontMatter = []
  const unsupported = (line) => collector.addUnresolved(fileRel, line, 'unsupported-syntax')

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

  let fence = null
  let listBase = 0
  let comment = null

  for (; idx < lines.length; idx++) {
    const line = lines[idx]
    const lineNum = idx + 1
    if (comment !== null && comment.inline && line.trim().length === 0) {
      // A comment inside a paragraph cannot cross a blank line, so it is text.
      unsupported(comment.line)
      comment = null
    }
    if (comment === null) {
      const start = readLineStart(line, fence === null ? listBase : 0)
      if (fence !== null) {
        const mark = start.fence ?? readLineStart(line.trimStart(), 0).fence
        if (mark !== null && mark.closes && mark.char === fence.char && mark.length >= fence.length && start.indent <= fence.limit) {
          fence = null
          continue
        }
        // Text left of a list item ends the item and its fence, but writers also
        // paste code there. Read such lines, and report the fence once.
        if (start.blank || start.indent >= fence.base) continue
        if (!fence.reported) {
          fence.reported = true
          unsupported(fence.line)
        }
        if (start.fence !== null && start.fence.opens && !start.fence.closes) {
          fence = { ...start.fence, line: lineNum, reported: false }
          continue
        }
      } else {
        if (start.fence !== null && start.fence.opens) {
          fence = { ...start.fence, line: lineNum, reported: false }
          if (start.marker) listBase = start.base
          continue
        }
        if (start.marker) listBase = start.base
        else if (!start.blank) listBase = Math.min(listBase, start.indent)
      }
    }

    const res = stripCommentsAndCodeSpans(line, comment !== null, codeSpans, lineNum)
    if (!res.inComment) comment = null
    else if (res.opened !== null) comment = { line: lineNum, inline: res.opened === 'inline' }
    stripped.push({ prose: res.prose, line: lineNum, isRefDef: false, spacedDef: false, brokenDef: false })
  }
  if (fence !== null && !fence.reported) unsupported(fence.line)
  if (comment !== null) unsupported(comment.line)

  // Pass 1: collect reference link definitions.
  const refDefs = new Map()
  for (const entry of stripped) {
    if (isEscaped(entry.prose, entry.prose.indexOf('['))) continue
    const m = entry.prose.match(REF_DEF_RE)
    if (m === null) continue
    const key = normalizeRefLabel(m[1])
    if (key.length === 0 || key.startsWith('^')) continue
    const tail = entry.prose.slice(m[0].length).trim()
    if (m[2] === undefined && !m[3].startsWith('<') && /^[^"'(]/.test(tail)) {
      // Not a definition: a note in brackets, a name with a bare space, or a
      // target with text after it. Report the last two.
      entry.spacedDef = !tail.includes('[') && hasExtension(tail)
      entry.brokenDef = entry.spacedDef || (!URL_SCHEME_RE.test(m[3]) && hasExtension(m[3]))
      continue
    }
    entry.isRefDef = true
    if (!refDefs.has(key)) {
      refDefs.set(key, { dest: m[2] !== undefined ? m[2] : m[3], line: entry.line })
    }
  }

  // Pass 2: explicit links, images, wikilinks, then inferred HTML targets and prose paths.
  let inTag = false
  for (const entry of stripped) {
    const { prose, line } = entry
    if (prose.trim().length === 0) {
      inTag = false
      continue
    }
    const reported = new Set()
    const lineCollector = {
      ...collector,
      addUnresolved(file, at, kind) {
        reported.add(kind)
        collector.addUnresolved(file, at, kind)
      },
    }
    const reportOnce = (kind) => {
      if (!reported.has(kind)) lineCollector.addUnresolved(fileRel, line, kind)
    }
    let { remainder, labels, broken } = entry.isRefDef || entry.spacedDef
      ? { remainder: '', labels: '', broken: false }
      : parseMarkdownLinksInLine(prose, fileRel, baseDir, line, refDefs, ctx, lineCollector)
    if (entry.brokenDef || hasOpenMarkdown(prose, remainder)) broken = true
    if (remainder.length > 0) {
      // A label can hold an image tag, but a destination such as `<a b href=c>` is a path.
      const html = scanHtmlTargets(labels, inTag, (target) => {
        const { rel, problem } = resolveLocalTarget(target, baseDir, ctx)
        if (problem !== undefined) reportOnce(problem)
        else if (rel !== undefined) collector.addInferred(rel, fileRel, 'markdown-prose', line)
        return rel !== undefined
      })
      inTag = html.inTag
      if (html.ranges.length > 0) {
        const chars = remainder.split('')
        for (const [from, to] of html.ranges) maskRange(chars, from, to)
        remainder = chars.join('')
      }
      if (FILE_AUTOLINK_RE.test(remainder)) reportOnce('outside-root')
    }
    if (broken) reportOnce('unsupported-syntax')
    scanTextForInferredPaths(remainder, fileRel, baseDir, line, 'markdown-prose', ctx, collector)
  }

  // Front matter links and paths are all inferred.
  for (const entry of frontMatter) {
    const m = entry.text.match(FRONTMATTER_KEY_RE)
    const valueText = m === null ? entry.text : m[2]
    // Without quotes, `[[1, 2]]` is a YAML list, so a miss proves nothing.
    const isLink = /["']|\]\(/.test(valueText)
    const guess = (from, to, _kind, line) => collector.addInferred(from, to, 'markdown-frontmatter', line)
    const { remainder, broken } = parseMarkdownLinksInLine(valueText, fileRel, baseDir, entry.line, new Map(), ctx, {
      addExplicit: guess,
      addInferred: guess,
      addUnresolved: (file, line, kind) => {
        if (isLink) collector.addUnresolved(file, line, kind)
      },
    })
    if (broken) unsupported(entry.line)
    scanTextForInferredPaths(remainder, fileRel, baseDir, entry.line, 'markdown-frontmatter', ctx, collector)
  }

  // Code span inferred paths (ignoring markdown link syntax written as examples).
  for (const span of codeSpans) {
    const cleaned = stripLinkSyntaxForCodeSpan(span.text)
    scanTextForInferredPaths(cleaned, fileRel, baseDir, span.line, 'markdown-code-span', ctx, collector)
  }
}

// --- package.json parser ----------------------------------------------------

// Map every quoted string of a JSON text to the lines that hold it, in one pass.
// A JSON string never goes on to the next line.
function indexJsonLines(text) {
  const index = new Map()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let open = line.indexOf('"')
    while (open !== -1) {
      let close = open + 1
      while (close < line.length && line[close] !== '"') close += line[close] === '\\' ? 2 : 1
      const quoted = line.slice(open, close + 1)
      const found = index.get(quoted)
      if (found === undefined) index.set(quoted, [i + 1])
      else if (found.at(-1) !== i + 1) found.push(i + 1)
      open = line.indexOf('"', close + 1)
    }
  }
  return index
}

// The first line at or after `fromLine` that holds `needle` as a quoted string.
function findJsonLine(index, needle, fallback = 1, fromLine = 1) {
  const found = index.get(JSON.stringify(needle)) ?? []
  let low = 0
  let high = found.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (found[middle] < fromLine) low = middle + 1
    else high = middle
  }
  return found[low] ?? fallback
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

// `exports`, `imports` and `style` name exact files. The other fields can leave
// out an extension or name a folder.
const EXACT_ENTRY_FIELDS = new Set(['exports', 'imports', 'style'])

function resolvePackageEntry(baseDir, rawTarget, field, ctx) {
  const resolved = resolveInsideRoot(baseDir, rawTarget)
  if (resolved.status !== 'ok') return resolved
  const { rel } = resolved
  if (rel !== '.' && ctx.fileSet.has(rel)) return resolved
  if (EXACT_ENTRY_FIELDS.has(field)) return { status: 'missing' }
  const types = field === 'types' || field === 'typings'
  const candidates = [`${rel === '.' ? '' : `${rel}/`}${types ? 'index.d.ts' : 'index.js'}`]
  // `.` and `./lib/` are folders, so a sibling such as `lib.js` is not a match.
  const isFolder = rel === '.' || rel === baseDir || /(?:^|\/)\.{0,2}$/.test(rawTarget)
  if (!isFolder && path.posix.extname(rel) === '') {
    candidates.unshift(...(types ? ['.d.ts'] : ['.js', '.mjs', '.cjs']).map((ext) => `${rel}${ext}`))
  } else if (!isFolder) return { status: 'missing' }
  const found = candidates.find((candidate) => ctx.fileSet.has(candidate))
  return found === undefined ? { status: 'missing' } : { status: 'ok', rel: found }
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
  const lines = indexJsonLines(text)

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
  if (typeof data.style === 'string') addEntryPath(data.style, 'style', 'package-style')

  if (typeof data.bin === 'string') {
    addEntryPath(data.bin, 'bin', 'package-bin')
  } else if (isRecord(data.bin)) {
    for (const key of Object.keys(data.bin).sort(compareCodeUnits)) {
      if (typeof data.bin[key] === 'string') addEntryPath(data.bin[key], 'bin', 'package-bin')
    }
  }

  // The file byte budget bounds this iterative walk over parsed JSON.
  const addTargets = (root, field, kind, onlyLocal) => {
    const stack = [root]
    while (stack.length > 0) {
      const value = stack.pop()
      if (typeof value === 'string') {
        // Other values name a package, except that a target cannot leave its own.
        if (!onlyLocal || value.startsWith('./')) addEntryPath(value, field, kind)
        else if (value.startsWith('../') || value.startsWith('/')) {
          collector.addUnresolved(fileRel, findJsonLine(lines, value, findJsonLine(lines, field, 1)), 'invalid-target')
        }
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

  if (data.exports !== undefined) addTargets(data.exports, 'exports', 'package-export', false)
  if (data.imports !== undefined) addTargets(data.imports, 'imports', 'package-import', true)
  if (typeof data.browser === 'string') addEntryPath(data.browser, 'browser', 'package-browser')
  else if (isRecord(data.browser)) addTargets(data.browser, 'browser', 'package-browser', true)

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
        // `::=` and `:::=` assign a variable.
        if (line[i + 2] === '=' || (line[i + 2] === ':' && line[i + 3] === '=')) return -1
        return i
      }
      return i
    }
    if (ch === '=') return -1
  }
  return -1
}

// `$(call ...)` or `${eval ...}` that fills the whole line.
function isMakeExpansion(line) {
  if (line[0] !== '$' || (line[1] !== '(' && line[1] !== '{')) return false
  const open = line[1]
  const close = open === '(' ? ')' : '}'
  let depth = 0
  for (let i = 1; i < line.length; i++) {
    if (line[i] === open) depth++
    else if (line[i] === close && --depth === 0) return i === line.length - 1
  }
  return false
}

// `$$` is a dollar sign for the shell, so it starts no expansion.
const withoutShellDollars = (text) => text.replaceAll('$$', '  ')

// An assignment whose value comes from a command can depend on any file.
function assignsFromShell(text) {
  return MAKE_SHELL_ASSIGN_RE.test(text) || MAKE_SHELL_RE.test(withoutShellDollars(text))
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
      const parts = []
      while (current.endsWith('\\') && !isEscaped(current, current.length - 1) && i + 1 < rawLines.length) {
        i++
        parts.push(current.slice(0, -1))
        current = rawLines[i].trimStart()
      }
      if (parts.length > 0) current = `${parts.join(' ')} ${current}`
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
  const suffixes = new Set(MAKE_SUFFIXES)
  const unsupported = (line) => {
    collector.addUnresolved(fileRel, line, 'unsupported-syntax')
    currentTargets = []
  }

  // `.c.o:` and `.c:` describe how to build every file with a suffix. A longer
  // unknown pair such as `.md.html:` is read the same way, because naming it as
  // a target would hide the files that it builds.
  const isSuffixRule = (rawTarget) => {
    const parts = /^(\.[^./\s]+)(\.[^./\s]+)?$/.exec(rawTarget)
    if (parts === null || SPECIAL_MAKE_TARGETS.has(rawTarget)) return false
    const resolved = resolveInsideRoot(baseDir, rawTarget)
    return !ctx.fileSet.has(resolved.rel) && (parts[2] !== undefined || suffixes.has(parts[1]))
  }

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
    const meta = { nodeId: virtualId, path: resolved.rel, virtual: !ctx.fileSet.has(virtualId), ruleParts: [headerText] }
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
        const rule = rules[rules.length - 1]
        rule.recipes.push({ text: recipeText, line: entry.line })
        if (recipeText.trim().length > 0) rule.builds = true
      }
      continue
    }

    const stripped = stripMakeComment(entry.text).trim()
    if (stripped.length === 0) continue

    const firstWord = stripped.split(/\s+/, 1)[0]
    if (MAKE_INCLUDES.has(firstWord) || firstWord === 'vpath') {
      unsupported(entry.line)
      continue
    }
    // A condition can sit inside a recipe, so the rule goes on after it.
    if (MAKE_CONDITIONALS.has(firstWord)) {
      if (assignsFromShell(stripped)) unsupported(entry.line)
      continue
    }
    if (MAKE_DIRECTIVES.has(firstWord)) {
      if (assignsFromShell(stripped)) unsupported(entry.line)
      currentTargets = []
      continue
    }

    // An expansion can create rules that this parser cannot see.
    if (isMakeExpansion(stripped) || /\$[({]eval\s/.test(stripped)) {
      unsupported(entry.line)
      continue
    }
    const colon = findRuleColon(stripped)
    if (colon === -1) {
      const assigns = MAKE_VAR_ASSIGN_RE.test(stripped)
      if (assigns ? assignsFromShell(stripped) : stripped.includes('$')) unsupported(entry.line)
      else if (assigns) currentTargets = []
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
      if (assignsFromShell(stripped.slice(rhsStart))) unsupported(entry.line)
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
    if (lhs === '.SUFFIXES') for (const suffix of rhs.split(/\s+/)) suffixes.add(suffix)
    if (rhs.length === 0 && rawTargets.some(isSuffixRule)) {
      unsupported(entry.line)
      continue
    }
    const metas = []
    for (const rawTarget of new Set(rawTargets)) {
      const meta = registerTarget(rawTarget, stripped, entry.line)
      if (meta !== null) metas.push(meta)
    }
    currentTargets = metas
    if (metas.length === 0) continue

    const prereqs = rhs.split(/\s+/).filter((tok) => tok.length > 0 && tok !== '|')
    const recipes = inlineRecipe !== null ? [{ text: inlineRecipe, line: entry.line }] : []
    const builds = inlineRecipe !== null && inlineRecipe.trim().length > 0
    rules.push({ metas, prereqs, recipes, line: entry.line, builds })
  }

  for (const meta of targetMeta.values()) {
    if (meta.virtual) {
      const version = sha256Hex(meta.ruleParts.join('\n'))
      virtualNodes.set(meta.nodeId, { version, path: meta.path })
    }
  }

  // Pass 2: resolve prerequisites and scan recipes for inferred file paths.
  for (const rule of rules) {
    let ruleReported = false
    for (const prereq of rule.prereqs) {
      if (MAKE_UNSUPPORTED_RE.test(prereq)) {
        collector.addUnresolved(fileRel, rule.line, 'unsupported-syntax')
        ruleReported = true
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

    // The recipe is part of the Makefile, so an edit there can change the file
    // that it builds. A virtual target already hashes its own rule text.
    if (rule.builds) {
      for (const meta of rule.metas) {
        if (meta.virtual) continue
        if (meta.nodeId === fileRel) collector.addUnresolved(fileRel, rule.line, 'unsupported-syntax')
        else collector.addExplicit(fileRel, meta.nodeId, 'make-rule', rule.line)
      }
    }

    for (const recipe of rule.recipes) {
      // The value of a variable or wildcard is not known, so it can name a file
      // that no rule declares. A recipe after `;` shares the line of the rule.
      const recipeWithoutAuto = recipe.text.replace(/\$(?:[*?]|[({][*?][DF]?[)}])/g, '')
      if (
        (MAKE_EXPANSION_RE.test(withoutShellDollars(recipe.text)) || /[*?]/.test(recipeWithoutAuto)) &&
        !(ruleReported && recipe.line === rule.line)
      ) {
        collector.addUnresolved(fileRel, recipe.line, 'unsupported-syntax')
      }
      for (const meta of rule.metas) {
        scanTextForInferredPaths(recipe.text, meta.nodeId, baseDir, recipe.line, 'make-recipe', ctx, collector)
      }
    }
  }
}

// --- Public API -------------------------------------------------------------

export function discoverGraph(dir, options) {
  const rootDir = validateDirPath(dir)
  return runDiscovery(rootDir, readDiscoverOptions(options)).discovery
}

// The public result, plus what a comparison needs to tell files, Make targets
// and unread entries apart.
function runDiscovery(rootDir, { maxFiles, maxFileBytes, assumeComplete }) {
  const collector = createCollector()
  const { files, truncated, unread, seen } = scanDirectory(rootDir, maxFiles, maxFileBytes, collector)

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
    const text = cat === 'other' ? null : decodeText(file.buffer)
    if (text === null) {
      unread.push({ file: file.rel, kind: cat === 'other' ? 'unsupported-format' : 'not-text' })
    } else {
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

  for (const [id, { version }] of virtualNodes) {
    if (!versions.has(id)) versions.set(id, version)
  }

  const { explicitEdges, inferredEdges, unresolved } = collector.finalize()
  unread.sort((a, b) => compareCodeUnits(a.file, b.file))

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

  const discovery = deepFreeze({
    graph: {
      scope: SCOPE,
      // A file that was not read can hold a dependency, so it blocks coverage.
      complete: assumeComplete && !truncated.files && !truncated.bytes && unresolved.length === 0 && unread.length === 0,
      nodes,
    },
    explicitEdges,
    inferredEdges,
    unresolved,
    truncated,
    unread,
  })
  return { discovery, versions, fileSet, virtualNodes, seen }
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

function readUnreadRecord(raw) {
  if (!isRecord(raw)) throw new Error('invalid options')
  for (const key of Object.keys(raw)) {
    if (!UNREAD_KEYS.has(key)) throw new Error('invalid options')
  }
  const { file, kind } = raw
  if (!isNonEmptyCode(file) || !UNREAD_KINDS.has(kind)) throw new Error('invalid options')
  return { file, kind }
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
    unread: rawUnread,
  } = discovery

  // A result saved before EG-23 has no `unread`. Leave it out of the new result
  // too: an empty list would claim that every file was read.
  if (rawUnread !== undefined && !Array.isArray(rawUnread)) throw new Error('invalid options')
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
  const unread = rawUnread === undefined ? undefined : readArray(rawUnread).map(readUnreadRecord)
  // A graph cannot claim full coverage beside a gap in the same result.
  if (ws.complete && (truncFiles || truncBytes || unresolved.length > 0 || (unread !== undefined && unread.length > 0))) {
    throw new Error('invalid options')
  }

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
    ...(unread === undefined ? {} : { unread }),
  })
}

// --- EG-22: compare two folders ---------------------------------------------

function readCompareOptions(options) {
  const confirm = new Set()
  const reject = new Set()
  if (options === undefined) return { limits: readDiscoverOptions(undefined), confirm, reject }
  if (!isRecord(options)) throw new Error('invalid options')
  for (const key of Object.keys(options)) {
    if (!COMPARE_OPTION_KEYS.has(key)) throw new Error('invalid options')
  }
  const { maxFiles, maxFileBytes, confirmations } = options
  if (confirmations !== undefined) {
    if (!isRecord(confirmations)) throw new Error('invalid options')
    for (const key of Object.keys(confirmations)) {
      if (!CONFIRM_OPTION_KEYS.has(key)) throw new Error('invalid options')
    }
    const { confirm: rawConfirm, reject: rawReject } = confirmations
    readPairList(rawConfirm, confirm, null)
    readPairList(rawReject, reject, confirm)
  }
  return { limits: readDiscoverOptions({ maxFiles, maxFileBytes }), confirm, reject }
}

// A path that a scan met but could not read, or a path below one, is not absent.
function isUnseen(id, scan) {
  if (scan.discovery.truncated.files || scan.seen.has('.')) return true
  for (let at = id; at !== ''; at = dirOf(at)) if (scan.seen.has(at)) return true
  return false
}

// Pair removed and added files with the same content one to one, and prefer a
// pair that keeps its file name.
function findMoves(removed, added, before, after) {
  const byVersion = new Map()
  for (const id of added) addToIndex(byVersion, after.versions.get(id), id)
  const moves = []
  const used = new Set()
  for (const sameName of [true, false]) {
    for (const from of removed) {
      const version = before.versions.get(from)
      if (used.has(from)) continue
      const candidates = byVersion.get(version) ?? []
      const at = sameName
        ? candidates.findIndex((to) => path.posix.basename(to) === path.posix.basename(from))
        : candidates.length - 1
      if (at < 0) continue
      const [to] = candidates.splice(at, 1)
      used.add(from)
      moves.push({ from, to, version })
    }
  }
  return moves.sort((a, b) => compareCodeUnits(a.from, b.from))
}

export function compareDirectories(oldDir, newDir, options) {
  const oldRoot = validateDirPath(oldDir)
  const newRoot = validateDirPath(newDir)
  const { limits, confirm, reject } = readCompareOptions(options)
  const before = runDiscovery(oldRoot, limits)
  const after = runDiscovery(newRoot, limits)

  const changed = []
  const added = []
  const removed = []
  const notCompared = []
  const changes = []
  // Lost access is never a deletion: the file can have moved or be out of reach.
  const lose = (id, from) => changes.push({ scope: SCOPE, id, kind: 'loseVisibility', from })

  const nodes = []
  const inputsOf = new Map()
  const ids = [...new Set([...before.versions.keys(), ...after.versions.keys()])].sort(compareCodeUnits)
  const oldNodes = new Map(before.discovery.graph.nodes.map((node) => [node.id, node]))
  for (const id of ids) {
    const from = before.versions.get(id)
    const to = after.versions.get(id)
    if (from !== undefined && to !== undefined) {
      if (from !== to) {
        changes.push({ scope: SCOPE, id, from, to })
        if (before.fileSet.has(id) && after.fileSet.has(id)) changed.push({ id, oldVersion: from, newVersion: to })
      }
    } else if (to === undefined) {
      if (before.fileSet.has(id)) {
        (isUnseen(id, after) ? notCompared : removed).push(id)
        lose(id, from)
      } else if (!after.fileSet.has(before.virtualNodes.get(id).path)) {
        // A Make target is gone. If its file exists now, the file replaces it.
        lose(id, from)
      }
    } else if (after.fileSet.has(id)) {
      if (isUnseen(id, before)) {
        notCompared.push(id)
        lose(id, to)
      } else added.push(id)
    }
    // Start from the old folder, so every change has the version it started
    // from. An entry that is gone needs no review itself; its readers do.
    const inputs = from !== undefined && to !== undefined ? oldNodes.get(id).inputs.map((input) => ({ ...input })) : []
    inputsOf.set(id, inputs)
    nodes.push({ scope: SCOPE, id, version: from ?? to, inputs })
  }

  // The loop above knows only files that a scan read. Name every other entry that
  // a scan met too, also when neither scan could read it. If one scan read the
  // files below a folder, those files already stand for that folder.
  const named = new Set(notCompared)
  for (const id of notCompared) for (let at = dirOf(id); at !== ''; at = dirOf(at)) named.add(at)
  if (notCompared.length > 0) named.add('.')
  for (const id of new Set([...before.seen, ...after.seen])) {
    if (!named.has(id) || (before.seen.has(id) && after.seen.has(id))) notCompared.push(id)
  }
  notCompared.sort(compareCodeUnits)

  // Links that only the new folder has were never part of a reviewed state, so
  // they ask for confirmation like any guess.
  const candidates = new Map()
  for (const edge of [...before.discovery.inferredEdges, ...after.discovery.explicitEdges, ...after.discovery.inferredEdges]) {
    const { from, to } = edge
    if (after.versions.has(to)) candidates.set(pairKey(from, to), { from, to })
  }
  for (const { from, to } of before.discovery.explicitEdges) candidates.delete(pairKey(from, to))
  for (const key of [...confirm, ...reject]) if (!candidates.has(key)) throw new Error('invalid options')
  const inferredEdges = []
  for (const [key, { from, to }] of candidates) {
    if (confirm.has(key)) {
      inputsOf.get(to).push({ id: from, consumedVersion: before.versions.get(from) ?? after.versions.get(from) })
    } else if (!reject.has(key)) inferredEdges.push({ from, to })
  }

  const plan = planReview({ scope: SCOPE, complete: false, nodes }, changes, { inferredEdges })
  const unchangedDerived = plan.items
    .map((item) => item.id)
    .filter((id) => before.fileSet.has(id) && after.fileSet.has(id) && before.versions.get(id) === after.versions.get(id))

  const unread = new Map()
  for (const { discovery } of [before, after]) {
    for (const { file, kind } of discovery.unread) unread.set(`${kind}:${file}`, { file, kind })
  }
  const coverage = ({ discovery }) => ({
    truncated: { ...discovery.truncated },
    unresolved: discovery.unresolved.map((entry) => ({ ...entry })),
    unread: discovery.unread.map((entry) => ({ ...entry })),
  })
  return deepFreeze({
    changed,
    added,
    removed,
    possiblyMoved: findMoves(removed, added, before, after),
    notCompared,
    unchangedDerived,
    plan,
    unread: [...unread.values()].sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.kind, b.kind)),
    discovery: { old: coverage(before), new: coverage(after) },
  })
}
