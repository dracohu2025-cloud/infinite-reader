// Verify repository layout, static font license page integrity, and shared i18n catalog format.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dirname, '../..')

// 1. Check web/fonts/licenses.html keeps inline styles, mount script, and valid relative OFL links.
const licensesPath = path.join(repoRoot, 'web/fonts/licenses.html')
const licensesHtml = fs.readFileSync(licensesPath, 'utf8')
assert.ok(licensesHtml.includes('<style>') && licensesHtml.includes('background:#f1eee5'),
  'web/fonts/licenses.html must preserve its inline stylesheet and paper background (#f1eee5)')
assert.ok(licensesHtml.includes('<script type="module" src="/src/fontLicenses.ts"></script>'),
  'web/fonts/licenses.html must preserve the /src/fontLicenses.ts module script')
assert.ok(!licensesHtml.includes('../public/'),
  'web/fonts/licenses.html must not contain broken ../public/ links')

const licenseLinks = [...licensesHtml.matchAll(/href="([^"]+-OFL\.txt)"/g)].map(m => m[1])
assert.ok(licenseLinks.length >= 8, `expected font OFL license links in web/fonts/licenses.html, found ${licenseLinks.length}`)
for (const href of licenseLinks) {
  assert.ok(!href.includes('/') && !href.includes('..'), `font license link must be a relative filename: ${href}`)
  const target = path.join(repoRoot, 'web/public/fonts', href)
  assert.ok(fs.existsSync(target), `missing font license asset for ${href}: web/public/fonts/${href}`)
}

// 2. Check shared/messages.json is valid JSON with [zh, en] string tuples.
const messagesPath = path.join(repoRoot, 'shared/messages.json')
const messages = JSON.parse(fs.readFileSync(messagesPath, 'utf8'))
assert.ok(messages && typeof messages === 'object' && !Array.isArray(messages),
  'shared/messages.json must be a JSON object')
const messageEntries = Object.entries(messages)
assert.ok(messageEntries.length > 0, 'shared/messages.json must not be empty')
for (const [key, value] of messageEntries) {
  assert.ok(Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string',
    `shared/messages.json entry must be a [zh, en] string tuple: ${key}`)
}

// 3. Check tracked files adhere to the public export path contract and contain no forbidden artifacts.
const ALLOWED_TOP_LEVEL = new Set([
  '.gitignore',
  '.github',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'README.md',
  'docs',
  'shared',
  'web',
  'worker',
])
const ALLOWED_WORKFLOWS = new Set(['ci.yml', 'release.yml', 'publish-open-source.yml'])
const APPROVED_SAMPLES = new Set(['web/public/samples/alice.epub', 'web/public/samples/zh-sample.epub'])
const BLOCKED_DIRS = new Set(['.git', '.idea', '.wrangler', 'dist', 'node_modules', '__pycache__'])
const BLOCKED_SUFFIXES = new Set(['.db', '.dump', '.log', '.pem', '.p12', '.sqlite', '.sqlite3', '.zip'])

let trackedFiles = []
try {
  trackedFiles = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
} catch {
  // Fallback if git metadata is unavailable.
  trackedFiles = fs.readdirSync(repoRoot)
}

const problems = []
for (const rel of trackedFiles) {
  const parts = rel.split('/')
  const top = parts[0]
  const base = parts[parts.length - 1].toLowerCase()
  const ext = path.extname(base)
  if (!ALLOWED_TOP_LEVEL.has(top)) {
    problems.push(`disallowed top-level path: ${rel}`)
    continue
  }
  if (parts.some(p => BLOCKED_DIRS.has(p))) {
    problems.push(`blocked directory segment in tracked path: ${rel}`)
  }
  if (base === '.ds_store' || base === '.gitleaksignore') {
    problems.push(`disallowed metadata file: ${rel}`)
  }
  if ((base.startsWith('.env') && base !== '.env.example') || (base.startsWith('.dev.vars') && rel !== 'worker/.dev.vars.example')) {
    problems.push(`disallowed environment/secret file: ${rel}`)
  }
  if (BLOCKED_SUFFIXES.has(ext)) {
    problems.push(`blocked binary/artifact suffix: ${rel}`)
  }
  if (ext === '.epub' && !APPROVED_SAMPLES.has(rel)) {
    problems.push(`unapproved EPUB file: ${rel}`)
  }
  if (top === '.github') {
    const sub = parts[1]
    if (sub === 'workflows' && parts.length === 3 && ALLOWED_WORKFLOWS.has(parts[2])) continue
    if (sub === 'open-source') continue
    if (rel === '.github/PULL_REQUEST_TEMPLATE.md') continue
    problems.push(`disallowed .github path: ${rel}`)
  }
}

assert.deepEqual(problems, [], `repository contract violations:\n${problems.join('\n')}`)
console.log(`PASS PR contract: ${licenseLinks.length} font license links, ${messageEntries.length} i18n entries, ${trackedFiles.length} tracked files verified.`)
