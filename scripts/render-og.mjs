#!/usr/bin/env node
// Render `site/og.svg` into the 1200x630 `site/og.png` social preview image.
// Zero npm dependencies: uses headless Chrome/Chromium when available (for
// accurate SVG font and rounded-rect rendering), falling back to rsvg-convert,
// resvg, or ImageMagick `magick`.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_INPUT = join(ROOT_DIR, 'site', 'og.svg')
const DEFAULT_OUTPUT = join(ROOT_DIR, 'site', 'og.png')
const EXPECTED_WIDTH = 1200
const EXPECTED_HEIGHT = 630
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function parseArgs(argv) {
  let input = DEFAULT_INPUT
  let output = DEFAULT_OUTPUT
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--input' && argv[i + 1]) input = resolve(argv[++i])
    else if (arg === '--output' && argv[i + 1]) output = resolve(argv[++i])
    else throw new Error('Usage: node scripts/render-og.mjs [--input <svg>] [--output <png>]')
  }
  return { input, output }
}

function hasCommand(cmd) {
  const res = spawnSync(cmd, ['--version'], { stdio: 'ignore' })
  return !res.error && res.status === 0
}

function renderWithChrome(chromeCmd, svgText, outputPath) {
  const work = mkdtempSync(join(tmpdir(), 'oeg-render-og-'))
  try {
    const htmlPath = join(work, 'og.html')
    const html = [
      '<!doctype html>',
      '<html><head><meta charset="utf-8"><style>',
      `*{margin:0;padding:0;box-sizing:border-box}`,
      `html,body{width:${EXPECTED_WIDTH}px;height:${EXPECTED_HEIGHT}px;overflow:hidden;background:#0c1117}`,
      `img{display:block;width:${EXPECTED_WIDTH}px;height:${EXPECTED_HEIGHT}px}`,
      '</style></head><body>',
      '<img alt="" src="data:image/svg+xml;base64,' + Buffer.from(svgText).toString('base64') + '">',
      '</body></html>',
    ].join('')
    writeFileSync(htmlPath, html, 'utf8')
    const res = spawnSync(
      chromeCmd,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        `--window-size=${EXPECTED_WIDTH},${EXPECTED_HEIGHT}`,
        `--screenshot=${outputPath}`,
        pathToFileURL(htmlPath).href,
      ],
      { encoding: 'utf8' },
    )
    return !res.error && res.status === 0
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function verifyPng(outputPath) {
  const png = readFileSync(outputPath)
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Rendered output is not a valid PNG')
  }
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width !== EXPECTED_WIDTH || height !== EXPECTED_HEIGHT) {
    throw new Error(`Expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT} PNG, got ${width}x${height}`)
  }
  return png.length
}

const { input, output } = parseArgs(process.argv.slice(2))
const svgText = readFileSync(input, 'utf8')

let renderedBy = null
const chromeCandidates = [process.env.CHROME, 'google-chrome', 'chromium', 'chromium-browser'].filter(Boolean)
for (const cmd of chromeCandidates) {
  if (hasCommand(cmd) && renderWithChrome(cmd, svgText, output)) {
    renderedBy = cmd
    break
  }
}

if (renderedBy === null && hasCommand('rsvg-convert')) {
  const res = spawnSync('rsvg-convert', ['-w', String(EXPECTED_WIDTH), '-h', String(EXPECTED_HEIGHT), '-o', output, input])
  if (!res.error && res.status === 0) renderedBy = 'rsvg-convert'
}

if (renderedBy === null && hasCommand('resvg')) {
  const res = spawnSync('resvg', ['-w', String(EXPECTED_WIDTH), '-h', String(EXPECTED_HEIGHT), input, output])
  if (!res.error && res.status === 0) renderedBy = 'resvg'
}

if (renderedBy === null && hasCommand('magick')) {
  const res = spawnSync('magick', ['-background', '#0c1117', '-density', '96', input, '-resize', `${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}!`, output])
  if (!res.error && res.status === 0) renderedBy = 'magick'
}

if (renderedBy === null) {
  console.error('No SVG-to-PNG renderer found (tried Chrome/Chromium, rsvg-convert, resvg, magick).')
  process.exit(1)
}

const bytes = verifyPng(output)
console.log(`Rendered ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT} PNG (${bytes} bytes) via ${renderedBy}`)
