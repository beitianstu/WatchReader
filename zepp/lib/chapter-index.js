import { chapterIndexPath, dataPath, fileSize, PART_BYTES, read } from './imported-books.js'
import { isChapterHeading } from './reader.js'
import { MAX_INDEX_BYTES, PACKED_INDEX_FOOTER_MAGIC, PACKED_INDEX_MAGIC } from './transfer-limits.js'
import { decodeUtf8 } from './utf8.js'

const LEGACY_MAGIC = 0x524e4301
const LEGACY_FOOTER_MAGIC = 0x524e4302
const HEADER_BYTES = 16
const FOOTER_BYTES = 4
const PACKED_RECORD_BYTES = 4
const LEGACY_RECORD_BYTES = 8
const RECORDS_PER_PAGE = 16
export const MAX_HEADING_BYTES = 256
export const MAX_CHAPTERS = Math.floor((MAX_INDEX_BYTES - HEADER_BYTES - FOOTER_BYTES) / PACKED_RECORD_BYTES)

const pack = (start, body) => (start * 512 + (body - start)) >>> 0

export function segmentIndex(book) {
  return { segments: true, count: Math.max(1, Math.ceil(book.size / PART_BYTES)) }
}

// Host-side / test reference encoder producing the exact packed binary format.
// Never called during watch open/reading.
export function encodeChapterIndex(bytes, hash) {
  const records = []
  const add = (start, body) => {
    if (records.length < MAX_CHAPTERS) records.push(pack(start, body))
  }
  for (let start = 0; start < bytes.length;) {
    let end = bytes.indexOf(10, start)
    if (end < 0) end = bytes.length
    const length = end - start
    const body = end < bytes.length ? end + 1 : bytes.length
    if (length > 0 && length <= MAX_HEADING_BYTES && isChapterHeading(decodeUtf8(bytes, start, end).trim())) {
      if (records.length === 0 && start > 0) add(0, 0)
      add(start, body)
    }
    start = end + 1
  }
  if (records.length === 0) add(0, 0)
  const words = new Uint32Array(4 + records.length + 1)
  words[0] = PACKED_INDEX_MAGIC
  words[1] = hash >>> 0
  words[2] = bytes.length >>> 0
  words[3] = records.length >>> 0
  for (let i = 0; i < records.length; i++) words[4 + i] = records[i]
  words[4 + records.length] = PACKED_INDEX_FOOTER_MAGIC
  return new Uint8Array(words.buffer)
}

export function loadChapterIndex(book) {
  try {
    const path = chapterIndexPath(book.slot)
    const size = fileSize(path)
    const minSize = HEADER_BYTES + PACKED_RECORD_BYTES + FOOTER_BYTES
    if (size >= minSize && size <= Math.max(MAX_INDEX_BYTES, HEADER_BYTES + book.size * LEGACY_RECORD_BYTES)) {
      const header = new Uint32Array(read(path, HEADER_BYTES).buffer)
      if (size <= MAX_INDEX_BYTES && header[0] === PACKED_INDEX_MAGIC &&
          header[1] === book.hash && header[2] === book.size &&
          header[3] >= 1 && header[3] <= MAX_CHAPTERS &&
          size === HEADER_BYTES + header[3] * PACKED_RECORD_BYTES + FOOTER_BYTES) {
        const footer = new Uint32Array(read(path, FOOTER_BYTES, size - FOOTER_BYTES).buffer)
        if (footer[0] === PACKED_INDEX_FOOTER_MAGIC) {
          return { count: header[3], recordsAt: HEADER_BYTES, recordBytes: PACKED_RECORD_BYTES }
        }
      }
      if (header[0] === LEGACY_MAGIC && header[1] === book.hash && header[2] === book.size &&
          header[3] >= 1 && size === HEADER_BYTES + header[3] * LEGACY_RECORD_BYTES) {
        return { count: header[3], recordsAt: HEADER_BYTES, recordBytes: LEGACY_RECORD_BYTES }
      }
      if (size >= HEADER_BYTES + LEGACY_RECORD_BYTES) {
        const footer = new Uint32Array(read(path, HEADER_BYTES, size - HEADER_BYTES).buffer)
        if (footer[0] === LEGACY_FOOTER_MAGIC && footer[1] === book.hash && footer[2] === book.size &&
            footer[3] >= 1 && size === HEADER_BYTES + footer[3] * LEGACY_RECORD_BYTES) {
          return { count: footer[3], recordsAt: 0, recordBytes: LEGACY_RECORD_BYTES }
        }
      }
    }
  } catch (_) { /* Fall back to zero-scan segment indexing when no valid cache exists. */ }
  return segmentIndex(book)
}

export class ChapterIndex {
  constructor(book, index) {
    if (fileSize(dataPath(book.slot)) !== book.size) throw new Error('书籍不完整')
    this.book = book
    this.segments = Boolean(index && index.segments)
    this.length = index.count
    this.recordsAt = index.recordsAt || 0
    this.recordBytes = index.recordBytes || PACKED_RECORD_BYTES
    this.recordPages = []
    this.titles = []
  }

  record(index) {
    if (index < 0 || index >= this.length) return null
    if (this.segments) {
      const start = index * PART_BYTES
      return { start, body: start }
    }
    const page = Math.floor(index / RECORDS_PER_PAGE)
    const at = index % RECORDS_PER_PAGE
    let cached = this.recordPages.find(entry => entry.page === page)
    if (!cached) {
      const first = page * RECORDS_PER_PAGE
      const count = Math.min(RECORDS_PER_PAGE, this.length - first)
      cached = {
        page,
        data: new Uint32Array(read(chapterIndexPath(this.book.slot), count * this.recordBytes,
          this.recordsAt + first * this.recordBytes).buffer)
      }
      this.recordPages.push(cached)
      if (this.recordPages.length > 2) this.recordPages.shift()
    }
    let start, body
    if (this.recordBytes === PACKED_RECORD_BYTES) {
      const value = cached.data[at]
      start = value >>> 9
      body = start + (value & 511)
    } else {
      start = cached.data[at * 2]
      body = cached.data[at * 2 + 1]
    }
    if (start >= this.book.size || body < start || body > this.book.size ||
        (body === start && (index !== 0 || start !== 0))) throw new Error('章节目录损坏')
    return { start, body }
  }

  title(index) {
    if (this.segments) return '第 ' + (index + 1) + ' 段'
    const hit = this.titles.find(entry => entry.index === index)
    if (hit) return hit.title
    const { start, body } = this.record(index)
    const title = body === start ? (this.length > 1 ? '正文开头' : '正文') :
      decodeUtf8(read(dataPath(this.book.slot), Math.min(MAX_HEADING_BYTES, body - start), start)).trim()
    this.titles.push({ index, title })
    if (this.titles.length > 4) this.titles.shift()
    return title
  }

  end(index) {
    if (this.segments) return Math.min((index + 1) * PART_BYTES, this.book.size)
    return index + 1 < this.length ? this.record(index + 1).start : this.book.size
  }

  locate(offset) {
    if (this.segments) return Math.min(this.length - 1, Math.floor(offset / PART_BYTES))
    let low = 0, high = this.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (this.record(middle).start <= offset) low = middle
      else high = middle - 1
    }
    return low
  }

  // The directory reads only its four visible titles, not every chapter's text.
  slice(first, end) {
    const result = []
    for (let i = first; i < Math.min(end, this.length); i++) result.push({ title: this.title(i) })
    return result
  }
}
