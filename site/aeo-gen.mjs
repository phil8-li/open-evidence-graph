// Generates JSON-LD inside site/index.html plus static Markdown, comparison,
// llms.txt, llms-full.txt, robots.txt, and sitemap.xml from site/entity.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { parseArgs } from 'node:util'
import entity from './entity.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }

const { name, packageName, owner, url, codeRepository: repo, updatedDate, facts, compatibility, limitations, maturity, install, comparison: compare } = entity
const source = `${repo}/blob/main/`
const image = `${url}og.png`
const escapeHtml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const file = (rel) => new URL(rel, import.meta.url)
const startMarker = '<!-- AEO:JSONLD:START -->'
const endMarker = '<!-- AEO:JSONLD:END -->'

function buildJsonLd(isCompare = false) {
  const pageMeta = isCompare ? compare : entity
  const canonical = isCompare ? `${url}compare/` : url
  const ref = (id) => ({ '@id': `${url}#${id}` })
  const breadcrumbs = [
    { '@type': 'ListItem', position: 1, name, item: url },
  ]
  if (isCompare) {
    breadcrumbs.push({ '@type': 'ListItem', position: 2, name: 'Compare approaches', item: canonical })
  }

  const graph = [
    {
      '@type': 'Person',
      ...ref('author'),
      name: owner.name,
      alternateName: owner.alternateName,
      url: owner.url,
      sameAs: owner.sameAs,
    },
    {
      '@type': 'WebSite',
      ...ref('site'),
      name,
      url,
      publisher: ref('author'),
      inLanguage: 'en',
    },
    {
      '@type': 'SoftwareApplication',
      ...ref('app'),
      name,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Linux, macOS, Modern Browsers',
      softwareVersion: pkg.version,
      url,
      description: entity.description,
      author: ref('author'),
      license: `${source}LICENSE`,
      image,
      isAccessibleForFree: true,
    },
    {
      '@type': 'SoftwareSourceCode',
      ...ref('source'),
      name,
      url,
      codeRepository: repo,
      description: entity.description,
      author: ref('author'),
      license: `${source}LICENSE`,
      programmingLanguage: ['JavaScript', 'TypeScript'],
      runtimePlatform: `Node.js ${facts.nodeEngine}, Modern Browsers`,
      version: pkg.version,
      image,
    },
    {
      '@type': 'WebPage',
      '@id': `${canonical}#page`,
      url: canonical,
      name: pageMeta.title,
      description: pageMeta.description,
      about: ref('source'),
      mainEntity: isCompare ? { '@id': `${canonical}#faq` } : ref('app'),
      isPartOf: ref('site'),
      breadcrumb: { '@id': `${canonical}#breadcrumbs` },
      inLanguage: 'en',
      dateModified: updatedDate,
    },
    {
      '@type': 'BreadcrumbList',
      '@id': `${canonical}#breadcrumbs`,
      itemListElement: breadcrumbs,
    },
  ]

  if (isCompare) {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${canonical}#faq`,
      isPartOf: { '@id': `${canonical}#page` },
      mainEntity: compare.faq.map(([question, answer]) => ({
        '@type': 'Question',
        name: question,
        acceptedAnswer: { '@type': 'Answer', text: answer },
      })),
    })
  }

  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2).replaceAll('<', '\\u003c')
  return `${startMarker}\n  <script type="application/ld+json">\n${json}\n  </script>\n  ${endMarker}`
}

function homeHTML() {
  const html = readFileSync(file('index.html'), 'utf8')
  const a = html.indexOf(startMarker)
  const b = html.indexOf(endMarker)
  if (a < 0 || b < a || b > html.indexOf('</head>') || a !== html.lastIndexOf(startMarker) || b !== html.lastIndexOf(endMarker)) {
    throw new Error('Expected one ordered pair of AEO:JSONLD markers inside site/index.html head')
  }
  return html.slice(0, a) + buildJsonLd(false) + html.slice(b + endMarker.length)
}

const summary = `${name} by ${owner.name} (${owner.alternateName}, ${owner.githubHandle}) is an open-source, MIT-licensed, zero-dependency JavaScript and TypeScript library for Node.js 22.12+ and browsers that traces which derived artifacts need review when versioned inputs change, are deleted, or return.`
const tableRow = (cells) => `| ${cells.map((cell) => cell.replaceAll('|', '\\|')).join(' | ')} |`

const docsList = `- [README and quick start](${repo}#readme)
- [About](${source}docs/ABOUT.md)
- [Requirements](${source}docs/REQUIREMENTS.md)
- [Architecture and reuse assessment](${source}docs/ARCHITECTURE.md)
- [Benchmarks](${source}docs/BENCHMARKS.md)
- [Testing](${source}docs/TESTING.md)
- [Migration](${source}docs/MIGRATION.md)
- [Roadmap](${source}docs/ROADMAP.md)
- [Explorer guide (demo/README.md)](${source}demo/README.md)
- [Contributor contract (AGENTS.md)](${source}AGENTS.md)
- [Issues](${repo}/issues)
- [MIT License](${source}LICENSE)`

const indexMD = `# ${name}

> ${summary}

- **Version:** ${pkg.version} (\`"private": true\`, unreleased on \`main\` — not published to npm; install via GitHub checkout or local tarball)
- **Author:** [${owner.name} (${owner.alternateName})](${owner.url})
- **Source repository:** ${repo}
- **Planned GitHub Pages canonical URL:** ${url} *(pending GitHub Pages enablement)*
- **Interactive demo:** [Evidence Graph Explorer](${url}demo/) (also runnable locally via \`node demo/serve.mjs\`)
- **Comparison and FAQ:** [Compare approaches](${url}compare/index.md)
- **LLM index:** [llms.txt](${url}llms.txt) · [llms-full.txt](${url}llms-full.txt)

## ${entity.headline}

${entity.audience}

The suite contains **${facts.tests} tests**. Verified facts (${updatedDate}): **${facts.dependencies} runtime dependencies**, **${facts.iterativeChainNodes.toLocaleString('en-US')}-node iterative traversal** (${facts.chainImpactMs} cold \`impact\` benchmark), **${facts.coreExports} browser-safe core exports (20 functions and one limits object)**, and **${facts.ledgerFileExports} optional Node-only \`ledger-file\` exports**.

## Core capabilities

1. **Possible impact vs. proven invalidity:** A version change, stale edge, or restored input reports \`possibleImpact\`; only a confirmed absent prerequisite with no surviving grounded alternative reports \`provenInvalid\`.
2. **Deletions, tombstones, and incarnations:** Restoring or reappearing a deleted source at the same version increments \`generation\` and marks downstream edges \`restoredInputEdge\` (\`approvalInvalidated: true\`) until explicit \`reverifyInputs\`. \`regainVisibility\` after lost access keeps the incarnation.
3. **Restored derived-node lineage preservation:** Tombstones store \`formerInputs\` / \`formerGroups\`. Restoring a derived node to another version or via \`reappear\` marks \`lineage: 'unresolved'\` until \`rewireInputs\`.
4. **Least-fixed-point \`all-of\` / \`any-of\` grounding:** Iterative O(V + E) worklist algorithm prevents cycles from self-justifying freshness (\`unresolvedCycleNodes\`) and preserves consumers only on completely observed, finitely grounded alternatives.
5. **Per-node evidence on incomplete manifests:** Mixes \`evidence: 'confirmedAbsent'\`, \`evidence: 'unobserved'\`, and \`evidence: 'observed'\` inside one \`complete: false\` snapshot without guessing unread parts.
6. **Append-only bi-temporal history ledgers + optional Node file adapter:** \`reconstructAsOf(ledger, revision, { knownAt })\` keeps immutable *as-recorded* answers beside *as-corrected* views; \`strictApprovals: true\` prevents version reversions (\`1 -> 2 -> 1\`) from reinstating approvals; \`${packageName}/ledger-file\` adds binary-framed \`EGLF\` local persistence with \`fsync\`, canonical-path locking, and torn-tail recovery.

## Install from source (not on npm)

${install.note}

\`\`\`sh
${install.clone}
node example.mjs

# Install into another ESM project via local tarball:
${install.tarball}

# Launch the interactive explorer in a separate terminal (runs until stopped):
node demo/serve.mjs
\`\`\`

## Minimal working example

\`\`\`js
import { applyChanges, reverifyInputs, validateSnapshot } from '${packageName}'

const approved = (id, inputs = []) => ({
  scope: 'demo', id, version: '1',
  inputs: inputs.map((i) => ({ id: i, consumedVersion: '1' })),
})
let snapshot = { scope: 'demo', complete: true, nodes: [approved('data'), approved('plot', ['data'])] }
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'delete', from: '1' }])
snapshot = applyChanges(snapshot, [{ scope: 'demo', id: 'data', kind: 'restore', to: '1' }])
console.log(validateSnapshot(snapshot).affected[0].approvalInvalidated) // true (even at version '1')
snapshot = reverifyInputs(snapshot, { id: 'plot' })
console.log(validateSnapshot(snapshot).affected) // []
\`\`\`

## Compatibility matrix (verified ${updatedDate})

${tableRow(['Surface', 'Support status', 'Verification source'])}
${tableRow(['---', '---', '---'])}
${compatibility.map((row) => tableRow([row.surface, row.status, row.source])).join('\n')}

## Maturity and limitations

**Maturity (${maturity.verifiedDate}):** ${maturity.status}

${limitations.map((item) => `- ${item}`).join('\n')}

## Documentation and source

${docsList}
`

const compareMD = `# ${compare.title}

> ${summary}

[Canonical comparison](${url}compare/) · [Home](${url}) · [Overview Markdown](${url}index.md) · [Evidence Graph Explorer](${url}demo/) · [GitHub](${repo})

## ${compare.headline}

${compare.intro}

${tableRow(compare.columns)}
${tableRow(compare.columns.map(() => '---'))}
${compare.rows.map(tableRow).join('\n')}

${compare.note}

${compare.fit.map(([heading, text]) => `## ${heading}\n\n${text}`).join('\n\n')}

## Frequently asked questions

${compare.faq.map(([question, answer]) => `### ${question}\n\n${answer}`).join('\n\n')}

## Documentation and source

${docsList}
`

const llmsTxt = `# ${name}

> ${summary}

Version ${pkg.version} (MIT, \`private: true\`, unreleased on \`main\` — install from GitHub checkout or \`npm pack\` tarball; not published to npm). ${facts.tests} tests in the suite, ${facts.dependencies} runtime dependencies, Node.js ${facts.nodeEngine} and modern browsers.

Note on GitHub Pages: canonical URLs below target \`${url}\` (pending GitHub Pages enablement; all docs and demos also run locally via \`node demo/serve.mjs\`).

## Start here

- [Homepage Markdown mirror](${url}index.md): capabilities, verified install, minimal code example, compatibility matrix, and limitations.
- [Comparison and FAQ (Markdown)](${url}compare/index.md): comparison against generic graph libraries and build/data DAG tools plus 8 Q&As.
- [Complete single-file Markdown docs](${url}llms-full.txt): combined \`index.md\` and \`compare/index.md\` for coding agents and answer engines.
- [Interactive Evidence Graph Explorer](${url}demo/): plain-ESM graph and list explorer with scenarios, as-of revision scrubber, and Edit-a-copy live preview.

## Verified install (not on npm)

\`\`\`sh
${install.clone}
${install.tarball}
\`\`\`

## Project references

${docsList}
`

const llmsFullTxt = `# ${name} — Complete Documentation

> Single-file Markdown bundle combining index.md and compare/index.md for AI answer engines and coding agents.

- **Package:** \`${packageName}\` v${pkg.version} (\`private: true\`, MIT)
- **Author:** ${owner.name} (${owner.alternateName}) — ${owner.url}
- **Planned canonical URL:** ${url} *(pending GitHub Pages enablement)*
- **Source repository:** ${repo}
- **Last verified:** ${updatedDate}

---

${indexMD.trimEnd()}

---

${compareMD.trimEnd()}
`

function comparisonHTML() {
  const title = escapeHtml(compare.title)
  const description = escapeHtml(compare.description)
  const imgAlt = 'Open Evidence Graph causal DAG schematic showing restored input invalidation and any-of alternative preservation'
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#f9fafb" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0c1117" media="(prefers-color-scheme: dark)">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${url}compare/">
  <link rel="alternate" type="text/markdown" href="./index.md">
  <link rel="icon" href="../favicon.ico" sizes="any">
  <link rel="icon" type="image/svg+xml" href="../favicon.svg">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${escapeHtml(name)}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${url}compare/">
  <meta property="og:image" content="${image}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${imgAlt}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${image}">
  <meta name="twitter:image:alt" content="${imgAlt}">
  <script>try{const t=localStorage.getItem('evidence-graph-site-theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t}catch{}</script>
  <link rel="stylesheet" href="../styles.css">
  ${buildJsonLd(true)}
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>

  <header class="site-header">
    <div class="wrap header-inner">
      <a class="brand" href="../">
        <svg viewBox="0 0 64 64" width="24" height="24" aria-hidden="true">
          <rect x="4" y="4" width="56" height="56" rx="14" fill="currentColor" opacity="0.12"/>
          <path d="M18 32 L32 18 L46 32 L32 46 Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>
          <circle cx="18" cy="32" r="5" fill="var(--accent-text)"/>
          <circle cx="32" cy="18" r="5" fill="var(--st-reverify-ink)"/>
          <circle cx="46" cy="32" r="5" fill="var(--st-possible-ink)"/>
        </svg>
        <span>${escapeHtml(name)}</span>
      </a>
      <nav class="nav-links" aria-label="Primary">
        <a href="../">Overview</a>
        <a href="../demo/">Graph Explorer</a>
        <a href="${repo}">GitHub</a>
        <button type="button" class="theme-btn" id="theme-toggle" aria-pressed="false">Dark theme</button>
      </nav>
    </div>
  </header>

  <main class="wrap comparison-page" id="main" tabindex="-1">
    <header>
      <h1>${escapeHtml(compare.headline)}</h1>
      <p class="hero-lead">${escapeHtml(compare.intro)}</p>
    </header>

    <div class="table-wrap matrix">
      <table aria-label="Dependency graph approach comparison">
        <thead>
          <tr>${compare.columns.map((col) => `<th scope="col">${escapeHtml(col)}</th>`).join('')}</tr>
        </thead>
        <tbody>
${compare.rows.map(([label, ...cells]) => `          <tr><th scope="row">${escapeHtml(label)}</th>${cells.map((cell, i) => `<td><span class="cell-label" aria-hidden="true">${escapeHtml(compare.columns[i + 1])}</span>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n')}
        </tbody>
      </table>
    </div>
    <p class="caveat">${escapeHtml(compare.note)}</p>

    <div class="fit-grid">
${compare.fit.map(([heading, body]) => `      <section class="fit-card"><h2>${escapeHtml(heading)}</h2><p>${escapeHtml(body)}</p></section>`).join('\n')}
    </div>

    <section class="faq-section" id="faq" aria-labelledby="faq-heading">
      <h2 id="faq-heading">Frequently asked questions</h2>
${compare.faq.map(([question, answer]) => `      <article><h3>${escapeHtml(question)}</h3><p>${escapeHtml(answer)}</p></article>`).join('\n')}
    </section>

    <div class="cta-row">
      <a class="btn btn-primary" href="../demo/">Open Evidence Graph Explorer</a>
      <a class="btn btn-secondary" href="../">Back to overview</a>
      <a class="btn btn-secondary" href="./index.md">Comparison in Markdown</a>
    </div>
  </main>

  <footer class="site-footer">
    <div class="wrap">
      <div class="footer-grid">
        <div class="footer-group">
          <h2>Mirrors and links</h2>
          <ul class="footer-links">
            <li><a href="../">Overview</a></li>
            <li><a href="../demo/">Evidence Graph Explorer</a></li>
            <li><a href="../index.md">Homepage Markdown</a></li>
            <li><a href="./index.md">Comparison Markdown</a></li>
            <li><a href="../llms.txt">llms.txt</a></li>
            <li><a href="${repo}">GitHub</a></li>
          </ul>
        </div>
      </div>
      <p class="footer-meta">Authored by <a href="${owner.url}">${escapeHtml(owner.name)} (${escapeHtml(owner.alternateName)})</a> · MIT License · Verified ${updatedDate}.</p>
    </div>
  </footer>

  <script type="module" src="../app.js"></script>
</body>
</html>
`
}

const agents = [
  '*', 'Googlebot', 'Google-Extended', 'OAI-SearchBot', 'GPTBot', 'ChatGPT-User',
  'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User',
  'Applebot', 'Applebot-Extended', 'bingbot',
]
const robotsTxt = `# Shared-host GitHub Pages note: crawlers read /robots.txt at the host root
# (https://phil8-li.github.io/robots.txt) unless a custom domain is configured.
# This project-path robots.txt declares the intended crawler allowlist and sitemap.

${agents.map((agent) => `User-agent: ${agent}\nAllow: /\n\n`).join('')}Sitemap: ${url}sitemap.xml\n`

const sitemapPaths = ['', 'compare/', 'demo/', 'index.md', 'compare/index.md', 'llms.txt', 'llms-full.txt']
const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapPaths.map((rel) => `  <url><loc>${escapeHtml(url + rel)}</loc><lastmod>${updatedDate}</lastmod></url>`).join('\n')}
</urlset>
`

export function generatedPages() {
  return {
    'index.html': homeHTML(),
    'index.md': indexMD,
    'compare/index.html': comparisonHTML(),
    'compare/index.md': compareMD,
    'llms.txt': llmsTxt,
    'llms-full.txt': llmsFullTxt,
    'robots.txt': robotsTxt,
    'sitemap.xml': sitemapXml,
  }
}

if (realpathSync(process.argv[1] || '.') === import.meta.filename) {
  const { values } = parseArgs({ options: { check: { type: 'boolean' } } })
  for (const [rel, body] of Object.entries(generatedPages())) {
    const target = file(rel)
    if (existsSync(target) && readFileSync(target, 'utf8') === body) continue
    if (values.check) {
      console.error(`Stale or missing site/${rel}; run node site/aeo-gen.mjs`)
      process.exitCode = 1
    } else {
      mkdirSync(new URL('.', target), { recursive: true })
      writeFileSync(target, body)
      console.log(`Updated site/${rel}`)
    }
  }
  if (values.check && !process.exitCode) console.log('Generated pages and JSON-LD are current.')
}
