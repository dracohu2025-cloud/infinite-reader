// Convert PNG captures into WebP with Chrome (this machine has no WebP encoder).
//   PUPPETEER_CORE=<module> CHROME_BIN=<chrome> node scripts/to-webp.mjs jobs.json
// jobs.json: [{ "src": "in.png", "dst": "out.webp", "width": 2400, "quality": 0.82, "crop": [x, y, w, h] }]
// crop is in source pixels and is applied before the downscale.
import fs from 'node:fs/promises'
const { default: puppeteer } = await import(process.env.PUPPETEER_CORE || 'puppeteer-core')
const jobs = JSON.parse(await fs.readFile(process.argv[2], 'utf8'))
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage()
for (const job of jobs) {
  const bytes = await fs.readFile(job.src)
  const result = await page.evaluate(async ({ b64, width, quality, crop }) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const [sx, sy, sw, sh] = crop ?? [0, 0, img.naturalWidth, img.naturalHeight]
    const scale = width ? width / sw : 1
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(sw * scale)
    canvas.height = Math.round(sh * scale)
    const ctx = canvas.getContext('2d')
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
    return { url: canvas.toDataURL('image/webp', quality ?? 0.82), w: canvas.width, h: canvas.height }
  }, { b64: bytes.toString('base64'), width: job.width, quality: job.quality, crop: job.crop })
  const out = Buffer.from(result.url.split(',')[1], 'base64')
  await fs.writeFile(job.dst, out)
  console.log(`${job.dst} ${result.w}x${result.h} ${(out.length / 1024).toFixed(0)} kB`)
}
await browser.close()
