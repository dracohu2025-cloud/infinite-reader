import type { Part } from './novel.ts'

export const encodings = {
  'utf-8': 'UTF-8',
  gb18030: 'GBK / GB18030',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  big5: 'Big5',
}
export type Encoding = keyof typeof encodings
export type SplitMode = 'auto' | 'sections'

export function decodeTxt(bytes: Uint8Array, choice: Encoding | 'auto' = 'auto') {
  if (!bytes.length) throw Error('文件为空，请选择有正文的 TXT')
  let encoding: Encoding
  if (choice !== 'auto') encoding = choice
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
  else encoding = 'utf-8'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    if (choice !== 'auto' || encoding !== 'utf-8') throw Error('无法按此编码解读，请选择其他编码')
    return decodeTxt(bytes, 'gb18030')
  }
  // eslint-disable-next-line no-control-regex -- reject binary files masquerading as TXT
  if (/[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text))
    throw Error('检测到二进制内容或编码不匹配，请检查文件和编码')
  text = text.replace(/\r\n?|\u2028|\u2029/g, '\n')
  if (!text.trim()) throw Error('文件没有可阅读的文字')
  return { text, encoding }
}

export function txtName(filename: string, untitled = '未命名') {
  const stem = filename.replace(/\.txt$/i, '').trim()
  // Keep edition labels outside 《…》 out of the title. Only look for author
  // markers after the closing bracket so words inside the title stay intact.
  const quoted = /《([^《》]+)》/.exec(stem)
  const rest = quoted ? stem.slice(quoted.index + quoted[0].length) : stem
  const by = quoted ? /\bby(?:\s*[：:]|\s)\s*(.+)$/i : /\sby(?:\s*[：:]|\s)\s*(.+)$/i
  const credit = /作\s*者\s*[：:]\s*(.+)$/.exec(rest) ?? by.exec(rest)
  const title = quoted ? quoted[1].trim() : credit ? stem.slice(0, credit.index).replace(/[\s_—-]+$/, '') : stem
  return { title: title || stem || untitled, author: title && credit ? credit[1].trim() : '' }
}

const heading = /^(?:第\s*[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟\d０-９]+\s*[章节回卷部篇集幕话]|卷[一二三四五六七八九十\d]+|(?:正文|序章|序言|前言|楔子|引子|尾声|终章|后记|完结感言|番外[一二三四五六七八九十\d]*)(?=$|[\s:：·（(【\-—])|(?:chapter|part|book)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b|(?:prologue|epilogue)\b|\d{1,5}[.、．]\s*\S)/i
const PART_LIMIT = 24_000

// Bound individual chapters as well as the reader's existing pagination batches.
// Prefer an actual paragraph or sentence boundary, including in single-line files.
function boundary(text: string, start: number) {
  const limit = start + PART_LIMIT
  if (text.length <= limit) return text.length
  for (let i = limit - 1; i >= limit - 4000; i--) if (text[i] === '\n') return i + 1
  for (let i = limit - 1; i >= limit - 2000; i--) if (/[。！？.!?；]/.test(text[i])) return i + 1
  return /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit
}

export function splitTxt(text: string, mode: SplitMode = 'auto', labels = { opening: '开篇', body: '正文' }) {
  const parts: Part[] = []
  let title = '', start = 0, headings = 0
  function section(end: number) {
    let from = start, to = end
    while (from < to && text[from] === '\n') from++
    while (to > from && text[to - 1] === '\n') to--
    const body = text.slice(from, to)
    if (!title && !body.trim()) return
    const base = title || (end < text.length ? labels.opening : labels.body)
    let cursor = 0, number = 1
    do {
      const stop = boundary(body, cursor)
      const label = body.length <= PART_LIMIT ? base : base + ' · ' + number++
      parts.push({ index: parts.length, title: label, body: body.slice(cursor, stop) })
      cursor = stop
    } while (cursor < body.length)
  }
  if (mode === 'auto') {
    // Newlines are normalized during decoding. Skip long paragraphs without
    // allocating a regexp match and a full paragraph string for each one.
    for (let at = 0, end; at < text.length; at = end + 1) {
      end = text.indexOf('\n', at)
      if (end === -1) end = text.length
      if (end === at || end - at > 100) continue
      const line = text.slice(at, end).trim()
      if (!heading.test(line) || /[。！？!?；;]$/.test(line)) continue
      section(at)
      title = line
      headings++
      start = end
    }
  }
  section(text.length)
  return { parts, headings }
}
