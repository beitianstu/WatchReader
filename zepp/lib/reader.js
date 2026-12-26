const CHAPTER_HEADING = /^(?:第\s*[0-9零〇一二三四五六七八九十百千万两]{1,12}\s*[章节節回卷幕篇集话話]|chapter\s*[0-9ivxlc]{1,6}\b|序章|序言|楔子|前言|引子|后记|後記|尾声|尾聲|番外|终章|終章)/i
const NO_LINE_START = '，。！？；：、）》」』】〕〉”’…％'
const NO_LINE_END = '（《「『【〔〈“‘'

export function isChapterHeading(title) { return title.length <= 64 && CHAPTER_HEADING.test(title) }

export function bookFingerprint(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  }
  return hash >>> 0
}

function findChapters(text) {
  const chapters = []
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline
    if (end - start <= 64) {
      const title = text.slice(start, end).trim()
      if (isChapterHeading(title)) chapters.push({ title, start, body: Math.min(end + 1, text.length) })
    }
    start = end + 1
  }
  if (!chapters.length || chapters[0].start > 0) {
    chapters.unshift({ title: chapters.length ? '正文开头' : '正文', start: 0, body: 0 })
  }
  return chapters
}

export function takeLine(text, start, end, width, measure) {
  let offset = start, used = 0, count = 0
  while (offset < end && count < 128 && text.charCodeAt(offset) !== 10) {
    const next = offset + (text.codePointAt(offset) > 0xffff ? 2 : 1)
    used += measure(text.slice(offset, next))
    if (used > width && count > 0) break
    offset = next
    count++
  }
  while (count > 1 && offset < end && text.charCodeAt(offset) !== 10 &&
      (NO_LINE_START.includes(text[offset]) || NO_LINE_END.includes(text[offset - 1]))) {
    const last = text.charCodeAt(--offset)
    if (last >= 0xdc00 && last <= 0xdfff && offset > start &&
        text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff) offset--
    count--
  }
  return offset
}

export class Reader {
  constructor(text, widths, measure, chapters) {
    this.text = text
    this.widths = widths
    this.measure = measure
    this.chapters = chapters || findChapters(text)
    this.pages = this.chapters.map(chapter => [{ offset: chapter.start, cursor: chapter.body }])
    this.chapter = 0
    this.page = 0
    this.lineCache = null
  }

  get offset() {
    return this.pages[this.chapter][this.page].offset
  }

  get length() { return this.text.length }
  get chapterTitle() { return this.chapters[this.chapter].title }

  chapterEnd(chapter) {
    return chapter + 1 < this.chapters.length ? this.chapters[chapter + 1].start : this.text.length
  }

  layout(chapter, page, collectLines) {
    const pages = this.pages[chapter]
    if (!collectLines && pages[page].laidOut) return []
    const cached = this.lineCache
    if (collectLines && cached && cached.chapter === chapter && cached.page === page) return cached.lines
    const limit = this.chapterEnd(chapter)
    const lines = []
    let cursor = pages[page].cursor
    for (const width of this.widths) {
      if (cursor >= limit) break
      const next = takeLine(this.text, cursor, limit, width, this.measure)
      if (collectLines) lines.push(this.text.slice(cursor, next))
      cursor = next < limit && this.text.charCodeAt(next) === 10 ? next + 1 : next
    }
    while (cursor < limit && this.text[cursor] === '\n') cursor++
    if (cursor < limit && page + 1 === pages.length) pages.push({ offset: cursor, cursor })
    pages[page].laidOut = true
    if (collectLines) {
      this.lineCache = { chapter, page, lines }
    }
    return lines
  }

  visibleLines() {
    return this.layout(this.chapter, this.page, true)
  }

  jump(chapter) {
    if (!this.chapters[chapter]) return false
    this.chapter = chapter
    this.page = 0
    return true
  }

  restore(offset) {
    if (!Number.isInteger(offset) || offset <= 0 || offset >= this.text.length) return
    let chapter = 0
    while (chapter + 1 < this.chapters.length && this.chapters[chapter + 1].start <= offset) chapter++
    this.jump(chapter)
    const pages = this.pages[chapter]
    for (;;) {
      if (!pages[this.page + 1]) this.layout(chapter, this.page, false)
      const next = pages[this.page + 1]
      if (!next || next.offset > offset) break
      this.page++
    }
  }

  turn(direction) {
    if (direction > 0) {
      if (!this.pages[this.chapter][this.page + 1]) this.layout(this.chapter, this.page, false)
      if (this.pages[this.chapter][this.page + 1]) {
        this.page++
        return true
      }
      return this.jump(this.chapter + 1)
    }
    if (this.page > 0) {
      this.page--
      return true
    }
    if (!this.jump(this.chapter - 1)) return false
    this.lastPage()
    return true
  }

  lastPage() {
    const pages = this.pages[this.chapter]
    for (;;) {
      this.page = pages.length - 1
      this.layout(this.chapter, this.page, false)
      if (this.page === pages.length - 1) return
    }
  }
}
