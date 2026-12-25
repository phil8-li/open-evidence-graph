const STORAGE_KEY = 'evidence-graph-site-theme'
const LIGHT_COLOR = '#f9fafb'
const DARK_COLOR = '#0c1117'

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme
  const btn = document.getElementById('theme-toggle')
  if (btn) {
    btn.setAttribute('aria-pressed', String(theme === 'dark'))
    btn.textContent = theme === 'dark' ? 'Light theme' : 'Dark theme'
  }
  const metas = document.querySelectorAll('meta[name="theme-color"]')
  for (const meta of metas) {
    if (!meta.media) meta.setAttribute('content', theme === 'dark' ? DARK_COLOR : LIGHT_COLOR)
  }
}

function initTheme() {
  const btn = document.getElementById('theme-toggle')
  if (!btn) return
  let saved = null
  try {
    saved = localStorage.getItem(STORAGE_KEY)
  } catch {}
  const initial = saved === 'dark' || saved === 'light'
    ? saved
    : (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  applyTheme(initial)
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch {}
  })
}

function initCopyButtons() {
  const status = document.getElementById('copy-status')
  for (const btn of document.querySelectorAll('[data-copy-target]')) {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copyTarget)
      if (!target) return
      const text = target.textContent || ''
      try {
        await navigator.clipboard.writeText(text)
        const original = btn.dataset.label || btn.textContent
        btn.dataset.label = original
        btn.textContent = 'Copied'
        if (status) status.textContent = `${original} copied to clipboard.`
        setTimeout(() => {
          btn.textContent = original
        }, 1800)
      } catch {
        if (status) status.textContent = 'Copy unavailable in this browser context.'
      }
    })
  }
}

initTheme()
initCopyButtons()
