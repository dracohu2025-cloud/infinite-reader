// Copy pdfjs-dist runtime worker, CMaps, standard fonts, and WASM decoders into web/public/pdfjs/.
// Keeping these assets self-hosted prevents CJK/font rendering from hitting external CDNs and supports offline PWA reading.
import fs from 'node:fs'
import path from 'node:path'

const webRoot = path.resolve(import.meta.dirname, '..')
const pkgRoot = path.join(webRoot, 'node_modules/pdfjs-dist')
const outRoot = path.join(webRoot, 'public/pdfjs')

if (!fs.existsSync(pkgRoot)) {
  console.warn('[sync-pdfjs-assets] pdfjs-dist not installed yet; skipping.')
  process.exit(0)
}

const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
const versionFile = path.join(outRoot, '.version')
if (fs.existsSync(versionFile) && fs.readFileSync(versionFile, 'utf8').trim() === pkg.version) {
  process.exit(0)
}

fs.rmSync(outRoot, { recursive: true, force: true })
fs.mkdirSync(outRoot, { recursive: true })

fs.copyFileSync(
  path.join(pkgRoot, 'build/pdf.worker.min.mjs'),
  path.join(outRoot, 'pdf.worker.min.mjs'),
)

for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  const src = path.join(pkgRoot, dir)
  if (fs.existsSync(src)) {
    fs.cpSync(src, path.join(outRoot, dir), { recursive: true })
  }
}

fs.writeFileSync(versionFile, `${pkg.version}\n`)
console.log(`[sync-pdfjs-assets] synced pdfjs-dist@${pkg.version} assets into web/public/pdfjs/`)
