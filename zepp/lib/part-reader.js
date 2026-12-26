import { PART_BYTES, openBookRange } from './imported-books.js'
import { ChapterIndex } from './chapter-index.js'
import { Reader, takeLine } from './reader.js'

// Retained only to migrate the padded, UTF-16 positions used before 0.1.14.
const STRIDE = PART_BYTES + 4
const WINDOW_BYTES = 1024
const BLOCK_CACHE_LIMIT = 4
const PAGE_CACHE_LIMIT = 256
const PAGE_TRIM = 128
const TAIL_SAVE_LIMIT = 256

function utf8Length(text, start, end) {
  let bytes = 0
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes++
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end &&
        text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++ }
    else bytes += 3
  }
  return bytes
}

function byteToCharIndex(text, startByte, targetByte) {
  let chars = 0
  let bytes = startByte
  while (chars < text.length && bytes < targetByte) {
    const next = chars + (text.codePointAt(chars) > 0xffff ? 2 : 1)
    const end = bytes + utf8Length(text, chars, next)
    if (end > targetByte) break
    bytes = end
    chars = next
  }
  return { chars, byteOffset: bytes }
}

export function legacyPartOffset(book, offset) {
  const start = Math.floor(offset / STRIDE) * PART_BYTES
  if (start >= book.size) return 0
  const end = Math.min(start + PART_BYTES, book.size)
  let remaining = offset % STRIDE
  for (let from = start; from < end; from += WINDOW_BYTES) {
    const range = openBookRange(book, from, Math.min(from + WINDOW_BYTES, end))
    if (remaining <= range.text.length) return range.start + utf8Length(range.text, 0, remaining)
    remaining -= range.text.length
    if (from + WINDOW_BYTES >= end) return range.end
  }
  return 0
}

export function legacyCharacterOffset(book, offset) {
  for (let start = 0; start < book.size; start += WINDOW_BYTES) {
    const range = openBookRange(book, start, Math.min(start + WINDOW_BYTES, book.size))
    if (offset < range.text.length) return range.start + utf8Length(range.text, 0, offset)
    offset -= range.text.length
  }
  return 0
}

export class PartReader {
  constructor(book, widths, measure, index, start = 0) {
    this.book = book
    this.widths = widths
    this.measure = measure
    this.chapters = new ChapterIndex(book, index)
    this.length = book.size
    const offset = Number.isInteger(start) && start > 0 && start < book.size ? start : 0
    const chapter = this.chapters.locate(offset)
    if (this.chapters.segments) {
      const body = this.chapters.record(chapter).body
      this.loadSegment(chapter, Math.floor(Math.max(0, offset - body) / PART_BYTES))
      // UTF-8 alignment can move the next window's start up to three bytes back.
      if (offset > this.window.start && offset >= this.window.end) {
        this.loadSegment(chapter, this.window.part + 1)
      }
      if (offset > this.window.start) {
        const { chars } = byteToCharIndex(this.window.reader.text, this.window.start, offset)
        this.window.reader.restore(chars)
      }
      return
    }
    this.blocks = []
    this.prevChapterTail = null
    this.lineCache = null
    this.openIndexedChapter(chapter, offset)
  }

  get reader() { return this.chapters.segments ? this.window.reader : this }

  get offset() {
    if (this.chapters.segments) {
      const window = this.window
      const local = this.window.reader.offset
      if (local >= window.charOffset) window.byteOffset += utf8Length(this.window.reader.text, window.charOffset, local)
      else window.byteOffset -= utf8Length(this.window.reader.text, local, window.charOffset)
      window.charOffset = local
      return window.part === 0 && local === 0 ? window.record.start : window.start + window.byteOffset
    }
    const pageOffset = this.pages[this.pageIndex].offset
    return pageOffset === this.chapterRecord.body ? this.chapterRecord.start : pageOffset
  }

  get page() { return this.chapters.segments ? this.window.reader.page : this.basePage + this.pageIndex }

  get chapterTitle() {
    if (this.chapters.segments) {
      const title = this.window.reader.chapterTitle
      return title === '正文' || title === '正文开头' ? this.chapters.title(this.chapter) : title
    }
    if (this.currentTitle == null) this.currentTitle = this.chapters.title(this.chapter)
    return this.currentTitle
  }

  visibleLines() {
    if (this.chapters.segments) return this.window.reader.visibleLines()
    const entry = this.pages[this.pageIndex]
    const cached = this.lineCache
    if (cached && cached.chapter === this.chapter && cached.offset === entry.offset) return cached.lines
    const { lines, nextByte } = this.layoutRange(entry.offset, this.chapterEnd, true)
    if (entry.next < 0) entry.next = nextByte
    this.lineCache = { chapter: this.chapter, offset: entry.offset, lines }
    return lines
  }

  loadSegment(chapter, part) {
    const current = this.window && this.chapter === chapter ? this.window : null
    const record = current ? current.record : this.chapters.record(chapter)
    if (!record) return false
    const end = current ? current.chapterEnd : this.chapters.end(chapter)
    if (end < record.body) throw new Error('章节目录损坏')
    const parts = Math.max(1, Math.ceil((end - record.body) / PART_BYTES))
    if (part < 0 || part >= parts) return false
    if (!this.window || this.chapter !== chapter || this.window.part !== part) {
      const from = record.body + part * PART_BYTES
      const range = from === end ? { start: from, end, text: '' } : openBookRange(this.book, from, Math.min(from + PART_BYTES, end))
      // In segment fallback mode (books without a precomputed index), let Reader split
      // headings inside the 16 KiB segment so every new chapter still starts on its own page.
      const reader = new Reader(range.text, this.widths, this.measure)
      this.window = { part, record, chapterEnd: end, start: range.start, end: range.end, charOffset: 0, byteOffset: 0, reader }
    }
    this.chapter = chapter
    return true
  }

  getBlock(blockIndex, chapter = this.chapter, body = this.chapterRecord.body, chapterEnd = this.chapterEnd) {
    const key = chapter + ':' + blockIndex
    const hitIndex = this.blocks.findIndex(entry => entry.key === key)
    if (hitIndex >= 0) {
      const hit = this.blocks.splice(hitIndex, 1)[0]
      this.blocks.push(hit)
      return hit
    }
    const from = body + blockIndex * WINDOW_BYTES
    const to = Math.min(from + WINDOW_BYTES, chapterEnd)
    const range = from >= chapterEnd ? { start: chapterEnd, end: chapterEnd, text: '' } : openBookRange(this.book, from, to)
    const entry = { key, index: blockIndex, start: range.start, end: range.end, text: range.text }
    this.blocks.push(entry)
    if (this.blocks.length > BLOCK_CACHE_LIMIT) this.blocks.shift()
    return entry
  }

  blockContaining(byteOffset) {
    let idx = Math.floor((byteOffset - this.chapterRecord.body) / WINDOW_BYTES)
    let blk = this.getBlock(idx)
    if (byteOffset < blk.start && idx > 0) blk = this.getBlock(idx - 1)
    else if (byteOffset >= blk.end && blk.end < this.chapterEnd) blk = this.getBlock(idx + 1)
    return blk
  }

  alignOffsetInChapter(targetOffset) {
    const blk = this.blockContaining(targetOffset)
    return byteToCharIndex(blk.text, blk.start, targetOffset).byteOffset
  }

  layoutRange(startByte, limitByte, collectLines) {
    const limit = Math.min(limitByte, this.chapterEnd)
    if (startByte >= limit) return { lines: [], nextByte: limit }
    const blk = this.blockContaining(startByte)
    const { chars: charPos } = byteToCharIndex(blk.text, blk.start, startByte)
    let workText = blk.text.slice(charPos)
    let workEndByte = blk.end
    let lastBlock = blk.index
    if (workEndByte > limit) {
      const cut = byteToCharIndex(workText, startByte, limit)
      workText = workText.slice(0, cut.chars)
      workEndByte = limit
    }
    if (workText.length === 0) return { lines: [], nextByte: limit }

    let cursor = 0
    let advancedBytes = 0
    const ensureChars = minRemaining => {
      while (workText.length - cursor < minRemaining && workEndByte < limit) {
        const nextBlk = this.getBlock(++lastBlock)
        let extra = nextBlk.text
        let nextEnd = nextBlk.end
        if (nextEnd > limit) {
          const cut = byteToCharIndex(extra, nextBlk.start, limit)
          extra = extra.slice(0, cut.chars)
          nextEnd = limit
        }
        if (cursor > 256) {
          advancedBytes += utf8Length(workText, 0, cursor)
          workText = workText.slice(cursor)
          cursor = 0
        }
        workText += extra
        workEndByte = nextEnd
        if (extra.length === 0) {
          workEndByte = limit
          break
        }
      }
    }

    const lines = []
    for (const width of this.widths) {
      ensureChars(260)
      if (cursor >= workText.length) break
      const next = takeLine(workText, cursor, workText.length, width, this.measure)
      if (collectLines) lines.push(workText.slice(cursor, next))
      cursor = next < workText.length && workText.charCodeAt(next) === 10 ? next + 1 : next
    }
    for (;;) {
      if (cursor === workText.length && workEndByte < limit) ensureChars(64)
      if (cursor >= workText.length || workText[cursor] !== '\n') break
      cursor++
    }
    const nextByte = startByte + advancedBytes + utf8Length(workText, 0, cursor)
    return { lines, nextByte }
  }

  openIndexedChapter(chapter, targetOffset) {
    const record = this.chapters.record(chapter)
    if (!record) return false
    const end = this.chapters.end(chapter)
    if (end < record.body) throw new Error('章节目录损坏')
    this.chapter = chapter
    this.chapterRecord = record
    this.chapterEnd = end
    this.currentTitle = null
    this.lineCache = null

    if (targetOffset <= record.body || end <= record.body) {
      if (end > record.body) this.getBlock(0)
      this.pages = [{ offset: record.body, next: end <= record.body ? end : -1 }]
      this.pageIndex = 0
      this.basePage = 0
      return true
    }

    if (targetOffset - record.body <= WINDOW_BYTES) {
      this.pages = []
      this.basePage = 0
      let pos = record.body
      while (pos < end) {
        const { nextByte } = this.layoutRange(pos, end, false)
        this.pages.push({ offset: pos, next: nextByte })
        if (nextByte <= pos || nextByte > targetOffset) break
        pos = nextByte
      }
      if (!this.pages.length) this.pages.push({ offset: record.body, next: -1 })
      this.pageIndex = this.pages.length - 1
      return true
    }

    const aligned = this.alignOffsetInChapter(targetOffset)
    this.pages = [{ offset: aligned, next: -1 }]
    this.pageIndex = 0
    this.basePage = Math.max(1, Math.floor((aligned - record.body) / 270))
    return true
  }

  jump(chapter) {
    if (this.chapters.segments) {
      if (!this.loadSegment(chapter, 0)) return false
      this.window.reader.jump(0)
      return true
    }
    this.prevChapterTail = null
    return this.openIndexedChapter(chapter, 0)
  }

  turn(direction) {
    if (this.chapters.segments) {
      if (this.window.reader.turn(direction)) return true
      if (direction > 0) {
        if (!this.loadSegment(this.chapter, this.window.part + 1)) return this.jump(this.chapter + 1)
        this.window.reader.jump(0)
      } else {
        if (!this.loadSegment(this.chapter, this.window.part - 1)) {
          if (this.chapter === 0) return false
          const previous = this.chapter - 1
          const body = this.chapters.record(previous).body
          const part = Math.max(0, Math.ceil((this.chapters.end(previous) - body) / PART_BYTES) - 1)
          this.loadSegment(previous, part)
        }
        this.window.reader.jump(this.window.reader.chapters.length - 1)
        this.window.reader.lastPage()
      }
      return true
    }

    if (direction > 0) {
      const entry = this.pages[this.pageIndex]
      if (entry.next < 0) entry.next = this.layoutRange(entry.offset, this.chapterEnd, false).nextByte
      if (entry.next < this.chapterEnd) {
        if (this.pageIndex + 1 >= this.pages.length) {
          this.pages.push({ offset: entry.next, next: -1 })
          if (this.pages.length > PAGE_CACHE_LIMIT) {
            this.pages.splice(0, PAGE_TRIM)
            this.basePage += PAGE_TRIM
            this.pageIndex -= PAGE_TRIM
          }
        }
        this.pageIndex++
        return true
      }
      if (this.chapter + 1 >= this.chapters.length) return false
      const tailStart = Math.max(0, this.pages.length - TAIL_SAVE_LIMIT)
      this.prevChapterTail = {
        chapter: this.chapter,
        basePage: this.basePage + tailStart,
        pages: this.pages.slice(tailStart).map(p => ({ offset: p.offset, next: p.next }))
      }
      return this.openIndexedChapter(this.chapter + 1, 0)
    }

    if (this.pageIndex > 0) {
      this.pageIndex--
      return true
    }

    if (this.pages[0].offset > this.chapterRecord.body) {
      const currStart = this.pages[0].offset
      const rawStart = Math.max(this.chapterRecord.body, currStart - WINDOW_BYTES)
      let chunkStart = rawStart === this.chapterRecord.body ? rawStart : this.alignOffsetInChapter(rawStart)
      if (chunkStart > this.chapterRecord.body && currStart - chunkStart > 360) {
        const blk = this.blockContaining(chunkStart)
        const { chars: fromChar } = byteToCharIndex(blk.text, blk.start, chunkStart)
        const nl = blk.text.indexOf('\n', fromChar)
        if (nl >= 0) {
          const candidate = chunkStart + utf8Length(blk.text, fromChar, nl + 1)
          if (candidate < currStart - 300) chunkStart = candidate
        }
      }
      const before = []
      let pos = chunkStart
      while (pos < currStart) {
        const { nextByte } = this.layoutRange(pos, currStart, false)
        before.push({ offset: pos, next: nextByte })
        if (nextByte <= pos) break
        pos = nextByte
      }
      if (before.length > 0) {
        this.pages = before.concat(this.pages)
        if (this.pages.length > PAGE_CACHE_LIMIT) this.pages.length = PAGE_CACHE_LIMIT
        this.pageIndex = before.length - 1
        this.basePage = chunkStart === this.chapterRecord.body ? 0 : Math.max(0, this.basePage - before.length)
        return true
      }
    }

    if (this.chapter === 0) return false
    const previous = this.chapter - 1
    if (this.prevChapterTail && this.prevChapterTail.chapter === previous) {
      const tail = this.prevChapterTail
      this.prevChapterTail = null
      const record = this.chapters.record(previous)
      const end = this.chapters.end(previous)
      this.chapter = previous
      this.chapterRecord = record
      this.chapterEnd = end
      this.currentTitle = null
      this.lineCache = null
      this.pages = tail.pages.map(p => ({ offset: p.offset, next: p.next }))
      this.basePage = tail.basePage
      this.pageIndex = this.pages.length - 1
      return true
    }

    const record = this.chapters.record(previous)
    const end = this.chapters.end(previous)
    if (end < record.body) throw new Error('章节目录损坏')
    this.chapter = previous
    this.chapterRecord = record
    this.chapterEnd = end
    this.currentTitle = null
    this.lineCache = null
    this.prevChapterTail = null
    if (end <= record.body) {
      this.pages = [{ offset: record.body, next: end }]
      this.basePage = 0
      this.pageIndex = 0
      return true
    }
    const rawStart = Math.max(record.body, end - 2 * WINDOW_BYTES)
    let chunkStart = rawStart === record.body ? rawStart : this.alignOffsetInChapter(rawStart)
    if (chunkStart > record.body && end - chunkStart > 450) {
      const blk = this.blockContaining(chunkStart)
      const { chars: fromChar } = byteToCharIndex(blk.text, blk.start, chunkStart)
      const nl = blk.text.indexOf('\n', fromChar)
      if (nl >= 0) {
        const candidate = chunkStart + utf8Length(blk.text, fromChar, nl + 1)
        if (candidate < end - 400) chunkStart = candidate
      }
    }
    const tailPages = []
    let pos = chunkStart
    while (pos < end) {
      const { nextByte } = this.layoutRange(pos, end, false)
      tailPages.push({ offset: pos, next: nextByte })
      if (nextByte <= pos) break
      pos = nextByte
    }
    if (!tailPages.length) tailPages.push({ offset: record.body, next: end })
    this.pages = tailPages
    this.pageIndex = tailPages.length - 1
    this.basePage = chunkStart === record.body ? 0 : Math.max(1, Math.floor((chunkStart - record.body) / 270))
    return true
  }
}

export function partProgressLength(book) { return Math.ceil(book.size / PART_BYTES) * STRIDE }
