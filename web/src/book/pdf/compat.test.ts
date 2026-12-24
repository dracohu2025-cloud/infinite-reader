import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const webRoot = path.resolve(import.meta.dirname, '../../..')

test('PDF client, asset sync, and Service Worker all use the polyfilled pdfjs-dist legacy build', () => {
  const clientSrc = fs.readFileSync(path.join(webRoot, 'src/book/pdf/client.ts'), 'utf8')
  assert.match(clientSrc, /import\('pdfjs-dist\/legacy\/build\/pdf\.mjs'\)/)
  assert.ok(!/(?:=\s*|await\s+|return\s+)import\('pdfjs-dist'\)/.test(clientSrc), 'must not import unpolyfilled modern pdfjs-dist entry at runtime')
  assert.match(clientSrc, /\/pdfjs\/pdf\.worker\.min\.mjs\?v=\$\{encodeURIComponent\(version\)\}-legacy/)

  const syncSrc = fs.readFileSync(path.join(webRoot, 'scripts/sync-pdfjs-assets.mjs'), 'utf8')
  assert.match(syncSrc, /legacy\/build\/pdf\.worker\.min\.mjs/)
  assert.match(syncSrc, /Promise\.withResolvers/)

  const swGenSrc = fs.readFileSync(path.join(webRoot, 'scripts/generate-sw.mjs'), 'utf8')
  assert.match(swGenSrc, /pathname\.startsWith\('\/pdfjs\/'\)/)
  assert.match(swGenSrc, /name\.startsWith\('ir-assets-'\) && name !== ASSET_CACHE/)
})

test('pdfjs legacy main & worker builds restore Uint8Array.prototype.toHex and parse PDFs on older engines', () => {
  const script = `
    // Simulate older Chrome (<140) / Safari (<18.2) / Android WebView lacking ES2025/2026 APIs.
    delete Uint8Array.prototype.toHex;
    delete Map.prototype.getOrInsertComputed;
    delete Promise.withResolvers;

    // Mirror client.ts + sync-pdfjs-assets.mjs Promise.withResolvers guard.
    if (typeof Promise.withResolvers !== 'function') {
      Promise.withResolvers = function () {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
      };
    }

    const workerMod = await import('./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs');
    if (typeof Uint8Array.prototype.toHex !== 'function') {
      throw new Error('legacy worker failed to polyfill Uint8Array.prototype.toHex');
    }
    const hex = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).toHex();
    if (hex !== 'deadbeef') throw new Error('unexpected toHex result: ' + hex);

    // Delete again to verify legacy main bundle independently restores the polyfills too.
    delete Uint8Array.prototype.toHex;
    delete Map.prototype.getOrInsertComputed;
    const pdfjs = await import('./node_modules/pdfjs-dist/legacy/build/pdf.mjs');
    if (new Uint8Array([0xca, 0xfe]).toHex() !== 'cafe') {
      throw new Error('legacy pdf.mjs failed to polyfill Uint8Array.prototype.toHex');
    }
    if (new Map().getOrInsertComputed('k', () => 42) !== 42) {
      throw new Error('legacy pdf.mjs failed to polyfill Map.prototype.getOrInsertComputed');
    }

    // Parse a minimal 1-page PDF through the legacy runtime + worker (fingerprints call .toHex()).
    const minimalPdf = new TextEncoder().encode(
      '%PDF-1.4\\n' +
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\\n' +
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\\n' +
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\\n' +
      'xref\\n0 4\\n0000000000 65535 f \\n0000000009 00000 n \\n0000000058 00000 n \\n0000000115 00000 n \\n' +
      'trailer << /Size 4 /Root 1 0 R >>\\nstartxref\\n186\\n%%EOF\\n'
    );
    const loadingTask = pdfjs.getDocument({ data: minimalPdf, verbosity: 0 });
    const doc = await loadingTask.promise;
    if (doc.numPages !== 1) throw new Error('expected 1 page, got ' + doc.numPages);
    if (!Array.isArray(doc.fingerprints) || typeof doc.fingerprints[0] !== 'string' || doc.fingerprints[0].length < 8) {
      throw new Error('missing PDF fingerprint: ' + JSON.stringify(doc.fingerprints));
    }
    await loadingTask.destroy();
    console.log('OK:' + doc.fingerprints[0] + ':' + Boolean(workerMod.WorkerMessageHandler));
  `
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: webRoot,
    encoding: 'utf8',
    timeout: 30_000,
  }).trim()
  assert.match(out, /^OK:[0-9a-f]{8,}:true$/)
})
