// Build the trailer-style landing page and prerender both locales into static HTML.
//   node build.mjs            build only (dist/en.html, dist/zh-CN.html)
//   node build.mjs --install  also copy into ../dist so `wrangler deploy` ships it
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, createServer } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = path.join(root, 'dist')
const install = process.argv.includes('--install')
const SITE = 'https://ereader.space'
const LOCALES = ['zh-CN', 'en']

await build({ root, configFile: path.join(root, 'vite.config.ts'), logLevel: 'warn' })
const manifest = JSON.parse(await fs.readFile(path.join(dist, '.vite/manifest.json'), 'utf8'))
const entry = manifest['src/main.ts']
if (!entry) throw new Error('Missing manifest entry for src/main.ts')
const css = entry.css ?? []

const server = await createServer({ root, server: { middlewareMode: true }, appType: 'custom', logLevel: 'warn' })
try {
  const { render, meta } = await server.ssrLoadModule('/src/copy.ts')
  for (const locale of LOCALES) {
    const m = meta(locale)
    const image = `${SITE}/landing/${locale === 'zh-CN' ? 'reader-zh-CN' : 'reader-en'}.webp`
    const html = `<!doctype html>
<html lang="${m.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${m.title}</title>
<meta name="description" content="${m.description}">
<meta name="theme-color" content="#000000">
<link rel="canonical" href="${SITE}/">
<link rel="alternate" hreflang="zh-CN" href="${SITE}/?lang=zh-CN">
<link rel="alternate" hreflang="en" href="${SITE}/?lang=en">
<link rel="alternate" hreflang="x-default" href="${SITE}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Infinite Reader">
<meta property="og:locale" content="${locale === 'zh-CN' ? 'zh_CN' : 'en_US'}">
<meta property="og:title" content="${m.title}">
<meta property="og:description" content="${m.description}">
<meta property="og:url" content="${SITE}/">
<meta property="og:image" content="${image}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${m.title}">
<meta name="twitter:description" content="${m.description}">
<meta name="twitter:image" content="${image}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
${css.map(file => `<link rel="stylesheet" href="/landing-trailer/${file}">`).join('\n')}
</head>
<body>
${render(locale)}
<script type="module" src="/landing-trailer/${entry.file}"></script>
</body>
</html>
`
    await fs.writeFile(path.join(dist, `${locale}.html`), html)
    console.log(`prerendered ${locale} (${(html.length / 1024).toFixed(1)} kB)`)
  }
} finally {
  await server.close()
}

if (install) {
  const appDist = path.join(root, '../dist')
  const target = path.join(appDist, 'landing-trailer')
  await fs.rm(target, { recursive: true, force: true })
  await fs.cp(dist, target, { recursive: true })
  await fs.mkdir(path.join(appDist, '_landing'), { recursive: true })
  for (const locale of LOCALES) {
    await fs.copyFile(path.join(dist, `${locale}.html`), path.join(appDist, '_landing', `${locale}.html`))
  }
  console.log(`installed into ${appDist}: _landing/{${LOCALES.join(',')}}.html and landing-trailer/`)
}
