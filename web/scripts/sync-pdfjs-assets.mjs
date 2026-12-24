// Copy pdfjs-dist legacy runtime worker, CMaps, standard fonts, and WASM decoders into web/public/pdfjs/.
// Using legacy/build ensures browsers without ES2025/2026 APIs (e.g. Uint8Array.prototype.toHex,
// Map.prototype.getOrInsertComputed) can import and render PDFs reliably, and self-hosting supports offline PWA reading.
import fs from 'node:fs'
import path from 'node:path'

const webRoot = path.resolve(import.meta.dirname, '..')
const pkgRoot = path.join(webRoot, 'node_modules/pdfjs-dist')
const outRoot = path.join(webRoot, 'public/pdfjs')
const WORKER_BUILD_TAG = 'legacy-r1'
const WORKER_POLYFILL_PREAMBLE =
  'typeof Promise.withResolvers!=="function"&&(Promise.withResolvers=function(){let r,j;const p=new Promise((a,b)=>{r=a;j=b});return{promise:p,resolve:r,reject:j}});\n'

if (!fs.existsSync(pkgRoot)) {
  console.warn('[sync-pdfjs-assets] pdfjs-dist not installed yet; skipping.')
  process.exit(0)
}

const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))
const versionMarker = `${pkg.version}-${WORKER_BUILD_TAG}`
const versionFile = path.join(outRoot, '.version')
if (fs.existsSync(versionFile) && fs.readFileSync(versionFile, 'utf8').trim() === versionMarker) {
  process.exit(0)
}

fs.rmSync(outRoot, { recursive: true, force: true })
fs.mkdirSync(outRoot, { recursive: true })

const workerSrc = fs.readFileSync(path.join(pkgRoot, 'legacy/build/pdf.worker.min.mjs'), 'utf8')
fs.writeFileSync(
  path.join(outRoot, 'pdf.worker.min.mjs'),
  WORKER_POLYFILL_PREAMBLE + workerSrc,
  'utf8',
)

for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  const src = path.join(pkgRoot, dir)
  if (fs.existsSync(src)) {
    fs.cpSync(src, path.join(outRoot, dir), { recursive: true })
  }
}

fs.writeFileSync(versionFile, `${versionMarker}\n`)
console.log(`[sync-pdfjs-assets] synced pdfjs-dist@${versionMarker} legacy assets into web/public/pdfjs/`)
