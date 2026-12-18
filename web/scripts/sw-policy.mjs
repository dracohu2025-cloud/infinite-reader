const EXCLUDED_PRECACHE = /(?:AtlasMap|AnswerText|Landing|mermaid|cytoscape|katex|KaTeX|pdfjs|pdf\.worker)/i
const FONT_EXT = /\.(?:woff2?|ttf|otf)$/i
const CORE_LATIN_FONT = /(?:eb-garamond|inter|caveat)-latin(?:-ext)?-wght-(?:normal|italic)/i

/**
 * Select the minimal, high-value shell and reader chunks to precache on Service Worker install.
 * Heavy online-only modules (3D globe, Mermaid, KaTeX) and CJK font subsets stay runtime-cached.
 *
 * @param {Record<string, { file: string; imports?: string[]; dynamicImports?: string[]; css?: string[]; assets?: string[] }>} manifest
 * @returns {string[]}
 */
export function selectPrecacheUrls(manifest) {
  const urls = new Set([
    '/index.html',
    '/manifest.webmanifest',
    '/favicon.svg',
    '/icons.svg',
    '/pwa/icon-192.png',
    '/pwa/icon-512.png',
    '/pwa/apple-touch-icon.png',
    '/pwa/favicon-64.png',
    '/pwa/favicon-32.png',
  ])

  const visited = new Set()
  const visit = (key, followDynamic) => {
    if (visited.has(key)) return
    visited.add(key)
    const entry = manifest[key]
    if (!entry) return
    if (EXCLUDED_PRECACHE.test(key) || EXCLUDED_PRECACHE.test(entry.file)) return

    urls.add('/' + entry.file.replace(/^\/+/, ''))
    for (const css of entry.css ?? []) urls.add('/' + css.replace(/^\/+/, ''))
    for (const asset of entry.assets ?? []) {
      if (EXCLUDED_PRECACHE.test(asset)) continue
      if (FONT_EXT.test(asset) && !CORE_LATIN_FONT.test(asset)) continue
      urls.add('/' + asset.replace(/^\/+/, ''))
    }
    for (const imp of entry.imports ?? []) visit(imp, false)
    if (followDynamic) {
      for (const dyn of entry.dynamicImports ?? []) {
        if (EXCLUDED_PRECACHE.test(dyn)) continue
        visit(dyn, false)
      }
    }
  }

  visit('index.html', false)
  visit('src/App.tsx', true)
  visit('src/ui/ReaderWorkspace.tsx', false)
  visit('src/book/loader.ts', false)
  // Default reading font CSS map (tiny metadata list; .woff2 subsets are cached on demand / pre-warm).
  visit('src/assets/wenkai/500.css?inline', false)
  visit('node_modules/@fontsource-variable/caveat/index.css?inline', false)

  return [...urls].sort()
}

/**
 * Classify a same-origin GET request for Service Worker caching.
 * Private /api/* traffic is never cached in Service Worker Cache Storage.
 *
 * @param {URL} url
 * @param {boolean} isNavigate
 * @returns {'ignore' | 'reader-nav' | 'landing-nav' | 'immutable-asset' | 'manifest' | 'static-asset'}
 */
export function classifySwRequest(url, isNavigate) {
  const { pathname, searchParams } = url
  if (pathname.startsWith('/api/') || pathname.startsWith('/_landing/') || pathname === '/sw.js') return 'ignore'
  if (pathname.startsWith('/atlas/')) return 'ignore'

  if (isNavigate) {
    if (
      pathname === '/index.html' ||
      pathname === '/shelf' ||
      pathname === '/shelf/' ||
      pathname.startsWith('/book/') ||
      (pathname === '/' && (searchParams.has('sample') || searchParams.has('auth_error')))
    ) {
      return 'reader-nav'
    }
    if (pathname === '/') return 'landing-nav'
    return 'ignore'
  }

  if (pathname.startsWith('/assets/')) return 'immutable-asset'
  if (pathname === '/manifest.webmanifest') return 'manifest'
  if (
    pathname === '/favicon.svg' ||
    pathname === '/icons.svg' ||
    pathname.startsWith('/pwa/') ||
    pathname.startsWith('/samples/') ||
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/pdfjs/')
  ) {
    return 'static-asset'
  }
  return 'ignore'
}
