import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BookMeta } from '../book/types.ts'
import { isVirtualSampleId, mergeGuestShelfSamples, sampleKeyFromBookId } from './samples.ts'

const savedZh: BookMeta = {
  id: 'bk_saved_zh',
  title: '智人之后（排版样书）',
  author: 'Infinite Reader',
  language: 'zh-CN',
  format: 'epub',
  addedAt: 100,
  filename: 'zh-sample.epub',
}

test('mergeGuestShelfSamples puts unopened samples on guest shelves without duplicating saved ones', () => {
  const fresh = mergeGuestShelfSamples([], 'local')
  assert.deepEqual(fresh.map((b) => b.id), ['sample_zh', 'sample_alice'])
  assert.equal(sampleKeyFromBookId('sample_zh'), 'zh')
  assert.equal(sampleKeyFromBookId('sample_alice'), 'alice')
  assert.equal(sampleKeyFromBookId('bk_saved_zh'), null)
  assert.equal(isVirtualSampleId('sample_zh'), true)
  assert.equal(isVirtualSampleId('bk_saved_zh'), false)

  const partial = mergeGuestShelfSamples([savedZh], 'local')
  assert.deepEqual(partial.map((b) => b.id), ['bk_saved_zh', 'sample_alice'])

  const pending = mergeGuestShelfSamples([], 'checking')
  assert.deepEqual(pending.map((b) => b.id), ['sample_zh', 'sample_alice'])

  const signedIn = mergeGuestShelfSamples([], 'user')
  assert.deepEqual(signedIn, [])

  const ownBook: BookMeta = { ...savedZh, id: 'bk_user_1', title: 'My Book', filename: 'my-book.epub' }
  const localWithOwn = mergeGuestShelfSamples([ownBook], 'local')
  assert.deepEqual(localWithOwn.map((b) => b.id), ['bk_user_1'])
})
