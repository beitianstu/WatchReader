import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileSystem } from './filesystem.mjs'
import { PartReader, legacyPartOffset } from '../lib/part-reader.js'
import { ChapterIndex, encodeChapterIndex, loadChapterIndex } from '../lib/chapter-index.js'
import { Reader } from '../lib/reader.js'
import { PART_BYTES, hashBytes, openBookPart } from '../lib/imported-books.js'

function fixture(text, { withIndex = true } = {}) {
  const state = fileSystem()
  globalThis.hmFS = state.fs
  const bytes = Buffer.from(text)
  const hash = hashBytes(bytes)
  state.files.set('rn-book-0.txt', bytes)
  if (withIndex) state.files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(bytes, hash)))
  const book = { slot: 0, size: bytes.length, hash }
  let readBytes = 0, txtReadBytes = 0, measures = 0, maxRead = 0
  const read = state.fs.read
  state.fs.read = (fd, array, start, length) => {
    readBytes += length
    if (state.handles.get(fd)?.path === 'rn-book-0.txt') txtReadBytes += length
    maxRead = Math.max(maxRead, length)
    return read(fd, array, start, length)
  }
  return {
    ...state, book, bytes,
    reader: (start = 0) => new PartReader(book, Array(7).fill(14),
      line => { measures++; return Array.from(line).length }, loadChapterIndex(book), start),
    stats: () => ({ readBytes, txtReadBytes, measures, maxRead })
  }
}

test('directory uses precomputed chapter names with zero full-book scan, including a heading straddling a block', () => {
  const intro = 'a'.repeat(PART_BYTES - 6) + '\n'
  const first = '第一章 跨块标题\r\n'
  const second = '第二章 另一个标题\n'
  const watch = fixture(intro + first + '你好 📚。\r\n'.repeat(2300) + second + '结尾\n')
  const reader = watch.reader()
  assert.ok(watch.stats().txtReadBytes < 2048, 'opening must not scan the full TXT')
  assert.deepEqual(reader.chapters.slice(0, 4).map(row => row.title), ['正文开头', first.trim(), second.trim()])
  assert.equal(reader.jump(1), true)
  let collected = '', previousOffset = -1
  do {
    assert.equal(reader.chapterTitle, first.trim())
    assert.ok(reader.offset > previousOffset)
    previousOffset = reader.offset
    collected += reader.visibleLines().join('')
  } while (reader.turn(1) && reader.chapter === 1)
  assert.equal(collected.replace(/\r/g, ''), '你好 📚。'.repeat(2300))
  assert.equal(reader.chapterTitle, second.trim())
  reader.visibleLines()
  assert.equal(reader.turn(-1), true)
  assert.equal(reader.chapter, 1)
  assert.ok(reader.reader.page > 0, 'backward chapter turn must land on its final page')
  assert.equal(reader.offset, previousOffset)
  const snapshot = reader.visibleLines()
  const before = watch.stats()
  reader.turn(1); reader.visibleLines(); reader.turn(-1)
  assert.deepEqual(reader.visibleLines(), snapshot)
  assert.ok(watch.stats().readBytes - before.readBytes <= 2 * 1028, 'reversal reads only the needed windows')
  assert.ok(watch.stats().maxRead <= PART_BYTES + 4)
  assert.equal(watch.handles.size, 0)
})

test('legacy disk indexes are reused and missing, sparse, stale or truncated caches fall back to segments without scanning', () => {
  const watch = fixture(Array.from({ length: 1500 }, (_, i) => `第${i + 1}章 标题\n正文${i}\n`).join(''))
  const openIndex = () => new ChapterIndex(watch.book, loadChapterIndex(watch.book))
  let index = openIndex()
  assert.equal(index.length, 1500)
  assert.equal(index.segments, false)
  const path = 'rn-book-0-chapters.bin'
  const records = []
  for (let i = 0; i < index.length; i++) {
    const { start, body } = index.record(i)
    records.push(start, body)
  }
  watch.files.set(path, Buffer.from(new Uint32Array([...records, 0x524e4302,
    watch.book.hash, watch.book.size, index.length]).buffer))
  const before = watch.stats().readBytes
  index = openIndex()
  assert.equal(index.segments, false)
  assert.equal(watch.stats().readBytes - before, 32, 'legacy footer lookup reads only the two ends of the index')
  assert.equal(index.slice(1496, 1500)[3].title, '第1500章 标题')
  assert.ok(index.recordPages.length <= 2)
  assert.ok(index.titles.length <= 4)

  // Truncated file falls back to zero-scan segment mode.
  const beforeFallback = watch.stats().txtReadBytes
  watch.files.set(path, watch.files.get(path).subarray(0, 32))
  index = openIndex()
  assert.equal(index.segments, true)
  assert.equal(index.length, Math.ceil(watch.book.size / PART_BYTES))
  assert.equal(index.title(0), '第 1 段')
  assert.equal(watch.stats().txtReadBytes, beforeFallback, 'fallback must never scan TXT')

  // Old sparse format (0x524e4303) also falls back to zero-scan segment mode.
  watch.files.set(path, Buffer.from(new Uint32Array([0x524e4303, watch.book.hash, watch.book.size, 1, 0, 0]).buffer))
  assert.equal(openIndex().segments, true)

  // Stale hash falls back to zero-scan segment mode.
  watch.files.set(path, Buffer.from(encodeChapterIndex(watch.bytes, watch.book.hash)))
  watch.book.hash++
  assert.equal(openIndex().segments, true)
  assert.equal(watch.stats().txtReadBytes, beforeFallback)
  assert.equal(watch.handles.size, 0)
})

test('missing index opens immediately in segment mode, splits chapter headings onto new pages, and navigates cleanly', () => {
  const watch = fixture('第一章 起点\n短正文一。\n第二章 换页测试\n短正文二。\n' + '无索引段落内容测试。\n'.repeat(3000), { withIndex: false })
  const reader = watch.reader()
  assert.equal(reader.chapters.segments, true)
  assert.equal(reader.chapters.length, Math.ceil(watch.book.size / PART_BYTES))
  assert.equal(reader.chapterTitle, '第一章 起点')
  assert.deepEqual(reader.visibleLines(), ['短正文一。'])
  assert.ok(watch.stats().txtReadBytes <= PART_BYTES + 4, 'segment open reads only the current 16 KiB segment')
  // Turning page must start 第二章 on its own fresh page with heading stripped from body.
  assert.equal(reader.turn(1), true)
  assert.equal(reader.chapterTitle, '第二章 换页测试')
  assert.equal(reader.visibleLines()[0], '短正文二。')
  assert.equal(reader.visibleLines().join('\n').includes('第二章'), false)
  // Going backwards returns to 第一章 cleanly.
  assert.equal(reader.turn(-1), true)
  assert.equal(reader.chapterTitle, '第一章 起点')
  assert.equal(reader.jump(2), true)
  assert.equal(reader.chapterTitle, '第 3 段')
  const savedOffset = reader.offset
  const reopened = watch.reader(savedOffset)
  assert.equal(reopened.chapter, 2)
  assert.equal(reopened.offset, savedOffset)
  assert.equal(watch.handles.size, 0)
})

test('byte progress restores CJK/emoji chapters and migrates old part character positions', () => {
  const watch = fixture('第一章 很长\n' + '中文📚一行内容\n'.repeat(12000) + '第二章 末尾\n完')
  const reader = watch.reader()
  for (let i = 0; i < 100; i++) { reader.visibleLines(); reader.turn(1) }
  const reopened = watch.reader(reader.offset)
  assert.equal(reopened.offset, reader.offset)
  assert.deepEqual(reopened.visibleLines(), reader.visibleLines())
  const oldPart = 7, oldChar = 172
  const oldText = openBookPart(watch.book, oldPart)
  const migrated = legacyPartOffset(watch.book, oldPart * (PART_BYTES + 4) + oldChar)
  const expected = Buffer.from(oldText.slice(oldChar, oldChar + 14)).toString()
  assert.equal(watch.bytes.subarray(migrated, migrated + Buffer.byteLength(expected)).toString(), expected)
  const restored = watch.reader(migrated)
  assert.equal(restored.chapterTitle, '第一章 很长')
  assert.ok(restored.offset <= migrated && migrated - restored.offset < 450)
  assert.equal(restored.jump(1), true)
  assert.equal(restored.turn(-1), true)
  assert.equal(restored.chapter, 0)
  assert.equal(restored.turn(1), true)
  assert.equal(restored.chapter, 1)
})

test('heading-only final chapters and no-heading files remain navigable', () => {
  const watch = fixture('第一章\n\n第二章')
  const reader = watch.reader()
  assert.equal(reader.chapterTitle, '第一章')
  assert.equal(reader.turn(1), true)
  assert.equal(reader.chapterTitle, '第二章')
  assert.deepEqual(reader.visibleLines(), [])
  assert.equal(reader.turn(1), false)
  assert.equal(reader.turn(-1), true)
  assert.equal(reader.turn(-1), false)
})

test('packed directory keeps every chapter beyond 4096 and handles max-length headings near 4 MiB with O(log N) reads', () => {
  const headings = Array.from({ length: 8190 }, (_, i) => '第' + i + '章\n').join('')
  const final = '第1章' + ' '.repeat(249) + '\n'
  assert.equal(Buffer.byteLength(final), 257)
  const size = 4 * 1024 * 1024
  const prefix = 'a'.repeat(size - Buffer.byteLength(headings + final) - 1) + '\n'
  const watch = fixture(prefix + headings + final)
  const saved = watch.files.get('rn-book-0-chapters.bin')
  assert.equal(saved.length, 20 + 8192 * 4)
  const reader = watch.reader()
  assert.ok(watch.stats().txtReadBytes < 1200, '4 MiB book open must not scan TXT')
  const index = reader.chapters
  assert.equal(index.length, 8192)
  assert.deepEqual(index.record(8191), { start: size - 257, body: size })
  assert.equal(index.locate(size - 1), 8191)
  assert.equal(index.locate(100000), 0)
  for (const i of [7000, 32, 4097, 8190, 31]) {
    assert.equal(index.title(i), '第' + (i - 1) + '章')
    assert.equal(index.locate(index.record(i).body - 1), i)
  }
  assert.ok(index.recordPages.length <= 2)
  assert.ok(index.titles.length <= 4)
  // Corrupt footer magic falls back to segment mode immediately without scanning.
  saved[saved.length - 1] ^= 1
  const fallback = new ChapterIndex(watch.book, loadChapterIndex(watch.book))
  assert.equal(fallback.segments, true)
  assert.equal(fallback.length, 256)
})

test('line fitting measures each glyph once and keeps emoji and punctuation together', () => {
  const reader = new Reader('ab📚，c\n\n（中文）', [3, 3, 3, 3, 3], glyph => {
    assert.equal(Array.from(glyph).length, 1)
    return 1
  })
  assert.deepEqual(reader.visibleLines(), ['ab', '📚，c', '', '（中', '文）'])
})

test('encoder ignores a heading-shaped suffix of a long line', () => {
  const prefix = '第1章\n'.repeat(48)
  const padded = prefix + 'x'.repeat(4096 - Buffer.byteLength(prefix))
  const falseTitle = '第二章 这只是上一行的后半句\n'
  const text = padded + falseTitle + 'x'.repeat(8192 - Buffer.byteLength(padded + falseTitle) - 3) +
    '\n第三章 跨边界📚\n正文\n第四章\n结束'
  const watch = fixture(text)
  const reader = watch.reader()
  assert.equal(reader.chapters.length, 50)
  assert.equal(reader.chapters.locate(4096), 47)
  assert.equal(reader.chapters.locate(8192), 48)
  assert.ok(reader.jump(49))
  assert.equal(reader.chapterTitle, '第四章')
  assert.ok(reader.turn(-1))
  assert.equal(reader.chapterTitle, '第三章 跨边界📚')
  assert.deepEqual(reader.visibleLines(), ['正文'])
  assert.equal(watch.handles.size, 0)
})

test('reader caches only the visible layout and can reconstruct an earlier page', () => {
  let measures = 0
  const reader = new Reader('第一章\n' + '正文阅读性能测试。'.repeat(1000), Array(7).fill(14), line => { measures++; return line.length })
  const first = reader.visibleLines()
  const before = measures
  assert.equal(reader.visibleLines(), first)
  assert.equal(measures, before)
  for (let i = 0; i < 6; i++) { reader.turn(1); reader.visibleLines() }
  for (let i = 0; i < 6; i++) { reader.turn(-1); reader.visibleLines() }
  assert.deepEqual(reader.visibleLines(), first)
  for (let i = 0; i < 30; i++) { reader.turn(1); reader.visibleLines() }
  assert.equal(reader.lineCache.page, reader.page)
})

test('indexed chapters paginate continuously across 1024-byte boundaries without 5-page breaks', () => {
  const size = 480
  const bodySize = 28
  const bodyTop = 128
  const lineHeight = 34
  const lineWidth = (y, h) => {
    const distance = Math.max(Math.abs(y - size / 2), Math.abs(y + h - size / 2))
    return 2 * Math.floor(Math.sqrt(230 * 230 - distance * distance)) - 20
  }
  const widths = Array.from({ length: 7 }, (_, line) => lineWidth(bodyTop + line * lineHeight, lineHeight) * 10)
  const measure = ch => {
    const code = ch.charCodeAt(0)
    if (code === 13) return 0
    if (code === 32) return 5 * bodySize
    return (code >= 32 && code < 127 && code !== 87 && code !== 77 ? 8 : 10) * bodySize
  }
  const bodyText = (
    '　　他缓步走到窗前，望着远处翻涌的云海，心中思绪万千。\n' +
    '　　身后的少女轻声问道，你真的决定好了吗？\n'
  ).repeat(75)
  const state = fileSystem()
  globalThis.hmFS = state.fs
  const bytes = Buffer.from('第一章 连续分页测试\n' + bodyText + '第二章 下一章\n结束\n')
  const hash = hashBytes(bytes)
  state.files.set('rn-book-0.txt', bytes)
  state.files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(bytes, hash)))
  const book = { slot: 0, size: bytes.length, hash }
  const reader = new PartReader(book, widths, measure, loadChapterIndex(book), 0)

  const pageOffsets = []
  const pageLines = []
  let collected = ''
  do {
    const lines = reader.visibleLines()
    assert.equal(reader.page, pageOffsets.length, 'page counter must increment continuously without resetting every 5 pages')
    pageOffsets.push(reader.offset)
    pageLines.push(lines)
    collected += lines.join('')
  } while (reader.turn(1) && reader.chapter === 0)

  assert.ok(pageOffsets.length >= 30)
  assert.equal(reader.chapter, 1)
  for (let i = 0; i < pageLines.length - 1; i++) {
    assert.equal(pageLines[i].length, 7, `page ${i + 1} must stay full (7 lines) instead of breaking mid-block`)
  }
  assert.equal(collected, bodyText.replace(/\n/g, ''))

  // Step backward through the entire chapter and verify every page offset matches forward traversal.
  for (let i = pageOffsets.length - 1; i >= 0; i--) {
    assert.equal(reader.turn(-1), true)
    assert.equal(reader.chapter, 0)
    assert.equal(reader.offset, pageOffsets[i])
  }
  assert.equal(reader.turn(-1), false)
  assert.equal(state.handles.size, 0)
})
