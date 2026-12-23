// Request allowlist for the demo server. Pure and DOM-free so it can be tested
// without opening a socket. A request is served only when it maps to:
//
//   /index.js                 the library entry point
//   /src/<name>.js            one library source file (no sub-directories)
//   /demo/<path>              a demo file with an allowed extension
//
// Everything else is rejected. There is no directory listing: `/demo/` maps to
// `demo/index.html` and every other directory-shaped path is rejected.

export const ALLOWED_EXTENSIONS = Object.freeze({
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
})

const MAX_TARGET_LENGTH = 2048
const MAX_SEGMENTS = 6
// A segment starts with a letter or digit, so `.`, `..` and dotfiles never match.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/
const LIBRARY_SOURCE = /^[A-Za-z0-9][A-Za-z0-9_-]*\.js$/

const reject = (status) => Object.freeze({ ok: false, status })

/**
 * Map a raw HTTP request target to a repository-relative file path.
 * Returns `{ ok: true, path, type }`, `{ ok: true, redirect }` or
 * `{ ok: false, status }`. Never throws.
 */
export function resolveAllowedPath(target, method = 'GET') {
  if (method !== 'GET' && method !== 'HEAD') return reject(405)
  if (typeof target !== 'string' || target.length === 0 || target.length > MAX_TARGET_LENGTH) {
    return reject(400)
  }
  if (target[0] !== '/') return reject(400)

  const queryAt = target.indexOf('?')
  const rawPath = queryAt === -1 ? target : target.slice(0, queryAt)
  const query = queryAt === -1 ? '' : target.slice(queryAt)

  // No encoded bytes at all: every served file has a plain ASCII name, so a
  // percent sign, backslash or control character is never legitimate.
  if (/[%\\\u0000-\u001f\u007f]/.test(rawPath)) return reject(400)
  if (rawPath.includes('//')) return reject(400)

  if (rawPath === '/') return Object.freeze({ ok: true, redirect: `/demo/${query}` })
  if (rawPath === '/demo') return Object.freeze({ ok: true, redirect: `/demo/${query}` })

  const path = rawPath === '/demo/' ? '/demo/index.html' : rawPath
  const segments = path.slice(1).split('/')
  if (segments.length > MAX_SEGMENTS) return reject(404)
  for (const segment of segments) {
    if (!SEGMENT.test(segment)) return reject(404)
  }

  const file = segments[segments.length - 1]
  const dot = file.lastIndexOf('.')
  const extension = dot === -1 ? '' : file.slice(dot + 1)
  if (!Object.hasOwn(ALLOWED_EXTENSIONS, extension)) return reject(404)
  const type = ALLOWED_EXTENSIONS[extension]

  if (segments.length === 1) {
    return segments[0] === 'index.js' ? Object.freeze({ ok: true, path: 'index.js', type }) : reject(404)
  }
  if (segments[0] === 'src') {
    return segments.length === 2 && LIBRARY_SOURCE.test(segments[1])
      ? Object.freeze({ ok: true, path: `src/${segments[1]}`, type })
      : reject(404)
  }
  if (segments[0] === 'demo') {
    return Object.freeze({ ok: true, path: segments.join('/'), type })
  }
  return reject(404)
}
