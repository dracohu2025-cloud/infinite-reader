import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { classifySwRequest, selectPrecacheUrls } from '../../scripts/sw-policy.mjs'

const webRoot = path.resolve(import.meta.dirname, '../..')

test('selectPrecacheUrls includes core reader shell and excludes heavy online-only or CJK font blobs', () => {
  const manifest = {
    'index.html': {
      file: 'assets/main-AAA.js',
      css: ['assets/main-AAA.css'],
      imports: ['_rolldown.js'],
      dynamicImports: ['src/ui/Landing.tsx', 'src/App.tsx'],
    },
    '_rolldown.js': { file: 'assets/rolldown-BBB.js' },
    'src/ui/Landing.tsx': { file: 'assets/Landing-CCC.js', css: ['assets/Landing-CCC.css'] },
    'src/App.tsx': {
      file: 'assets/App-DDD.js',
      css: ['assets/App-DDD.css'],
      assets: [
        'assets/walnut-111.webp',
        'assets/eb-garamond-latin-wght-normal-222.woff2',
        'assets/eb-garamond-cyrillic-wght-normal-333.woff2',
      ],
      dynamicImports: ['src/ui/ReaderWorkspace.tsx', 'src/book/loader.ts'],
    },
    'src/ui/ReaderWorkspace.tsx': {
      file: 'assets/ReaderWorkspace-EEE.js',
      css: ['assets/ReaderWorkspace-EEE.css'],
      assets: ['assets/pageWorker-FFF.js'],
      dynamicImports: ['src/ui/AtlasMap.tsx', 'src/ui/AnswerText.tsx'],
    },
    'src/book/loader.ts': {
      file: 'assets/loader-GGG.js',
      assets: ['assets/caveat-latin-wght-normal-444.woff2'],
    },
    'src/ui/AtlasMap.tsx': { file: 'assets/AtlasMap-HHH.js' },
    'src/ui/AnswerText.tsx': { file: 'assets/AnswerText-III.js', assets: ['assets/KaTeX_Main-JJJ.woff2'] },
    'src/assets/wenkai/500.css?inline': {
      file: 'assets/500-KKK.js',
      assets: ['assets/lxgw-wenkai-subset-01-LLL.woff2'],
    },
    'node_modules/@fontsource-variable/caveat/index.css?inline': {
      file: 'assets/caveat-MMM.js',
    },
  }

  const urls = selectPrecacheUrls(manifest)
  assert.ok(urls.includes('/index.html'))
  assert.ok(urls.includes('/manifest.webmanifest'))
  assert.ok(urls.includes('/pwa/icon-192.png'))
  assert.ok(urls.includes('/assets/main-AAA.js'))
  assert.ok(urls.includes('/assets/App-DDD.js'))
  assert.ok(urls.includes('/assets/ReaderWorkspace-EEE.js'))
  assert.ok(urls.includes('/assets/pageWorker-FFF.js'))
  assert.ok(urls.includes('/assets/loader-GGG.js'))
  assert.ok(urls.includes('/assets/walnut-111.webp'))
  assert.ok(urls.includes('/assets/eb-garamond-latin-wght-normal-222.woff2'))
  assert.ok(urls.includes('/assets/caveat-latin-wght-normal-444.woff2'))
  assert.ok(urls.includes('/assets/500-KKK.js'))
  assert.ok(urls.includes('/assets/caveat-MMM.js'))

  // Heavy optional / online-only chunks and CJK/non-core font subsets must NOT be precached at install time.
  assert.ok(!urls.some((u) => u.includes('Landing')))
  assert.ok(!urls.some((u) => u.includes('AtlasMap')))
  assert.ok(!urls.some((u) => u.includes('AnswerText')))
  assert.ok(!urls.some((u) => u.includes('KaTeX')))
  assert.ok(!urls.some((u) => u.includes('lxgw-wenkai-subset')))
  assert.ok(!urls.some((u) => u.includes('cyrillic')))
})

test('classifySwRequest never caches private /api/* routes and handles reader navigations cleanly', () => {
  const u = (p: string) => new URL(p, 'https://ereader.space')
  assert.equal(classifySwRequest(u('/api/books'), false), 'ignore')
  assert.equal(classifySwRequest(u('/api/books/123/file'), false), 'ignore')
  assert.equal(classifySwRequest(u('/api/auth/me'), false), 'ignore')
  assert.equal(classifySwRequest(u('/_landing/zh-CN.html'), true), 'ignore')
  assert.equal(classifySwRequest(u('/sw.js'), false), 'ignore')
  assert.equal(classifySwRequest(u('/atlas/rivers.json'), false), 'ignore')

  assert.equal(classifySwRequest(u('/shelf'), true), 'reader-nav')
  assert.equal(classifySwRequest(u('/shelf/'), true), 'reader-nav')
  assert.equal(classifySwRequest(u('/book/abc-123#passage=1:0:10'), true), 'reader-nav')
  assert.equal(classifySwRequest(u('/?sample=zh'), true), 'reader-nav')
  assert.equal(classifySwRequest(u('/'), true), 'landing-nav')
  assert.equal(classifySwRequest(u('/privacy'), true), 'ignore')
  assert.equal(classifySwRequest(u('/s/' + 'a'.repeat(43)), true), 'ignore')
  assert.equal(classifySwRequest(u('/not-found-page'), true), 'ignore')

  assert.equal(classifySwRequest(u('/assets/lxgw-wenkai-01.woff2'), false), 'immutable-asset')
  assert.equal(classifySwRequest(u('/manifest.webmanifest'), false), 'manifest')
  assert.equal(classifySwRequest(u('/samples/zh-sample.epub'), false), 'static-asset')
  assert.equal(classifySwRequest(u('/pwa/icon-512.png'), false), 'static-asset')
  assert.equal(classifySwRequest(u('/pdfjs/pdf.worker.min.mjs'), false), 'static-asset')
  assert.equal(classifySwRequest(u('/pdfjs/cmaps/UniGB-UTF16-H.bcmap'), false), 'static-asset')
})

test('web app manifest is valid and all declared icons exist in web/public', () => {
  const manifestPath = path.join(webRoot, 'public/manifest.webmanifest')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    name: string
    start_url: string
    display: string
    icons: { src: string; sizes: string; type: string }[]
  }
  assert.equal(manifest.name, 'Infinite Reader')
  assert.equal(manifest.start_url, '/shelf')
  assert.equal(manifest.display, 'standalone')
  assert.ok(manifest.icons.length >= 3)
  assert.ok(manifest.icons.every((icon) => icon.type === 'image/png'), 'manifest icons should be crisp PNGs so OS launchers do not pick a tiny SVG fallback')
  for (const icon of manifest.icons) {
    const file = path.join(webRoot, 'public', icon.src.replace(/^\/+/, ''))
    assert.ok(fs.existsSync(file), `missing manifest icon: ${icon.src}`)
    assert.ok(fs.statSync(file).size > 100, `icon file should not be empty: ${icon.src}`)
  }
})
