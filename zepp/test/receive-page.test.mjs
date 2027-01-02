import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { SourceTextModule, createContext } from 'node:vm'
import { fileSystem } from './filesystem.mjs'
import { CHUNK_BYTES, hashBytes } from '../lib/imported-books.js'
import { LARGE_CHUNK_BYTES } from '../lib/transfer-limits.js'
import { encodeChapterIndex } from '../lib/chapter-index.js'
import { openProgress } from '../lib/storage.js'
import { bookFingerprint } from '../lib/reader.js'
import { partProgressLength, legacyPartOffset } from '../lib/part-reader.js'

async function load(context, entry) {
  const modules = new Map()
  function get(url) {
    if (!url.pathname.endsWith('.js')) url.pathname += '.js'
    if (!modules.has(url.href)) {
      const source = readFileSync(url, 'utf8')
      if (context.timer) assert.doesNotMatch(source, /\basync\s+(?:function|\w+|\()/)
      modules.set(url.href, new SourceTextModule(source, { context, identifier: url.href }))
    }
    return modules.get(url.href)
  }
  const module = get(new URL(entry, import.meta.url))
  await module.link((specifier, parent) => get(new URL(specifier, parent.identifier)))
  await module.evaluate()
}

function fixture(book, { screen, touchOnly = false, stalledNativeTimers = false, rejectReceiveTimer = false, opaqueTimerHandles = false, partialBuffer = false, stallSync = false, deleteBookIds = [] } = {}) {
  const { fs, files, handles } = fileSystem()
  const widgets = new Map()
  const timers = new Map()
  const logs = { debug() {}, error() {}, warn() {} }
  let clock = 0, nextTimer = 0, peakTimers = 0
  let inTimerCallback = false, rejectedTimers = 0
  let widgetInCallback, readFrame, onPhoneMessage, app, page, side, spin, gesture
  let handshakes = 0, disconnects = 0, registered = false, launching = false
  let handshakeAfter = Infinity, reply = false, stallFetch = false, incompatibleFrame = false
  const device = createContext({
    Promise: undefined,
    Date: class extends Date { static now() { return clock } },
    ...(stalledNativeTimers ? { setTimeout: {}, setImmediate: {}, clearTimeout: {} } : {}),
    DeviceRuntimeCore: {
      Buffer: partialBuffer ? { from: Buffer.from, alloc: Buffer.alloc, concat: Buffer.concat } : Buffer,
      HmLogger: { getLogger: () => logs }
    },
    App(options) { app = options },
    getApp: () => ({ _options: app }),
    Page(options) { page = options },
    ...(screen ? { hmSetting: { getDeviceInfo: () => screen } } : {}),
    hmApp: {
      packageInfo: () => ({ appId: 1320313 }),
      gesture: { LEFT: 1, RIGHT: 2, UP: 3, DOWN: 4 },
      registerGestureEvent(callback) { gesture = callback }, unregisterGestureEvent() {},
      ...(touchOnly ? {} : { registerSpinEvent(callback) { spin = callback }, unregisterSpinEvent() {} })
    },
    hmFS: fs,
    hmUI: {
      widget: { TEXT: 'text', BUTTON: 'button', FILL_RECT: 'rect' }, align: {}, text_style: {}, prop: {},
      getTextLayout() { throw new Error('opening must not invoke native measurement') },
      createWidget(type, options) {
        const widget = Object.freeze({ setProperty(_, changes) { assert.ok(widgets.has(widget)); Object.assign(options, changes) } })
        widgets.set(widget, { type, options })
        return widget
      },
      deleteWidget(widget) {
        assert.notEqual(widget, widgetInCallback, 'deleted a button in its own native callback')
        assert.ok(widgets.delete(widget))
      }
    },
    timer: {
      createTimer(delay, repeat, callback, param) {
        assert.ok(delay >= 20 && repeat > 0 && repeat <= 60000, 'unsafe timer period')
        assert.notEqual(typeof param, 'object', 'timer param must be primitive to avoid retail js_StopTimer UAF')
        if (rejectReceiveTimer && delay === repeat) throw new TypeError('toPrimitive')
        if (inTimerCallback || timers.size > 0 || delay > 1000) {
          rejectedTimers++
          return -1
        }
        const id = opaqueTimerHandles ? {
          [Symbol.toPrimitive]() { throw new TypeError('toPrimitive') }
        } : nextTimer++
        timers.set(id, { at: clock + delay, repeat, callback })
        peakTimers = Math.max(peakTimers, timers.size)
        return id
      },
      stopTimer(id) { assert.ok(timers.delete(id), 'invalid timer handle') }
    },
    hmBle: {
      createConnect(callback) { assert.ok(launching); assert.equal(registered, false); registered = true; readFrame = callback },
      disConnect() { assert.ok(registered); registered = false; disconnects++ },
      send(data, length) {
        assert.ok(registered)
        const frame = Buffer.from(data, 0, length)
        const type = frame.readUInt16LE(2)
        if (type === 1) {
          handshakes++
          if (handshakes >= handshakeAfter) {
            const shake = Buffer.from(frame)
            shake.writeUInt16LE(incompatibleFrame ? 0 : 71, 6)
            readFrame(0, shake, 0)
          }
        } else if (type === 4 && reply) {
          onPhoneMessage(data.slice(16, length))
        }
        // Zepp OS documents send() as void.
      }
    }
  })
  const phone = createContext({
    Buffer, Logger: { getLogger: () => logs },
    AppSideService(options) { side = options },
    settings: { settingsStorage: { getItem: () => book ? 'http://127.0.0.1:49152/rn-zepp/' + 'a'.repeat(32) : '' } },
    fetch: url => {
      if (stallFetch) return new Promise(() => {})
      if (typeof url === 'object' && new URL(url.url).pathname.endsWith('/watch-books')) {
        return stallSync ? new Promise(() => {}) : { body: { ok: true, hasBook: Boolean(book), deleteBookIds } }
      }
      const [, verb, id, offsetText, hashText] = new URL(url).pathname.split('/').slice(2)
      if (verb === 'meta') return { body: book.meta }
      assert.equal(id, book.meta.id)
      if (verb === 'done' || verb === 'already') return { body: { ok: true } }
      const offset = Number(offsetText)
      if (verb === 'prefix') {
        const match = hashBytes(book.bytes.subarray(0, offset)) === Number(hashText)
        return { body: match ? { match, offset } : { match } }
      }
      if (verb === 'batch') {
        return { body: { offset, b64: book.bytes.subarray(offset, offset + 65536).toString('base64') } }
      }
      if (verb === 'indexbatch') {
        return { body: { offset, b64: book.indexBytes.subarray(offset, offset + 65536).toString('base64') } }
      }
      if (verb === 'index' || verb === 'index2') {
        const size = verb === 'index2' ? LARGE_CHUNK_BYTES : CHUNK_BYTES
        return { body: { offset, hex: book.indexBytes.subarray(offset, offset + size).toString('hex') } }
      }
      assert.ok(verb === 'chunk' || verb === 'chunk2')
      const size = verb === 'chunk2' ? LARGE_CHUNK_BYTES : CHUNK_BYTES
      return { body: { offset, hex: book.bytes.subarray(offset, offset + size).toString('hex') } }
    },
    messaging: { peerSocket: {
      addListener(_, callback) { onPhoneMessage = callback },
      send(payload) {
        const frame = Buffer.alloc(payload.byteLength + 16)
        frame[0] = 1
        frame[1] = 1
        frame.writeUInt16LE(4, 2)
        frame.writeUInt16LE(71, 6)
        frame.set(new Uint8Array(payload), 16)
        readFrame(0, frame.buffer, frame.length)
      }
    } }
  })

  async function pump(ms) {
    const end = clock + ms
    while (true) {
      await new Promise(setImmediate)
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > end) break
      clock = next[1].at
      next[1].at += next[1].repeat
      inTimerCallback = true
      try { next[1].callback() } finally { inTimerCallback = false }
    }
    clock = end
  }
  function press(label) {
    const [widget, entry] = [...widgets].find(([, item]) => item.type === 'button' && item.options.text === label)
    widgetInCallback = widget
    try { entry.options.click_func() } finally { widgetInCallback = undefined }
  }
  return {
    async boot() {
      await load(device, '../app.js')
      await load(device, '../page/reader.js')
      // Also run the BLE fixture against the actual companion extracted from a built ZAB.
      const bundle = process.env.WATCHREADER_TEST_COMPANION
      await load(phone, bundle ? pathToFileURL(bundle).href : '../app-side/index.js')
      side.onInit()
      launching = true
      app.onCreate()
      launching = false
      page.build()
    },
    enableHandshake(after = 1) { handshakeAfter = handshakes + after },
    useIncompatibleFrame() { incompatibleFrame = true },
    enableReplies() { reply = true },
    stallFetch() { stallFetch = true },
    destroy() { page.onDestroy(); app.onDestroy() },
    files,
    fs,
    handles,
    spin: degree => spin(0, degree),
    swipe: direction => gesture(device.hmApp.gesture[direction]),
    widgets: () => [...widgets.values()],
    state: () => page,
    stats: () => ({ handshakes, disconnects, timers: timers.size, peakTimers, rejectedTimers }),
    shown: () => [...widgets.values()].map(item => item.options.text).join('\n'),
    pump, press
  }
}

for (const [width, height] of [[480,480], [466,466], [454,454], [416,416], [360,360],
                               [432,514], [390,450], [336,384], [320,380]]) {
  test(`touch navigation, pagination and QR layout at ${width}x${height}`, async () => {
    const watch = fixture(undefined, { screen: { width, height }, touchOnly: true })
    function checkScreen() {
      const boxes = []
      for (const { type, options: box } of watch.widgets()) {
        const { x, y, w, h } = box
        assert.ok([x, y, w, h].every(Number.isInteger))
        assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height)
        if (type === 'rect' && box.color === 0) continue
        for (const b of boxes) {
          assert.ok(x >= b.x + b.w || b.x >= x + w || y >= b.y + b.h || b.y >= y + h,
            'overlap in ' + watch.state().mode + ': ' + box.text + ' / ' + b.text)
        }
        boxes.push(box)
      }
    }
    await watch.boot()
    const state = watch.state()
    const title = state.books[0].title
    state.books = [state.books[0], ...Array.from({ length: 7 }, (_, n) => ({ title: '书' + n }))]
    state.showShelf()
    checkScreen()
    assert.equal(watch.widgets().filter(e => e.type === 'button').length, (height > width ? 5 : 4) + 3)
    await tap(watch, '›')
    checkScreen()
    await tap(watch, '‹', title)
    checkScreen()
    assert.equal(state.mode, 'reader')
    assert.equal(state.body.length, height > width ? 9 : 7)
    const lines = watch.widgets().filter(e => e.type === 'text' && e.options.text_size === Math.round(28 * width / 480))
    assert.deepEqual(lines.map(e => e.options.w * 10), [...state.reader.widths])
    for (const { options: { x, y, w, h } } of lines) {
      if (width === height) {
        const dx = Math.max(width / 2 - x, x + w - width / 2)
        const dy = Math.max(height / 2 - y, y + h - height / 2)
        assert.ok(dx * dx + dy * dy < width * width / 4)
      }
    }
    watch.swipe('UP')
    assert.ok(state.reader.offset > 0)
    await tap(watch, '‹', '目录')
    checkScreen()
    await tap(watch, '返回阅读', '书库', '接收')
    checkScreen()
    const config = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8'))
    assert.ok(watch.shown().split('\n').includes(config.app.version.name))
    await tap(watch, '扫码配对')
    checkScreen()
    const [bg, ...runs] = watch.widgets().filter(e => e.type === 'rect').map(e => e.options)
    assert.ok(runs.length > 0)
    const unit = runs[0].h
    assert.equal(bg.w, 29 * unit)
    assert.equal(bg.h, bg.w)
    for (const run of runs) {
      assert.equal(run.h, unit)
      assert.equal(run.w % unit, 0)
      assert.ok(run.x >= bg.x + 4 * unit && run.x + run.w <= bg.x + 25 * unit)
      assert.ok(run.y >= bg.y + 4 * unit && run.y + run.h <= bg.y + 25 * unit)
    }
    watch.destroy()
  })
}

test('BLE registers at app startup and remains open across timeout, cancellation and retry', async () => {
  const watch = fixture()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  assert.match(watch.shown(), /开始接收/)
  assert.equal(watch.stats().handshakes, 1)

  watch.press('开始接收')
  await watch.pump(11000)
  assert.match(watch.shown(), /蓝牙握手超时（无蓝牙回调）/)
  assert.deepEqual(watch.stats(), { handshakes: 3, disconnects: 0, timers: 0, peakTimers: 1, rejectedTimers: 0 })

  watch.press('开始接收')
  await watch.pump(100)
  watch.press('返回书库')
  await watch.pump(300)
  assert.match(watch.shown(), /已取消/)
  assert.equal(watch.stats().timers, 0)

  watch.enableHandshake(2)
  watch.enableReplies()
  watch.press('开始接收')
  await watch.pump(4300)
  assert.match(watch.shown(), /粘贴传书地址/)
  assert.equal(watch.stats().disconnects, 0)
  assert.equal(watch.stats().timers, 0)
  watch.press('返回书库')
  await watch.pump(100)
  assert.match(watch.shown(), /^书库/)
  watch.destroy()
  assert.equal(watch.stats().disconnects, 1)
})

test('the receive button sends and cancels requests when the native transfer timer throws', async () => {
  const watch = fixture(undefined, { rejectReceiveTimer: true })
  watch.enableHandshake()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(100)
  assert.match(watch.shown(), /正在等待 Zepp 回应/)
  watch.press('返回书库')
  assert.match(watch.shown(), /已取消/)
  watch.enableReplies()
  watch.press('开始接收')
  await watch.pump(100)
  assert.match(watch.shown(), /粘贴传书地址/)
  watch.press('返回书库')
  await watch.pump(100)
  assert.match(watch.shown(), /^书库/)
  watch.destroy()
})

test('JSON requests after handshake work without callable platform timers or Buffer.isBuffer', async () => {
  const watch = fixture(undefined, { stalledNativeTimers: true, partialBuffer: true })
  watch.enableHandshake()
  watch.enableReplies()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(1000)
  assert.match(watch.shown(), /粘贴传书地址/)
  assert.equal(watch.stats().timers, 0)
})

test('native timer handles that cannot be converted to text are retained and stopped by identity', async () => {
  const watch = fixture(undefined, { opaqueTimerHandles: true })
  watch.enableHandshake()
  watch.enableReplies()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(1000)
  assert.match(watch.shown(), /粘贴传书地址/)
  assert.equal(watch.stats().timers, 0)
  watch.destroy()
})

test('a native callback without a usable handshake is distinguished from no callback', async () => {
  const watch = fixture()
  watch.enableHandshake()
  watch.useIncompatibleFrame()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(11000)
  assert.match(watch.shown(), /蓝牙握手超时（收到回调）/)
  watch.destroy()
})

test('a silent Zepp service and a stalled Reader Next fetch have distinct messages', async () => {
  const watch = fixture({ meta: {}, bytes: Buffer.alloc(0) })
  watch.enableHandshake()
  await watch.boot()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(200)
  assert.match(watch.shown(), /正在等待 Zepp 回应/)
  await watch.pump(11000)
  assert.match(watch.shown(), /Zepp 伴生服务未回应/)

  watch.enableReplies()
  watch.stallFetch()
  watch.press('开始接收')
  await watch.pump(400)
  assert.match(watch.shown(), /正在读取传书地址/)
  await watch.pump(15000)
  assert.match(watch.shown(), /读取手机传书地址超时/)
  assert.equal(watch.stats().timers, 0)
})

test('stalled optional book-list sync does not prevent the selected book from transferring', async () => {
  const bytes = Buffer.from('第一章\n传书测试', 'utf8')
  const watch = fixture({
    bytes,
    meta: { id: '2'.repeat(32), title: '测试书', size: bytes.length, hash: hashBytes(bytes), chunkSize: CHUNK_BYTES }
  }, { stallSync: true })
  watch.enableHandshake()
  await watch.boot()
  watch.enableReplies()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(5000)
  assert.match(watch.shown(), /已接收：测试书/)
  assert.deepEqual(watch.files.get('rn-book-0.txt'), bytes)
  assert.equal(watch.stats().timers, 0)
})

test('the companion delivers a book and its precomputed chapter index over binary LZ4 even without native transfer timers', async () => {
  const text = '第一章 传输测试\n' + '中'.repeat(250000) + '\n第二章 结尾\n完'
  const bytes = Buffer.from(text, 'utf8')
  const hash = hashBytes(bytes)
  const indexBytes = Buffer.from(encodeChapterIndex(bytes, hash))
  const indexHash = hashBytes(indexBytes)
  const watch = fixture({
    bytes,
    indexBytes,
    meta: { id: '1'.repeat(32), title: '测试书', size: bytes.length, hash, chunkSize: LARGE_CHUNK_BYTES, batchSize: 65536, indexSize: indexBytes.length, indexHash }
  }, { rejectReceiveTimer: true })
  watch.enableHandshake()
  await watch.boot()
  watch.enableReplies()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(45000)
  assert.match(watch.shown(), /已接收：测试书/)
  assert.deepEqual(watch.files.get('rn-book-0.txt'), bytes)
  assert.deepEqual(watch.files.get('rn-book-0-chapters.bin'), indexBytes)
  assert.equal(watch.stats().timers, 0)
  assert.equal(watch.stats().peakTimers, 1)
  assert.equal(watch.stats().rejectedTimers, 0)
  assert.equal(watch.handles.size, 0)
  watch.press('返回书库')
  await watch.pump(100)
  assert.match(watch.shown(), /测试书/)
  watch.press('测试书')
  await watch.pump(30)
  watch.press('阅读')
  await watch.pump(30)
  assert.equal(watch.state().mode, 'reader')
  assert.match(watch.shown(), /第一章 传输测试/)
  watch.press('目录')
  await watch.pump(30)
  assert.match(watch.shown(), /第一章 传输测试[\s\S]*第二章 结尾/)
})

function seedReader(watch, { withIndex = true } = {}) {
  const bytes = Buffer.from('第一章 表冠测试\n' + '正文中文📚没有丢字。\n'.repeat(14000) + '第二章 结束\n末尾')
  const hash = hashBytes(bytes)
  const meta = { id: '1'.repeat(32), title: '长书测试', size: bytes.length, hash }
  watch.files.set('rn-book-0.txt', bytes)
  watch.files.set('rn-book-0.json', Buffer.from(JSON.stringify(meta)))
  if (withIndex) watch.files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(bytes, hash)))
  return { ...meta, slot: 0 }
}

async function openSeeded(watch) {
  await watch.boot()
  watch.press('长书测试')
  await watch.pump(30)
  watch.press('阅读')
  await watch.pump(30)
}

for (const [width, height] of [[466,466], [432,514], [416,416], [320,380], [390,450]]) {
  test(`imported book crosses read windows and resumes on a touch-only ${width}x${height} watch`, async () => {
    const options = { screen: { width, height }, touchOnly: true }
    const watch = fixture(undefined, options)
    seedReader(watch)
    await openSeeded(watch)
    const reader = watch.state().reader
    for (let i = 0; i < 25; i++) {
      const previous = reader.offset
      watch.swipe('UP')
      assert.ok(reader.offset > previous)
    }
    const offset = reader.offset
    const lines = [...reader.visibleLines()]
    assert.ok(offset > 1024)
    watch.swipe('DOWN')
    assert.ok(reader.offset < offset)
    watch.swipe('UP')
    assert.equal(reader.offset, offset)
    watch.destroy()
    const next = fixture(undefined, options)
    for (const [path, bytes] of watch.files) next.files.set(path, bytes)
    await openSeeded(next)
    assert.equal(next.state().reader.offset, offset)
    assert.deepEqual([...next.state().reader.visibleLines()], lines)
    next.destroy()
  })
}

test('crown turns one page per 180 degrees on imported books without flash writes', async t => {
  const watch = fixture(undefined, { rejectReceiveTimer: true })
  seedReader(watch)
  await openSeeded(watch)
  let writes = 0
  const write = watch.fs.write
  watch.fs.write = (fd, ...args) => {
    if (watch.handles.get(fd).path.startsWith('progress-')) writes++
    return write(fd, ...args)
  }
  const offsets = []
  for (let i = 0; i < 50; i++) {
    const old = watch.state().reader.offset
    watch.spin(-180)
    assert.ok(watch.state().reader.offset > old, 'each 180-degree turn must update immediately')
    offsets.push(watch.state().reader.offset)
    await watch.pump(20)
  }
  assert.equal(writes, 0)
  assert.equal(watch.stats().timers, 0)
  watch.spin(180)
  assert.equal(watch.state().reader.offset, offsets.at(-2), 'direction reversal has no cooldown')
  const changed = watch.state().reader.offset
  watch.spin(-90)
  assert.equal(watch.state().reader.offset, changed, 'half a 180-degree step does not turn')
  await watch.pump(400)
  watch.spin(-90)
  assert.equal(watch.state().reader.offset, offsets.at(-1), 'accumulated 180-degree turn completes across 400ms pause')
  watch.spin(-180)
  watch.press('目录')
  await watch.pump(30)
  assert.match(watch.shown(), /第一章 表冠测试[\s\S]*第二章 结束/)
  assert.doesNotMatch(watch.shown(), /第 \d+ 段/)
  assert.equal(writes, 0, 'opening the directory must also remain read-only')
  watch.destroy()
  assert.equal(writes, 1, 'normal exit saves the pending position')
  t.diagnostic('50 page turns at 180 degrees: 50 immediate advances and no writes before normal exit.')
  assert.equal(watch.handles.size, 0)
})

test('opening an old long book migrates its position and clean exit resumes the last page', async () => {
  const watch = fixture()
  const book = seedReader(watch)
  globalThis.hmFS = watch.fs
  const key = bookFingerprint('received-' + book.id).toString(16)
  const legacy = 7 * (16 * 1024 + 4) + 198
  openProgress(book.hash, partProgressLength(book), key).save(legacy)
  const target = legacyPartOffset(book, legacy)
  await openSeeded(watch)
  assert.equal(watch.state().reader.chapterTitle, '第一章 表冠测试')
  assert.ok(watch.state().reader.offset <= target && target - watch.state().reader.offset < 450)
  watch.spin(-180)
  watch.spin(-180)
  const offset = watch.state().reader.offset
  const lines = [...watch.state().reader.visibleLines()]
  watch.destroy()
  assert.ok([...watch.files.keys()].some(path => path.includes('-bytes-')))
  const next = fixture()
  for (const [path, bytes] of watch.files) next.files.set(path, bytes)
  await openSeeded(next)
  assert.equal(next.state().reader.offset, offset)
  assert.deepEqual([...next.state().reader.visibleLines()], lines)
  next.destroy()
})

test('opening a 4 MiB TXT opens instantaneously with zero scanning both with and without an index', async () => {
  const watch = fixture(undefined, { opaqueTimerHandles: true })
  const content = Buffer.alloc(4 * 1024 * 1024, 'x')
  Buffer.from('第一章 长书\n').copy(content)
  const hash = hashBytes(content)
  const meta = { id: '1'.repeat(32), title: '长书测试', size: content.length, hash }
  watch.files.set('rn-book-0.txt', content)
  watch.files.set('rn-book-0.json', Buffer.from(JSON.stringify(meta)))
  watch.files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(content, hash)))
  const read = watch.fs.read
  let textBytes = 0
  watch.fs.read = (fd, buffer, start, length) => {
    if (watch.handles.get(fd).path === 'rn-book-0.txt') {
      assert.ok(length <= 1028)
      textBytes += length
    }
    return read(fd, buffer, start, length)
  }
  watch.fs.write = () => assert.fail('opening a book must not write to flash')
  await openSeeded(watch)
  assert.equal(watch.state().mode, 'reader')
  assert.match(watch.shown(), /第一章 长书/)
  assert.ok(textBytes > 0 && textBytes < 1300, 'open reads only the title and first window')
  assert.equal(watch.stats().timers, 0)
  await watch.pump(600000)
  assert.equal(watch.stats().timers, 0)
  watch.destroy()
  assert.equal(watch.handles.size, 0)

  // Same 4 MiB book without chapters.bin opens instantaneously in segment mode without scanning.
  const noIndex = fixture(undefined, { opaqueTimerHandles: true })
  noIndex.files.set('rn-book-0.txt', content)
  noIndex.files.set('rn-book-0.json', Buffer.from(JSON.stringify(meta)))
  let noIndexTextBytes = 0
  const noIndexRead = noIndex.fs.read
  noIndex.fs.read = (fd, buffer, start, length) => {
    if (noIndex.handles.get(fd).path === 'rn-book-0.txt') noIndexTextBytes += length
    return noIndexRead(fd, buffer, start, length)
  }
  noIndex.fs.write = () => assert.fail('fallback open must not write to flash')
  await openSeeded(noIndex)
  assert.equal(noIndex.state().mode, 'reader')
  assert.match(noIndex.shown(), /第一章 长书/)
  assert.ok(noIndexTextBytes > 0 && noIndexTextBytes <= 16388)
  assert.equal(noIndex.stats().timers, 0)
  noIndex.destroy()
})

test('a corrupt mid-file packed chapter record gracefully falls back to segment mode on open', async () => {
  const watch = fixture()
  seedReader(watch)
  const index = Buffer.from(watch.files.get('rn-book-0-chapters.bin'))
  // Keep valid header + footer magic, corrupt first record to an out-of-range offset.
  index.writeUInt32LE(0xffffffff, 16)
  watch.files.set('rn-book-0-chapters.bin', index)
  await openSeeded(watch)
  assert.equal(watch.state().mode, 'reader')
  assert.equal(watch.state().reader.chapters.segments, true)
  assert.match(watch.shown(), /第一章 表冠测试/)
  watch.destroy()
})

test('short imported books keep old UTF-16 progress with bounded window reads', async () => {
  const watch = fixture()
  const content = '第一章 短书\n' + '章节正文📚。\n'.repeat(2600)
  const bytes = Buffer.from(content)
  const hash = hashBytes(bytes)
  const meta = { id: '1'.repeat(32), title: '长书测试', size: bytes.length, hash }
  watch.files.set('rn-book-0.txt', bytes)
  watch.files.set('rn-book-0.json', Buffer.from(JSON.stringify(meta)))
  watch.files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(bytes, hash)))
  globalThis.hmFS = watch.fs
  const key = bookFingerprint('received-' + meta.id).toString(16)
  const offset = content.indexOf('章节正文', 11000)
  const expected = Buffer.byteLength(content.slice(0, offset))
  openProgress(bookFingerprint(content), content.length, key).save(offset)
  const read = watch.fs.read
  watch.fs.read = (fd, buffer, start, length) => {
    assert.ok(length <= 8196)
    return read(fd, buffer, start, length)
  }
  await openSeeded(watch)
  assert.equal(watch.state().mode, 'reader')
  const restored = watch.state().reader.offset
  assert.ok(restored <= expected && expected - restored < 200)
  watch.destroy()
})

test('a failed TXT read while jumping chapters leaves the book available for retry', async () => {
  const watch = fixture()
  seedReader(watch)
  await openSeeded(watch)
  watch.press('目录')
  await watch.pump(30)
  const read = watch.fs.read
  watch.fs.read = (fd, ...args) => watch.handles.get(fd).path === 'rn-book-0.txt' ? -10 : read(fd, ...args)
  watch.press('第二章 结束')
  await watch.pump(30)
  assert.equal(watch.state().mode, 'imported-actions')
  assert.match(watch.shown(), /读取失败/)
  assert.equal(watch.handles.size, 0)
  watch.fs.read = read
  watch.press('阅读')
  await watch.pump(30)
  assert.equal(watch.state().mode, 'reader')
  watch.destroy()
})

test('deletion reports the filesystem code and keeps the book when TXT removal fails', async () => {
  const watch = fixture()
  seedReader(watch)
  await watch.boot()
  watch.press('长书测试')
  await watch.pump(30)
  const remove = watch.fs.remove
  watch.fs.remove = path => path === 'rn-book-0.txt' ? -10 : remove(path)
  watch.press('删除此书')
  await watch.pump(30)
  watch.press('确认删除')
  await watch.pump(30)
  assert.match(watch.shown(), /正文删除失败 \(-10\)/)
  assert.ok(watch.files.has('rn-book-0.txt') && watch.files.has('rn-book-0.json'))
  watch.fs.remove = remove
  watch.press('删除此书')
  await watch.pump(30)
  watch.press('确认删除')
  await watch.pump(30)
  assert.match(watch.shown(), /^书库/)
  assert.doesNotMatch(watch.shown(), /长书测试/)
  assert.equal(watch.files.has('rn-book-0.txt'), false)
  assert.equal(watch.files.has('rn-book-0.json'), false)
  assert.equal(watch.files.has('rn-book-0-chapters.bin'), false)
  watch.destroy()
})

test('receiving new chapters migrates the prior byte position before the transfer ID changes', async () => {
  const bookId = 'fanqie-0123456'
  const oldBytes = Buffer.from('第一章 旧章\n' + '旧正文。\n'.repeat(1200))
  const bytes = Buffer.concat([oldBytes, Buffer.from('第二章 续章\n新正文')])
  const hash = hashBytes(bytes)
  const indexBytes = Buffer.from(encodeChapterIndex(bytes, hash))
  const title = '连续更新'
  const meta = { id: '2'.repeat(32), bookId, title, size: bytes.length, hash,
    indexSize: indexBytes.length, indexHash: hashBytes(indexBytes), chunkSize: LARGE_CHUNK_BYTES }
  const watch = fixture({ bytes, indexBytes, meta })
  const old = { id: '1'.repeat(32), bookId, title, size: oldBytes.length, hash: hashBytes(oldBytes) }
  watch.files.set('rn-book-0.json', Buffer.from(JSON.stringify(old)))
  watch.files.set('rn-book-0.txt', oldBytes)
  globalThis.hmFS = watch.fs
  const oldKey = bookFingerprint('received-' + old.id).toString(16) + '-bytes'
  const offset = 4500
  assert.ok(openProgress(old.hash, old.size, oldKey).save(offset))
  watch.enableHandshake()
  await watch.boot()
  await tap(watch, title, '移入归档')
  watch.enableReplies()
  watch.press('接收')
  await watch.pump(100)
  watch.press('开始接收')
  await watch.pump(5000)
  assert.match(watch.shown(), /已接收：连续更新/)
  const fingerprint = bookFingerprint(bookId)
  assert.equal(openProgress(fingerprint, bytes.length, 'book-' + fingerprint.toString(16) + '-bytes').offset, offset)
  watch.press('返回书库')
  await watch.pump(30)
  assert.doesNotMatch(watch.shown(), /连续更新/)
  await tap(watch, '归档', title, '阅读')
  const reader = watch.state().reader
  assert.ok(reader.offset <= offset && offset - reader.offset < 250)
  assert.ok(reader.jump(1))
  assert.equal(reader.chapterTitle, '第二章 续章')
  watch.destroy()
})

async function tap(watch, ...labels) {
  for (const label of labels) {
    watch.press(label)
    await watch.pump(30)
  }
}

test('archive survives cold boot, opens the correct book and restores without deleting files', async () => {
  const first = fixture()
  seedReader(first)
  await first.boot()
  await tap(first, '长书测试', '移入归档')
  assert.doesNotMatch(first.shown(), /长书测试/)
  first.destroy()
  const watch = fixture()
  for (const [name, bytes] of first.files) watch.files.set(name, Buffer.from(bytes))
  await watch.boot()
  assert.doesNotMatch(watch.shown(), /长书测试/)
  await tap(watch, '归档', '长书测试', '阅读')
  assert.equal(watch.state().mode, 'reader')
  watch.state().goBack()
  assert.equal(watch.state().mode, 'archive')
  await tap(watch, '长书测试', '移回书库')
  assert.match(watch.shown(), /暂无归档/)
  watch.state().goBack()
  assert.match(watch.shown(), /长书测试/)
  assert.ok(watch.files.has('rn-book-0.txt'))
  watch.destroy()
})

test('removing an archived book tolerates a failing sidecar and clears the archive flag', async () => {
  const watch = fixture()
  seedReader(watch)
  await watch.boot()
  const remove = watch.fs.remove
  watch.fs.remove = path => path.endsWith('-chapters.bin') ? -10 : remove(path)
  await tap(watch, '长书测试', '移入归档', '归档', '长书测试', '删除此书', '确认删除')
  assert.match(watch.shown(), /暂无归档/)
  assert.equal(watch.files.has('rn-book-0.txt'), false)
  assert.equal(watch.files.has('rn-book-0.json'), false)
  watch.destroy()
  const next = fixture()
  for (const [name, bytes] of watch.files) next.files.set(name, Buffer.from(bytes))
  seedReader(next)
  await next.boot()
  assert.match(next.shown(), /长书测试/)
  next.destroy()
})

test('a deletion takes priority over re-offering the same book during sync', async () => {
  const book = {}
  const watch = fixture(book, { deleteBookIds: ['1'.repeat(32)] })
  book.meta = seedReader(watch)
  book.bytes = watch.files.get('rn-book-0.txt')
  watch.enableHandshake()
  await watch.boot()
  watch.enableReplies()
  await tap(watch, '接收', '开始接收')
  await watch.pump(5000)
  assert.match(watch.shown(), /已删除 1 本/)
  assert.equal(watch.files.has('rn-book-0.txt'), false)
  watch.destroy()
})

test('archive paging keeps full shelf indices and clamps after deleting its last row', async () => {
  const watch = fixture()
  const { size, hash } = seedReader(watch)
  for (let slot = 1; slot <= 5; slot++) {
    const meta = { id: String(slot + 1).repeat(32), title: '书籍' + slot, size, hash }
    watch.files.set('rn-book-' + slot + '.json', Buffer.from(JSON.stringify(meta)))
    watch.files.set('rn-book-' + slot + '.txt', watch.files.get('rn-book-0.txt'))
  }
  await watch.boot()
  for (let slot = 1; slot <= 5; slot++) await tap(watch, '书籍' + slot, '移入归档')
  await tap(watch, '归档', '›', '书籍5', '删除此书', '确认删除')
  assert.equal(watch.state().shelfPage, 0)
  assert.match(watch.shown(), /书籍1/)
  assert.equal(watch.files.has('rn-book-5.txt'), false)
  assert.ok(watch.files.has('rn-book-4.txt'))
  await tap(watch, '返回书库')
  assert.match(watch.shown(), /长书测试/)
  assert.doesNotMatch(watch.shown(), /书籍[1-5]/)
  watch.destroy()
})

test('archive storage failure is visible and never hides the book', async () => {
  const watch = fixture()
  seedReader(watch)
  await watch.boot()
  const open = watch.fs.open
  watch.fs.open = (path, flags) => path.startsWith('progress-archive-') ? -10 : open(path, flags)
  await tap(watch, '长书测试', '移入归档')
  assert.match(watch.shown(), /无法保存/)
  await tap(watch, '返回书库')
  assert.match(watch.shown(), /长书测试/)
  watch.destroy()
})
