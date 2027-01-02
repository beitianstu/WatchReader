import '../vendor/zepp-message/device-polyfill'
import { cancelTimeout, deviceTimersRunning, isTimerHandle, scheduleTimeout, startDeviceTimers } from '../vendor/zepp-message/setTimeout.js'
import books from '../lib/book.generated.js'
import { bookFingerprint, Reader } from '../lib/reader.js'
import { openProgress } from '../lib/storage.js'
import { importedBooks, IN_MEMORY_BYTES, receiveBook, removeImported } from '../lib/imported-books.js'
import { loadChapterIndex, segmentIndex } from '../lib/chapter-index.js'
import { PartReader, partProgressLength, legacyPartOffset, legacyCharacterOffset } from '../lib/part-reader.js'
import { bookBridge, cancelBookRequest } from '../lib/book-bridge.js'
import { encodeQrV1M, qrHorizontalRuns } from '../lib/qr-v1.js'
import { formatPairCode, formatPairPayload, loadPair, loadSavedPair, regeneratePair } from '../lib/pair-store.js'

function archiveRecord(book) {
  const hash = bookFingerprint(book.bookId || book.transferId)
  return openProgress(hash, 2, 'archive-' + book.slot)
}

function readShelf() {
  return books.concat(importedBooks().map(book => {
    book.archived = archiveRecord(book).offset === 1
    return book
  }))
}

function deleteBook(book) {
  removeImported(book)
  const archive = archiveRecord(book)
  if (archive.offset === 1) archive.save(0)
}

function importedProgress(book) {
  const key = bookFingerprint(book.id).toString(16)
  const fingerprint = book.bookId ? bookFingerprint(book.bookId) : book.hash
  const bytesKey = book.bookId ? 'book-' + fingerprint.toString(16) + '-bytes' : key + '-bytes'
  const progress = openProgress(fingerprint, book.size, bytesKey)
  let offset = progress.offset
  if (!progress.exists) {
    const previousBytes = book.bookId && openProgress(book.hash, book.size, key + '-bytes')
    if (previousBytes && previousBytes.exists) offset = previousBytes.offset
    else {
      const large = book.size > IN_MEMORY_BYTES
      const previous = openProgress(large ? book.hash : undefined, large ? partProgressLength(book) : book.size, key)
      if (previous.offset > 0) {
        offset = large ? legacyPartOffset(book, previous.offset) : legacyCharacterOffset(book, previous.offset)
      }
    }
    if (book.bookId && offset > 0 && !progress.save(offset)) throw new Error('迁移阅读进度失败')
  }
  return { progress, offset }
}

// Keep controls in design units. Round the two edges independently so adjacent
// rows share a pixel boundary even with a fractional scale factor.
const SIZE = 480
function screenSize() {
  try {
    const info = hmSetting.getDeviceInfo()
    if (info.width > 0 && info.height >= info.width) return info
  } catch (_) { /* Older runtimes may only expose the design scale. */ }
  const width = typeof px === 'function' ? px(SIZE) : SIZE
  return { width, height: width }
}
const screen = screenSize()
const square = screen.height > screen.width
const scale = value => Math.round(value * screen.width / SIZE)
const inset = Math.floor((screen.height - screen.width) / 2)
const extra = Math.floor(inset * SIZE / screen.width)
const BODY_SIZE = 28
const BODY_TOP = 128 - extra
const LINE_HEIGHT = 34
const LINE_COUNT = Math.floor((244 + 2 * extra) / LINE_HEIGHT)
const ROWS_PER_VIEW = square ? 5 : 4
const CROWN_STEP = 180
const CROWN_IDLE = 800
const TEXT = 0xf5eee1
const MUTED = 0xbeb3a1
const ACCENT = 0xe6b880

function receiveErrorText(error) {
  if (typeof error === 'string') return error
  const message = error && error.message
  return typeof message === 'string' ? message : '接收失败，请查看 Zepp 开发者日志'
}

function lineWidth(y, height) {
  if (square) return SIZE - 36
  const distance = Math.max(Math.abs(y - SIZE / 2), Math.abs(y + height - SIZE / 2))
  return 2 * Math.floor(Math.sqrt(230 * 230 - distance * distance)) - 20
}

const lineWidths = Array.from({ length: LINE_COUNT }, (_, line) =>
  lineWidth(BODY_TOP + line * LINE_HEIGHT, LINE_HEIGHT))
const layoutWidths = lineWidths.map(width =>
  (scale((SIZE + width) / 2) - scale((SIZE - width) / 2)) * 10)

function text(x, y, w, h, value, size, color,
    alignment = hmUI.align.CENTER_H, style = hmUI.text_style.ELLIPSIS) {
  return hmUI.createWidget(hmUI.widget.TEXT, {
    x: scale(x), y: inset + scale(y), w: scale(x + w) - scale(x), h: scale(y + h) - scale(y),
    text: value, text_size: scale(size), color, align_h: alignment,
    align_v: hmUI.align.CENTER_V, text_style: style
  })
}

function button(x, y, w, h, label, click, accent = false) {
  return hmUI.createWidget(hmUI.widget.BUTTON, {
    x: scale(x), y: inset + scale(y), w: scale(x + w) - scale(x), h: scale(y + h) - scale(y),
    text: label, text_size: scale(22), color: accent ? ACCENT : TEXT,
    normal_color: 0x29251f, press_color: 0x524335, radius: Math.floor(scale(h) / 2),
    click_func: click
  })
}

function setText(widget, value) {
  widget.setProperty(hmUI.prop.MORE, { text: value })
}

function glyphWidth(character) {
  const code = character.charCodeAt(0)
  if (code === 13) return 0
  if (code === 32) return 5
  return code >= 32 && code < 127 && code !== 87 && code !== 77 ? 8 : 10
}

const bodyPixels = scale(BODY_SIZE)
const measureBody = character => glyphWidth(character) * bodyPixels

function fitLabel(label, width) {
  let used = 0, offset = 0, beforeEllipsis = 0
  for (const character of label) {
    used += glyphWidth(character) * 22
    if (used > width * 10) return label.slice(0, beforeEllipsis) + '…'
    offset += character.length
    if (used + 220 <= width * 10) beforeEllipsis = offset
  }
  return label
}

Page({
  build() {
    this.widgets = []
    this.resetCrown()
    if (typeof hmUI.setStatusBarVisible === 'function') hmUI.setStatusBarVisible(false)
    if (typeof hmUI.setLayerScrolling === 'function') hmUI.setLayerScrolling(false)
    try {
      this.shelfPage = 0
      this.inArchive = false
      this.books = readShelf()
      this.showShelf()
    } catch (error) {
      this.clearWidgets()
      text(80, 160, 320, 44, '阅读器启动失败', 32, ACCENT)
      const detail = String(error)
      text(55, 219, 370, 100, detail.slice(0, 180), 20, TEXT,
        hmUI.align.CENTER_H, hmUI.text_style.WRAP)
      text(150, 325, 180, 34, 'WatchReader', 18, MUTED)
      console.log('WatchReader: ' + detail)
      return
    }

    hmApp.registerGestureEvent(event => {
      if (event === hmApp.gesture.RIGHT && this.mode !== 'shelf') {
        this.goBack()
        return true
      }
      if (event === hmApp.gesture.LEFT && this.mode === 'reader') {
        this.openDirectory()
        return true
      }
      if (event === hmApp.gesture.UP || event === hmApp.gesture.DOWN) {
        this.navigate(event === hmApp.gesture.UP ? 1 : -1)
        return true
      }
      return false
    })
    if (typeof hmApp.registerSpinEvent === 'function') {
      try {
        hmApp.registerSpinEvent((key, degree) => {
          this.onCrown(degree)
          return true
        })
        this.hasCrown = true
      } catch (_) { /* Touch-only watch. */ }
    }
    this.listening = true
  },

  resetCrown() {
    this.crownDegrees = 0
    this.lastCrownEvent = 0
    this.crownDirection = 0
  },

  onCrown(degree) {
    if (!Number.isFinite(degree) || degree === 0) return
    const now = Date.now()
    const direction = degree < 0 ? -1 : 1
    if (now - this.lastCrownEvent > CROWN_IDLE || this.crownDirection !== direction) {
      this.crownDegrees = 0
    }
    this.lastCrownEvent = now
    this.crownDirection = direction
    this.crownDegrees += degree
    if (Math.abs(this.crownDegrees) >= CROWN_STEP) {
      // At most one page per native event. Keep the fractional rotation without
      // a time-based dead period or a queued burst after the crown has stopped.
      this.crownDegrees = direction * (Math.abs(this.crownDegrees) % CROWN_STEP)
      this.navigate(degree < 0 ? 1 : -1)
    }
  },

  clearWidgets() {
    if (this.tapTimer != null) {
      this.tapTimer()
      this.tapTimer = null
    }
    for (const widget of this.widgets) hmUI.deleteWidget(widget)
    this.widgets.length = 0
    this.body = this.title = this.position = null
    this.renderedLines = this.renderedTitle = this.renderedPosition = null
    this.openStatus = this.receiveText = null
  },

  addButton(x, y, w, h, label, action, accent) {
    this.widgets.push(button(x, y, w, h, label, () => this.runAfterTap(action), accent))
  },

  runAfterTap(action) {
    if (this.tapTimer != null) return
    if (typeof timer === 'undefined') {
      action()
      return
    }
    const mode = this.mode
    const run = () => {
      this.tapTimer = null
      if (this.mode === mode) action()
    }
    // Let the button's native release handler finish before removing widgets.
    if (deviceTimersRunning()) {
      const job = scheduleTimeout(run, 0)
      this.tapTimer = () => cancelTimeout(job)
      return
    }
    const pending = timer.createTimer(20, 60000, () => {
      if (!this.tapTimer) return
      timer.stopTimer(pending)
      run()
    }, 0)
    if (isTimerHandle(pending)) this.tapTimer = () => timer.stopTimer(pending)
    else action()
  },

  openBook(index) {
    const book = this.books[index]
    if (book.transferId) {
      try {
        const { progress, offset } = importedProgress(book)
        let descriptor = loadChapterIndex(book)
        let reader
        try {
          reader = new PartReader(book, layoutWidths, measureBody, descriptor, offset)
        } catch (error) {
          if (descriptor.segments) throw error
          descriptor = segmentIndex(book)
          reader = new PartReader(book, layoutWidths, measureBody, descriptor, offset)
        }
        this.enterReader(index, reader, progress)
      } catch (error) { this.showOpenError(index, '打开书籍', error) }
      return
    }
    try {
      const body = book.text
      this.reader = new Reader(body, layoutWidths, measureBody)
      const key = book.id ? bookFingerprint(book.id).toString(16) : ''
      this.progress = openProgress(bookFingerprint(body), body.length, key)
      this.reader.restore(this.progress.offset)
      this.enterReader(index, this.reader, this.progress)
    } catch (error) { this.showOpenError(index, '内置书', error) }
  },

  showOpenError(index, stage, error) {
    this.reader = null
    this.progress = null
    console.log('WatchReader Open: ' + stage + ' ' + receiveErrorText(error))
    this.showImportedActions(index, receiveErrorText(error).slice(0, 42))
  },

  enterReader(index, reader, progress) {
    this.reader = reader
    this.progress = progress
    this.bookIndex = index
    this.pendingProgressPages = 0
    this.lastProgressSave = Date.now()
    this.showReader()
    console.log('WatchReader Open: reader visible')
  },

  openDirectory() {
    if (!this.books[this.bookIndex].transferId) this.saveProgress()
    this.directoryPage = Math.floor(this.reader.chapter / ROWS_PER_VIEW)
    this.showDirectory()
  },

  goBack() {
    if (this.mode === 'receiving') {
      if (this.receiving) {
        this.finishReceive(this.receiving, '已取消')
      } else this.showShelf()
    } else if (this.mode === 'pair-qr') {
      this.showReceive()
    } else if (this.mode === 'archive') {
      this.showShelf(false)
    } else if (this.mode === 'imported-actions' || this.mode === 'confirm-remove') {
      this.showShelf()
    } else if (this.mode === 'directory') {
      this.showReader()
    } else if (this.mode === 'reader') {
      this.saveProgress()
      this.showShelf()
      this.reader = null
      this.progress = null
    }
  },

  showShelf(archive = this.inArchive) {
    if (archive !== this.inArchive) this.shelfPage = 0
    this.inArchive = archive
    const items = this.books.filter(book => Boolean(book.archived) === archive)
    this.listBooks = items
    this.shelfPage = Math.max(0, Math.min(this.shelfPage, Math.floor((items.length - 1) / ROWS_PER_VIEW)))
    this.showList(archive ? 'archive' : 'shelf', archive ? '归档' : '书库', items, this.shelfPage, row => {
      const index = this.books.indexOf(items[row])
      if (items[row].transferId) this.showImportedActions(index)
      else this.openBook(index)
    }, items.indexOf(this.books[this.bookIndex]))
  },

  showImportedActions(index, message) {
    this.clearWidgets()
    this.mode = 'imported-actions'
    this.widgets.push(text(80, 65, 320, 52, this.books[index].title, 26, ACCENT))
    this.openStatus = text(74, 116, 332, 50, message || ' ', 20, TEXT, hmUI.align.CENTER_H, hmUI.text_style.WRAP)
    this.widgets.push(this.openStatus)
    this.addButton(108, 172, 264, 52, '阅读', () => this.openBook(index), true)
    const item = this.books[index]
    this.addButton(108, 234, 264, 52, item.archived ? '移回书库' : '移入归档', () => {
      if (!archiveRecord(item).save(item.archived ? 0 : 1)) {
        this.showImportedActions(index, '无法保存，请检查剩余空间')
        return
      }
      item.archived = !item.archived
      this.showShelf()
    })
    this.addButton(108, 296, 264, 52, '删除此书', () => {
      this.clearWidgets(); this.mode = 'confirm-remove'
      this.widgets.push(text(80, 150, 320, 50, '删除手表上的这本书？', 24, ACCENT))
      this.addButton(108, 220, 264, 52, '确认删除', () => {
        try { deleteBook(this.books[index]) }
        catch (error) {
          const detail = receiveErrorText(error)
          console.log('WatchReader Delete: ' + detail)
          this.showImportedActions(index, detail.slice(0, 42))
          return
        }
        this.books = readShelf()
        this.bookIndex = undefined
        this.shelfPage = Math.min(this.shelfPage, Math.floor((this.books.length - 1) / ROWS_PER_VIEW))
        this.showShelf()
      })
      this.addButton(108, 284, 264, 52, '取消', () => this.showImportedActions(index))
    })
    this.addButton(145, 360, 190, 48, this.inArchive ? '返回归档' : '返回书库', () => this.showShelf())
  },

  showReceive() {
    if (this.receiving) return
    this.clearWidgets()
    this.mode = 'receiving'
    this.widgets.push(text(80, 82, 320, 42, '从手机接收', 28, ACCENT))
    this.widgets.push(text(186, 128, 108, 24, '0.1.31', 15, MUTED))
    this.receiveText = text(64, 152, 352, 118, '在手机扫码配对或准备好书后，点开始接收', 22, TEXT,
      hmUI.align.CENTER_H, hmUI.text_style.WRAP)
    this.widgets.push(this.receiveText)
    // Start and cancellation update text only, so the native button can remain in place.
    this.widgets.push(button(118, 276, 244, 46, '开始接收', () => this.startReceive(), true))
    this.widgets.push(button(94, 334, 140, 46, '扫码配对', () => {
      if (!this.receiving) this.runAfterTap(() => this.showPairQr())
    }))
    this.widgets.push(button(246, 334, 140, 46, '返回书库', () => {
      if (this.receiving) this.goBack()
      else this.runAfterTap(() => this.goBack())
    }))
  },

  showPairQr(regenerate = false) {
    if (this.receiving) return
    const pair = regenerate ? regeneratePair() : loadPair()
    const runs = qrHorizontalRuns(encodeQrV1M(formatPairPayload(pair)))
    this.clearWidgets()
    this.mode = 'pair-qr'
    this.widgets.push(text(110, 42 - extra, 260, 36, '扫码配对', 24, ACCENT))
    // Draw whole, square QR modules with a four-module white border.
    const modulePx = Math.floor(scale(square ? 290 : 250) / 29)
    const quiet = 4 * modulePx, bgSize = 29 * modulePx
    const bgX = Math.floor((screen.width - bgSize) / 2)
    const bgY = inset + scale(207) - Math.floor(bgSize / 2)
    this.widgets.push(hmUI.createWidget(hmUI.widget.FILL_RECT, {
      x: bgX, y: bgY, w: bgSize, h: bgSize, radius: scale(12), color: 0xffffff
    }))
    for (const run of runs) {
      this.widgets.push(hmUI.createWidget(hmUI.widget.FILL_RECT, {
        x: bgX + quiet + run.col * modulePx,
        y: bgY + quiet + run.row * modulePx,
        w: run.len * modulePx,
        h: modulePx,
        color: 0x000000
      }))
    }
    this.widgets.push(text(70, 338 + extra, 340, 30, formatPairCode(pair), 20, TEXT))
    this.addButton(100, 376 + extra, 132, 46, '换新码', () => this.showPairQr(true))
    this.addButton(248, 376 + extra, 132, 46, '返回', () => this.showReceive(), true)
  },

  startReceive() {
    if (this.receiving) return
    const attempt = {}
    this.receiving = attempt
    setText(this.receiveText, '正在等待蓝牙握手…')
    const active = () => !this.destroyed && this.receiving === attempt
    let stage = 'Zepp 请求'
    let useTimer = false
    const pair = loadSavedPair()
    const fail = error => {
      if (!active()) return
      const message = receiveErrorText(error)
      const stack = error && error.stack
      console.log('WatchReader Receive: ' + stage + '：' + message)
      if (typeof stack === 'string' && stack) console.log(stack)
      this.finishReceive(attempt, stage + '：' + message)
    }
    try {
      const bridge = bookBridge()
      try { startDeviceTimers(); useTimer = true }
      catch (error) { console.log('WatchReader Receive: optional timer: ' + receiveErrorText(error)) }
      bridge.request(pair ? { method: 'RN_PING', pair } : { method: 'RN_PING' }, {
        useTimer,
        onSend: () => {
          if (active()) setText(this.receiveText, useTimer ? '蓝牙已连接，正在等待 Zepp 回应…' : '正在等待 Zepp 回应，可点返回取消')
        },
        responseTimeoutMessage: 'Zepp 伴生服务未回应，请打开手机 Zepp 后重试'
      }, (error, result) => {
        if (!active()) return
        if (error) { fail(error); return }
        if (!result || result.ready !== true) {
          fail(result && result.error || 'Zepp 伴生服务版本不匹配，请重新安装手表应用')
          return
        }
        stage = '传书'
        setText(this.receiveText, 'Zepp 已连接，正在读取传书地址…')
        const request = (payload, complete, opts) => bridge.request(payload, {
          useTimer,
          dataType: opts && opts.dataType,
          timeout: opts && opts.timeout,
          responseTimeoutMessage: '读取手机传书地址超时，请保持 Reader Next 传书页打开'
        }, complete)
        const beginBookReceive = (deletedCount, deletedIds) => {
          if (!active()) return
          if (deletedCount > 0) setText(this.receiveText, '已删 ' + deletedCount + ' 本，正在接收…')
          receiveBook(request, active, percent => setText(this.receiveText, '正在接收 ' + percent + '%'), (failure, title) => {
            if (!active()) return
            if (failure) { fail(failure); return }
            this.books = readShelf()
            if (title) this.shelfPage = Math.floor((this.books.length - 1) / ROWS_PER_VIEW)
            this.finishReceive(attempt, title ? '已接收：' + title : deletedCount ? '已删除 ' + deletedCount + ' 本' : '已取消')
          }, { binary: result.binary === true, beforeUpdate: importedProgress, deletedIds })
        }
        if (result.sync !== true) {
          beginBookReceive(0)
          return
        }
        const currentImported = importedBooks()
        const summary = currentImported.map(item => ({
          bookId: item.bookId || '',
          title: item.title || '',
          size: item.size || 0,
          transferId: item.transferId || ''
        }))
        const syncPayload = pair
          ? { method: 'RN_SYNC_BOOKS', pair, books: summary }
          : { method: 'RN_SYNC_BOOKS', books: summary }
        request(syncPayload, (syncError, syncResult) => {
          if (!active()) return
          if (syncError) {
            console.log('WatchReader Receive: book-list sync did not reply; continuing with metadata')
            beginBookReceive(0)
            return
          }
          if (!syncResult || syncResult.unsupported || syncResult.ok !== true) {
            beginBookReceive(0)
            return
          }
          let deletedCount = 0
          if (Array.isArray(syncResult.deleteBookIds) && syncResult.deleteBookIds.length > 0) {
            const targets = new Set(syncResult.deleteBookIds)
            for (const item of currentImported) {
              if ((item.bookId && targets.has(item.bookId)) || (item.transferId && targets.has(item.transferId))) {
                try { deleteBook(item); deletedCount++ } catch (error) {
                  this.books = readShelf()
                  fail(error)
                  return
                }
              }
            }
            if (deletedCount > 0) {
              this.books = readShelf()
              this.shelfPage = Math.min(this.shelfPage, Math.max(0, Math.floor((this.books.length - 1) / ROWS_PER_VIEW)))
            }
          }
          if (syncResult.hasBook === false) {
            this.finishReceive(attempt, deletedCount > 0 ? '已同步书单，删除 ' + deletedCount + ' 本' : '已同步书单，暂无待传新书')
            return
          }
          beginBookReceive(deletedCount, syncResult.deleteBookIds)
        }, { timeout: 4000 })
      })
    } catch (error) { fail(error) }
  },

  finishReceive(attempt, status) {
    if (this.receiving !== attempt) return
    this.receiving = null
    cancelBookRequest()
    if (!this.destroyed) setText(this.receiveText, status.slice(0, 100))
  },

  showReader() {
    const lines = this.reader.visibleLines()
    const title = this.reader.chapterTitle
    const position = this.readerPosition()
    this.clearWidgets()
    this.resetCrown()
    this.mode = 'reader'
    this.addButton(125, 51 - extra, 108, 54, '书库', () => this.goBack())
    this.addButton(247, 51 - extra, 108, 54, '目录', () => this.openDirectory(), true)
    const titleMargin = square ? 18 : 90
    this.title = text(titleMargin, 106 - extra, SIZE - 2 * titleMargin, 22, title, 20, ACCENT)
    this.widgets.push(this.title)
    this.renderedLines = lineWidths.map((_, row) => lines[row] || ' ')
    this.body = lineWidths.map((width, row) => {
      const widget = text((SIZE - width) / 2, BODY_TOP + row * LINE_HEIGHT, width, LINE_HEIGHT,
        this.renderedLines[row], BODY_SIZE, TEXT, hmUI.align.LEFT)
      this.widgets.push(widget)
      return widget
    })
    this.position = text(168, 382 + extra, 144, 48, position, 18, MUTED)
    this.widgets.push(this.position)
    this.renderedTitle = title
    this.renderedPosition = position
    this.addButton(100, 383 + extra, 62, 48, '‹', () => this.navigate(-1))
    this.addButton(318, 383 + extra, 62, 48, '›', () => this.navigate(1))
  },

  renderReader() {
    const { reader } = this
    const lines = reader.visibleLines()
    const title = reader.chapterTitle
    if (title !== this.renderedTitle) setText(this.title, title)
    this.renderedTitle = title
    this.body.forEach((widget, row) => {
      const value = lines[row] || ' '
      if (value !== this.renderedLines[row]) setText(widget, value)
      this.renderedLines[row] = value
    })
    const position = this.readerPosition()
    if (position !== this.renderedPosition) setText(this.position, position)
    this.renderedPosition = position
  },

  readerPosition() {
    const { reader } = this
    const percent = Math.floor(reader.offset * 100 / reader.length)
    return (reader.page + 1) + ' 页  ' + percent + '%'
  },

  showDirectory() {
    try {
      this.showList('directory', '目录', this.reader.chapters, this.directoryPage, index => {
        try {
          this.reader.jump(index)
          this.showReader()
          this.pendingProgressPages++
          if (!this.books[this.bookIndex].transferId) this.saveProgress()
        } catch (error) { this.showOpenError(this.bookIndex, '跳转章节', error) }
      }, this.reader.chapter)
    } catch (error) { this.showOpenError(this.bookIndex, '读取目录', error) }
  },

  showList(mode, title, items, page, select, current) {
    this.clearWidgets()
    if (this.mode !== mode) this.resetCrown()
    this.mode = mode
    const first = page * ROWS_PER_VIEW
    this.widgets.push(text(110, 62 - extra, 260, 42, title, 30, ACCENT))
    items.slice(first, first + ROWS_PER_VIEW).forEach((item, row) => {
      const index = first + row
      const y = 117 - extra + row * 62
      const width = lineWidth(y, 54)
      this.addButton((SIZE - width) / 2, y, width, 54,
        fitLabel(item.title, width - 24), () => select(index), index === current)
    })
    const pages = Math.ceil(items.length / ROWS_PER_VIEW)
    const bottom = 368 + extra
    if (mode === 'directory') this.addButton(165, bottom, 150, 48, '返回阅读', () => this.goBack())
    if (mode === 'archive') {
      if (!items.length) this.widgets.push(text(60, 200, 360, 52, '暂无归档书籍', 24, MUTED))
      this.addButton(165, bottom, 150, 48, '返回书库', () => this.showShelf(false))
    }
    if (mode === 'shelf') {
      this.addButton(142, bottom, 94, 48, '归档', () => this.showShelf(true))
      this.addButton(244, bottom, 94, 48, '接收', () => this.showReceive(), true)
    }
    if (pages > 1) {
      if (page > 0) this.addButton(82, bottom, 54, 48, '‹', () => this.navigate(-1))
      if (page + 1 < pages) this.addButton(344, bottom, 54, 48, '›', () => this.navigate(1))
    }
  },

  navigate(direction) {
    if (this.mode !== 'shelf' && this.mode !== 'archive' && this.mode !== 'directory' && this.mode !== 'reader') return
    if (this.mode !== 'reader') {
      const shelf = this.mode === 'shelf' || this.mode === 'archive'
      const items = shelf ? this.listBooks : this.reader.chapters
      const next = (shelf ? this.shelfPage : this.directoryPage) + direction
      if (next < 0 || next * ROWS_PER_VIEW >= items.length) return
      if (shelf) {
        this.shelfPage = next
        this.showShelf()
      } else {
        this.directoryPage = next
        this.showDirectory()
      }
      return
    }
    const chapter = this.reader.chapter
    try {
      if (this.reader.turn(direction)) {
        this.renderReader()
        this.pendingProgressPages++
        if (!this.books[this.bookIndex].transferId &&
            (chapter !== this.reader.chapter || this.pendingProgressPages >= 5 || Date.now() - this.lastProgressSave >= 1500)) this.saveProgress()
      }
    } catch (error) { this.showOpenError(this.bookIndex, '翻页', error) }
  },

  saveProgress() {
    if (!this.progress || !this.reader || !this.pendingProgressPages) return
    if (!this.progress.save(this.reader.offset)) { console.log('WatchReader: 进度保存失败'); return }
    this.pendingProgressPages = 0
    this.lastProgressSave = Date.now()
  },

  onDestroy() {
    this.destroyed = true
    if (this.receiving) this.finishReceive(this.receiving, '已取消')
    if (this.tapTimer != null) {
      this.tapTimer()
      this.tapTimer = null
    }
    if (this.listening) {
      if (this.hasCrown && typeof hmApp.unregisterSpinEvent === 'function') hmApp.unregisterSpinEvent()
      hmApp.unregisterGestureEvent()
      this.saveProgress()
    }
  }
})
