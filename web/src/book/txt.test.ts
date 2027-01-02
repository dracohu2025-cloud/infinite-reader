import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeTxt, splitTxt, txtName } from './txt.ts'

test('UTF-8, GBK, UTF-16 BOM, newline normalization and manual encoding', () => {
  assert.deepEqual(decodeTxt(new TextEncoder().encode('\uFEFF甲\r\n乙\r丙')), { text: '甲\n乙\n丙', encoding: 'utf-8' })
  assert.deepEqual(decodeTxt(Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4)), { text: '中文', encoding: 'gb18030' })
  assert.deepEqual(decodeTxt(Uint8Array.of(0xff, 0xfe, 0x2d, 0x4e)), { text: '中', encoding: 'utf-16le' })
  assert.deepEqual(decodeTxt(Uint8Array.of(0xfe, 0xff, 0x4e, 0x2d)), { text: '中', encoding: 'utf-16be' })
  assert.equal(decodeTxt(Uint8Array.of(0x2d, 0x4e), 'utf-16le').text, '中')
  for (const bytes of [[], [0, 0, 1], [32, 10], [255]]) assert.throws(() => decodeTxt(Uint8Array.from(bytes)))
})

test('TXT filenames prefer the quoted title and ignore edition labels outside it', () => {
  assert.deepEqual(txtName('《XXXXX》（校对版全本）作者：XXX.txt'), { title: 'XXXXX', author: 'XXX' })
  assert.deepEqual(txtName('《远山》 作者：青山.TXT'), { title: '远山', author: '青山' })
  assert.deepEqual(txtName('【精校版】《 远山 》(全本) 作 者: 青山.txt'), { title: '远山', author: '青山' })
  assert.deepEqual(txtName('《远山（上）》[全本].txt'), { title: '远山（上）', author: '' })
  assert.deepEqual(txtName('《远山》（精校版）by：青山.txt'), { title: '远山', author: '青山' })
  assert.deepEqual(txtName('《Day by Day》 (2nd ed.) BY A. Writer.txt'), { title: 'Day by Day', author: 'A. Writer' })
  assert.deepEqual(txtName('《作者：佚名》（校对版）.txt'), { title: '作者：佚名', author: '' })
})

test('unquoted TXT filenames keep their title unless there is an author credit', () => {
  assert.deepEqual(txtName('普通小说.txt'), { title: '普通小说', author: '' })
  assert.deepEqual(txtName('远山（全本）_作者：青山.txt'), { title: '远山（全本）', author: '青山' })
  assert.deepEqual(txtName('Distant Hills by A. Writer.txt'), { title: 'Distant Hills', author: 'A. Writer' })
  assert.deepEqual(txtName('By the Lake.txt'), { title: 'By the Lake', author: '' })
  assert.deepEqual(txtName('By the Lake by A. Writer.txt'), { title: 'By the Lake', author: 'A. Writer' })
  assert.deepEqual(txtName('《远山.txt'), { title: '《远山', author: '' })
})

test('TXT chapters retain prefaces, body indentation and end matter', () => {
  const text = '扉页\n\n  第一章 出发\n　　甲乙。\n第二天到了。\n第２章\n内文\nChapter III: Return\nEnd\n后记\n写完了。'
  const { parts, headings } = splitTxt(text)
  assert.equal(headings, 4)
  assert.deepEqual(parts.map(c => c.title), ['开篇', '第一章 出发', '第２章', 'Chapter III: Return', '后记'])
  assert.equal(parts[1].body, '　　甲乙。\n第二天到了。')
  assert.equal(parts.at(-1)?.body, '写完了。')
  assert.equal(splitTxt(text, 'sections').parts[0].body, text)
  assert.equal(splitTxt('第一章\n第二章\n第三章\n').parts.length, 3)
})

test('localized TXT defaults leave real titles, headings and body text untouched', () => {
  const labels = { opening: 'Introduction', body: 'Main text' }
  assert.equal(txtName('未命名.txt', 'Untitled').title, '未命名')
  assert.equal(txtName('.txt', 'Untitled').title, 'Untitled')
  const { parts } = splitTxt('扉页\n正文\n已同步', 'auto', labels)
  assert.deepEqual(parts.map(p => p.title), ['Introduction', '正文'])
  assert.equal(parts[1].body, '已同步')
  assert.equal(splitTxt('已同步', 'sections', labels).parts[0].title, 'Main text')
})

test('bulk TXT scan preserves heading boundaries, interior whitespace and the last unterminated line', () => {
  const blank = '\n'.repeat(30000)
  const long = '第一章' + '文'.repeat(98)
  const { parts, headings } = splitTxt(blank + '第一章\n' + long + blank + '　尾段 ' + blank + '第二章')
  assert.equal(headings, 2)
  assert.equal(parts.at(-1)?.title, '第二章')
  assert.equal(parts.at(-1)?.body, '')
  assert.equal(parts.slice(0, -1).map(p => p.body).join(''), long + blank + '　尾段 ')
})

test('large unstructured TXT stays bounded, preserving all characters including emoji', () => {
  const text = '甲'.repeat(23999) + '🌙' + '乙'.repeat(100000) + '\n　　最后一段。'
  const { parts } = splitTxt(text)
  assert.ok(parts.length > 4)
  assert.ok(parts.every(p => p.body.length <= 24000 && !/[\uD800-\uDBFF]$/.test(p.body)))
  assert.equal(parts.map(p => p.body).join(''), text)
})
