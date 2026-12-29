// Audits source truth, SEO/AEO metadata, JSON-LD, FAQ parity, robots.txt, sitemap.xml,
// and optionally live HTTP responses via --base-url http://127.0.0.1:<port>/
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { generatedPages } from './aeo-gen.mjs'
import { stageDemoHtml } from './stage.mjs'
import entity from './entity.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const { values } = parseArgs({ options: { 'base-url': { type: 'string' } } })
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const { url, facts, name, packageName, codeRepository: repo, comparison } = entity
const pages = generatedPages()
const home = pages['index.html']
const compare = pages['compare/index.html']
const route = (rel) => rel.replace(/index\.html$/, '')
const readme = read('../README.md')

// 1. Byte parity for all generated files
for (const [rel, expected] of Object.entries(pages)) {
  assert.equal(read(rel), expected, `${rel} is stale; run node site/aeo-gen.mjs`)
}

// 2. Package truth checks
assert.equal(pkg.name, packageName)
assert.equal(pkg.version, entity.version)
assert.equal(pkg.license, entity.license)
assert.equal(pkg.private, true)
assert.equal(Object.keys(pkg.dependencies ?? {}).length, facts.dependencies)
assert.equal(new Date(entity.updatedDate).toISOString().slice(0, 10), entity.updatedDate)
assert(entity.updatedDate <= new Date().toISOString().slice(0, 10), 'Future lastmod')
assert(entity.queries.length >= 8, 'Expected at least 8 priority AEO queries')
assert(!pkg.files.includes('site'), 'site/ must stay outside package.json files')

function text(html) {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ')
    .trim()
}

function checkPage(html, relPath, expected) {
  const canonical = url + relPath
  const only = (regex, label) => {
    const matches = [...html.matchAll(regex)]
    assert.equal(matches.length, 1, `${canonical}: expected one ${label}`)
    return matches[0][1]
  }
  const tag = (selector, key, value, attr) => {
    const tags = [...html.matchAll(new RegExp(`<${selector}\\b[^>]*>`, 'gi'))]
      .filter(([t]) => t.includes(`${key}="${value}"`))
    assert.equal(tags.length, 1, `${canonical}: expected one ${value}`)
    const val = tags[0][0].match(new RegExp(`\\b${attr}="([^"]+)"`))?.[1]
    assert(val, `${canonical}: ${value} missing ${attr}`)
    return text(val)
  }
  const meta = (key) => tag('meta', key.startsWith('og:') ? 'property' : 'name', key, 'content')

  assert.match(html, /^<!doctype html>\s*<html lang="en">/i)
  assert.equal(text(only(/<title>(.*?)<\/title>/gs, 'title')), expected.title)
  assert.equal(text(only(/<h1\b[^>]*>(.*?)<\/h1>/gs, 'h1')), expected.headline)
  assert.equal(meta('description'), expected.description)
  assert.notEqual(expected.title, expected.description)
  assert.equal(meta('color-scheme'), 'light dark')
  assert.equal(tag('link', 'rel', 'canonical', 'href'), canonical)
  assert.equal(new URL(tag('link', 'type', 'text/markdown', 'href'), canonical).href, canonical + 'index.md')
  assert.equal(meta('og:url'), canonical)
  assert.equal(meta('og:title'), expected.title)
  assert.equal(meta('og:description'), expected.description)
  assert.equal(meta('og:image'), url + 'og.png')
  assert.equal(meta('og:image:width'), '1200')
  assert.equal(meta('og:image:height'), '630')
  assert.equal(meta('twitter:card'), 'summary_large_image')
  assert.equal(meta('twitter:image'), url + 'og.png')
  assert.doesNotMatch(html, /<meta\b[^>]*\b(?:noindex|nofollow)\b/i)

  const data = JSON.parse(only(/<script type="application\/ld\+json">(.*?)<\/script>/gs, 'JSON-LD'))
  assert.equal(data['@context'], 'https://schema.org')
  assert.doesNotMatch(JSON.stringify(data), /"(?:aggregateRating|ratingValue|review|offers)":/)
  const nodes = Object.fromEntries(data['@graph'].map((node) => [node['@type'], node]))
  assert.equal(nodes.Person.name, entity.owner.name)
  assert.equal(nodes.Person.alternateName, entity.owner.alternateName)
  assert.equal(nodes.Person.url, entity.owner.url)
  assert.equal(nodes.WebSite.url, url)
  assert.equal(nodes.SoftwareApplication.softwareVersion, pkg.version)
  assert.equal(nodes.SoftwareSourceCode.codeRepository, repo)
  assert.equal(nodes.SoftwareSourceCode.version, pkg.version)
  assert.equal(nodes.WebPage.url, canonical)
  assert.equal(nodes.WebPage.name, expected.title)
  assert.equal(nodes.WebPage.description, expected.description)
  assert.ok(nodes.BreadcrumbList.itemListElement.length >= 1)
  assert.equal(Boolean(nodes.FAQPage), relPath === 'compare/')
  return nodes
}

checkPage(home, '', entity)
const { FAQPage } = checkPage(compare, 'compare/', comparison)

// 2b. Staged demo/index.html metadata, JSON-LD, and real favicon checks
const stagedDemo = stageDemoHtml(read('../demo/index.html'))
function checkStagedDemo(html) {
  const canonical = `${url}demo/`
  const only = (regex, label) => {
    const matches = [...html.matchAll(regex)]
    assert.equal(matches.length, 1, `${canonical}: expected one ${label}`)
    return matches[0][1]
  }
  const tag = (selector, key, value, attr) => {
    const tags = [...html.matchAll(new RegExp(`<${selector}\\b[^>]*>`, 'gi'))]
      .filter(([t]) => t.includes(`${key}="${value}"`))
    assert.equal(tags.length, 1, `${canonical}: expected one ${value}`)
    const val = tags[0][0].match(new RegExp(`\\b${attr}="([^"]+)"`))?.[1]
    assert(val, `${canonical}: ${value} missing ${attr}`)
    return text(val)
  }
  const meta = (key) => tag('meta', key.startsWith('og:') ? 'property' : 'name', key, 'content')

  const title = text(only(/<title>(.*?)<\/title>/gs, 'title'))
  const description = meta('description')
  assert(title.length > 0 && description.length > 0 && title !== description, `${canonical}: title and description must be present and distinct`)
  assert.equal(tag('link', 'rel', 'canonical', 'href'), canonical)
  assert.doesNotMatch(html, /href="data:,"/, `${canonical}: must not keep data:, placeholder favicon`)
  assert(html.includes('href="../favicon.svg"'), `${canonical}: missing ../favicon.svg`)
  assert(html.includes('href="../favicon.ico"'), `${canonical}: missing ../favicon.ico`)
  assert.equal(meta('og:url'), canonical)
  assert.equal(meta('og:title'), title)
  assert.equal(meta('og:description'), description)
  assert.equal(meta('og:image'), url + 'og.png')
  assert.equal(meta('og:image:width'), '1200')
  assert.equal(meta('og:image:height'), '630')
  assert.equal(meta('twitter:card'), 'summary_large_image')
  assert.equal(meta('twitter:title'), title)
  assert.equal(meta('twitter:description'), description)
  assert.equal(meta('twitter:image'), url + 'og.png')
  assert.doesNotMatch(html, /<meta\b[^>]*\b(?:noindex|nofollow)\b/i)

  const data = JSON.parse(only(/<script type="application\/ld\+json">(.*?)<\/script>/gs, 'JSON-LD'))
  assert.equal(data['@context'], 'https://schema.org')
  assert.doesNotMatch(JSON.stringify(data), /"(?:aggregateRating|ratingValue|review|offers)":/)
  const nodes = Object.fromEntries(data['@graph'].map((node) => [node['@type'], node]))
  assert.equal(nodes.WebPage.url, canonical)
  assert.equal(nodes.WebPage.name, title)
  assert.equal(nodes.WebPage.description, description)
  assert.equal(nodes.BreadcrumbList.itemListElement.length, 2)
}
checkStagedDemo(stagedDemo)

// 3. Visible FAQ parity on compare/
const visibleFaq = [...compare.matchAll(/<article><h3>(.*?)<\/h3><p>(.*?)<\/p><\/article>/gs)]
  .map(([, q, a]) => [text(q), text(a)])
assert(visibleFaq.length >= 8, 'Expected at least 8 visible FAQ entries')
assert.deepEqual(visibleFaq, comparison.faq)
assert.deepEqual(FAQPage.mainEntity, visibleFaq.map(([q, a]) => ({
  '@type': 'Question',
  name: q,
  acceptedAnswer: { '@type': 'Answer', text: a },
})))
for (const [q, a] of visibleFaq) {
  assert(pages['compare/index.md'].includes(`### ${q}\n\n${a}`), `Missing FAQ in compare/index.md: ${q}`)
}

// 4. Home content, verified facts, and non-npm install truth
const mainText = text(home.match(/<main\b[^>]*>(.*?)<\/main>/s)[1])
assert(read('og.svg').includes(`>${facts.tests} tests`), 'Stale test count in og.svg')
for (const term of [name, entity.owner.name, 'MIT', `${facts.tests} tests`, `${facts.dependencies} runtime dependencies`, 'private', `${packageName}-${pkg.version}.tgz`]) {
  assert(mainText.includes(term), `Home content missing required fact: ${term}`)
}
for (const corpus of [mainText, pages['index.md'], pages['llms.txt'], pages['llms-full.txt'], readme]) {
  assert.doesNotMatch(corpus, new RegExp(`npm install\\s+(?:-g\\s+)?${packageName}(?:\\s|$)`), 'Must never imply npm registry install for private: true package')
}
assert(readme.startsWith(`# ${name}\n`))
assert(readme.includes(`${packageName}-${pkg.version}.tgz`))
for (const rel of ['demo/', 'compare/', 'index.md', 'llms.txt', 'llms-full.txt']) {
  assert(home.includes(`href="./${rel}"`), `Home missing link to ./${rel}`)
}

// 5. robots.txt and sitemap.xml checks
const robots = pages['robots.txt']
for (const agent of [
  '*', 'Googlebot', 'Google-Extended', 'OAI-SearchBot', 'GPTBot', 'ChatGPT-User',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User',
  'Applebot', 'Applebot-Extended', 'bingbot',
]) {
  assert(robots.includes(`User-agent: ${agent}\nAllow: /\n`), `Missing robots allow rule for ${agent}`)
}
assert(robots.includes(`Sitemap: ${url}sitemap.xml`))

const sitemapMatches = [...pages['sitemap.xml'].matchAll(/<loc>(.*?)<\/loc><lastmod>(.*?)<\/lastmod>/g)]
const expectedLocs = [...Object.keys(pages).filter((p) => !['robots.txt', 'sitemap.xml'].includes(p)).map((p) => url + route(p)), `${url}demo/`].sort()
assert.deepEqual(sitemapMatches.map(([, loc]) => loc).sort(), expectedLocs)
for (const [, , lastmod] of sitemapMatches) {
  assert.equal(lastmod, entity.updatedDate)
}

console.log(`SEO/AEO audit passed: ${sitemapMatches.length} sitemap URLs, ${visibleFaq.length} FAQs, v${pkg.version}, ${facts.tests} tests.`)

// 6. Optional live HTTP check against staged build
if (values['base-url'] !== undefined) {
  const base = new URL(values['base-url'].replace(/\/*$/, '/'))
  assert(['http:', 'https:'].includes(base.protocol) && !base.search && !base.hash, 'Use an HTTP(S) directory URL')
  for (const rel of [...Object.keys(pages), 'demo/index.html', 'index.js', 'og.png', 'og.svg', 'favicon.ico', 'favicon.svg']) {
    const target = new URL(route(rel), base)
    const res = await fetch(target, { signal: AbortSignal.timeout(15000), redirect: 'error' })
    assert.equal(res.status, 200, `${target} returned HTTP ${res.status}`)
    assert.doesNotMatch(res.headers.get('x-robots-tag') || '', /noindex/i)
    if (rel === 'og.png') {
      assert.match(res.headers.get('content-type') || '', /^image\/png/)
      assert((await res.arrayBuffer()).byteLength > 0)
    } else if (rel === 'favicon.ico') {
      assert((await res.arrayBuffer()).byteLength > 0)
    } else if (rel === 'demo/index.html') {
      assert.equal(await res.text(), stagedDemo, `Served ${target} differs from staged demo HTML`)
    } else if (rel in pages) {
      assert.equal(await res.text(), pages[rel], `Served ${target} differs from generated source`)
    }
    console.log(`HTTP 200 ${target}`)
  }
}
