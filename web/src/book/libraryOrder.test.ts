import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeReadTimes, orderLibrary, touchLibrary } from './libraryOrder.ts'
import type { BookMeta } from './types.ts'

const book = (id: string, addedAt: number, lastReadAt?: number): BookMeta => ({
  id,
  title: id,
  author: '',
  language: 'en',
  addedAt,
  lastReadAt,
})

test('orders recently read books first and never-opened books by newest addition without mutating input', () => {
  const input = [
    book('unread-old', 100),
    book('read-older', 50, 1000),
    book('unread-new', 300),
    book('read-newest', 10, 2000),
  ]
  const ordered = orderLibrary(input)
  assert.deepEqual(ordered.map((b) => b.id), ['read-newest', 'read-older', 'unread-new', 'unread-old'])
  assert.deepEqual(input.map((b) => b.id), ['unread-old', 'read-older', 'unread-new', 'read-newest'])
})

test('touchLibrary moves a book forward without moving lastReadAt backward', () => {
  const initial = [book('a', 100, 2000), book('b', 200, 1000), book('c', 300)]
  assert.deepEqual(touchLibrary(initial, 'c', 3000).map((b) => b.id), ['c', 'a', 'b'])
  const untouched = touchLibrary(initial, 'a', 500)
  assert.equal(untouched.find((b) => b.id === 'a')?.lastReadAt, 2000)
  assert.deepEqual(untouched.map((b) => b.id), ['a', 'b', 'c'])
})

test('mergeReadTimes keeps newer session reads and respects newer server timestamps', () => {
  const server = [book('a', 100, 1000), book('b', 200, 5000), book('c', 300)]
  const session = new Map([['a', 2500], ['b', 2000], ['c', 1500]])
  const merged = orderLibrary(mergeReadTimes(server, session))
  assert.deepEqual(merged.map((b) => [b.id, b.lastReadAt]), [
    ['b', 5000],
    ['a', 2500],
    ['c', 1500],
  ])
})
