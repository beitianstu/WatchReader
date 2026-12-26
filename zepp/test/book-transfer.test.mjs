import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRelay } from '../app-side/relay.js'
import {
  CHUNK_BYTES, MAX_BYTES, MAX_INDEX_BYTES, PART_BYTES, chapterIndexPath,
  hashBytes, importedBooks, openBookPart, openImported, receiveBook as receive, removeImported, validMeta
} from '../lib/imported-books.js'
import { LARGE_CHUNK_BYTES, BATCH_BYTES, BIN_BLOCK_BYTES, BIN_SINGLE_CHUNK_BYTES, BIN_FLAG_LZ4 } from '../lib/transfer-limits.js'
import { lz4Compress, lz4Decompress } from '../lib/lz4.js'
import { fileSystem } from './filesystem.mjs'
import { PartReader } from '../lib/part-reader.js'
import { encodeChapterIndex, loadChapterIndex } from '../lib/chapter-index.js'

function receiveBook(request, active, progress, options) {
  return new Promise((resolve, reject) => {
    receive((payload, complete, opts) => request(payload, opts).then(result => complete(null, result), complete),
      active, progress, (error, title) => error ? reject(error) : resolve(title), options)
  })
}

const address = 'http://127.0.0.1:49152/rn-zepp/' + 'a'.repeat(32)
const body = Buffer.from('第一章 起点\n' + '中文 📚'.repeat(400) + '\n第二章 终点\n完', 'utf8')
const hash = hashBytes(body)
const indexBytes = Buffer.from(encodeChapterIndex(body, hash))
const indexHash = hashBytes(indexBytes)

function relay(id, { bookId, checksum = hash, cutAt = -1, withIndex = false, indexChecksum = indexHash, cutIndexAt = -1, chunkSize } = {}) {
  const calls = []
  const request = createRelay(async url => {
    assert.ok(url.startsWith(address + '/'))
    const path = url.slice(address.length + 1)
    calls.push(path)
    if (path === 'meta') {
      const meta = { id, title: '测试书', size: body.length, hash: checksum }
      if (bookId !== undefined) meta.bookId = bookId
      if (chunkSize) meta.chunkSize = chunkSize
      if (withIndex) { meta.indexSize = indexBytes.length; meta.indexHash = indexChecksum }
      return { body: JSON.stringify(meta) }
    }
    if (path === `done/${id}` || path === `already/${id}`) return { body: { ok: true } }
    const [method, transferId, offsetText] = path.split('/')
    assert.equal(transferId, id)
    const offset = Number(offsetText)
    if (method === 'chunk' || method === 'chunk2') {
      const size = method === 'chunk2' ? LARGE_CHUNK_BYTES : CHUNK_BYTES
      const end = offset === cutAt ? offset + 1 : offset + size
      return { body: { offset, hex: body.subarray(offset, end).toString('hex') } }
    }
    assert.ok(method === 'index' || method === 'index2')
    const size = method === 'index2' ? LARGE_CHUNK_BYTES : CHUNK_BYTES
    const end = offset === cutIndexAt ? offset + 1 : offset + size
    return { body: { offset, hex: indexBytes.subarray(offset, end).toString('hex') } }
  }, () => address)
  return { calls, request }
}

test('receiver preserves UTF-8, supports legacy senders without index, and acknowledges repeated delivery', async () => {
  const { fs, files, handles } = fileSystem()
  globalThis.hmFS = fs
  const id = '1'.repeat(32)
  const first = relay(id)
  const progress = []
  assert.equal(await receiveBook(first.request, () => true, value => progress.push(value)), '测试书')
  assert.equal(progress.at(-1), 100)
  assert.equal(first.calls.at(-1), `done/${id}`)
  const [book] = importedBooks()
  assert.equal(openImported(book), body.toString('utf8'))
  assert.equal(files.has(chapterIndexPath(book.slot)), false)
  const duplicate = relay(id)
  await receiveBook(duplicate.request, () => true, () => assert.fail('duplicate rewrote the book'))
  assert.deepEqual(duplicate.calls, ['meta', `already/${id}`])
  assert.equal(importedBooks().length, 1)
  assert.equal(handles.size, 0)
  removeImported(book)
  assert.deepEqual(importedBooks(), [])
})

test('receiver downloads precomputed chapter index and backfills existing books without resending TXT', async () => {
  const { fs, files, handles } = fileSystem()
  globalThis.hmFS = fs
  const id = '1'.repeat(32)
  // First receive from an old sender (no index).
  await receiveBook(relay(id).request, () => true, () => {})
  assert.equal(files.has('rn-book-0-chapters.bin'), false)
  // Re-sending from a new sender backfills ONLY the compact index without re-downloading TXT.
  const backfill = relay(id, { bookId: 'fanqie-123456', withIndex: true, chunkSize: LARGE_CHUNK_BYTES })
  const backfillProgress = []
  assert.equal(await receiveBook(backfill.request, () => true, p => backfillProgress.push(p)), '测试书')
  assert.deepEqual(backfill.calls, ['meta', `index2/${id}/0`, `already/${id}`])
  assert.equal(importedBooks()[0].bookId, 'fanqie-123456')
  assert.equal(backfillProgress.at(-1), 100)
  assert.deepEqual(files.get('rn-book-0-chapters.bin'), indexBytes)
  // A third transfer sees valid packed index and skips both TXT and index.
  const repeat = relay(id, { withIndex: true, chunkSize: LARGE_CHUNK_BYTES })
  await receiveBook(repeat.request, () => true, () => assert.fail('already indexed book should not transfer again'))
  assert.deepEqual(repeat.calls, ['meta', `already/${id}`])

  // Fresh book with precomputed index downloads TXT then index then done.
  const id2 = '2'.repeat(32)
  const fresh = relay(id2, { withIndex: true, chunkSize: LARGE_CHUNK_BYTES })
  const freshProgress = []
  assert.equal(await receiveBook(fresh.request, () => true, p => freshProgress.push(p)), '测试书')
  assert.equal(freshProgress.at(-1), 100)
  assert.ok(fresh.calls.some(call => call.startsWith(`chunk2/${id2}/`)))
  assert.ok(fresh.calls.includes(`index2/${id2}/0`))
  assert.equal(fresh.calls.at(-1), `done/${id2}`)
  const book2 = importedBooks().find(book => book.transferId === id2)
  const reader = new PartReader(book2, Array(7).fill(14), line => line.length, loadChapterIndex(book2))
  assert.equal(reader.chapters.segments, false)
  assert.deepEqual(reader.chapters.slice(0, 4).map(c => c.title), ['第一章 起点', '第二章 终点'])
  assert.equal(handles.size, 0)
})

test('failed, truncated or cancelled transfers (including bad index) do not overwrite an existing book', async () => {
  const { fs, files, handles } = fileSystem()
  globalThis.hmFS = fs
  await receiveBook(relay('1'.repeat(32), { withIndex: true }).request, () => true, () => {})
  const id = '2'.repeat(32)
  await assert.rejects(receiveBook(relay(id, { checksum: 0 }).request, () => true, () => {}), /校验失败/)
  await assert.rejects(receiveBook(relay(id, { cutAt: CHUNK_BYTES }).request, () => true, () => {}), /分块无效/)
  await assert.rejects(receiveBook(relay(id, { withIndex: true, indexChecksum: 0 }).request, () => true, () => {}), /目录校验失败/)
  await assert.rejects(receiveBook(relay(id, { withIndex: true, cutIndexAt: 0 }).request, () => true, () => {}), /目录分块无效/)
  let active = true
  assert.equal(await receiveBook(relay(id).request, () => active, () => { active = false }), null)
  const write = fs.write
  fs.write = () => -12
  await assert.rejects(receiveBook(relay(id).request, () => true, () => {}), /写入失败/)
  fs.write = write
  assert.equal(handles.size, 0)
  assert.equal(files.size, 3)
  assert.equal(openImported(importedBooks()[0]), body.toString('utf8'))
})

test('relay accepts only loopback or private IPv4 capability URLs and defined transfer methods', async () => {
  const noFetch = () => assert.fail('invalid route reached fetch')
  const local = createRelay(noFetch, () => address)
  for (const host of ['192.0.2.1', '172.32.0.1', '127.0.0.2', '192.168.01.1', '10.0.0.256', 'localhost']) {
    const remote = createRelay(noFetch, () => address.replace('127.0.0.1', host))
    assert.ok((await remote({ method: 'RN_META' })).error)
  }
  for (const host of ['192.168.3.5', '10.0.0.10', '172.31.255.254']) {
    const wifi = address.replace('127.0.0.1', host)
    const relay = createRelay(url => { assert.equal(url, wifi + '/meta'); return { body: { ready: true } } }, () => wifi)
    assert.deepEqual(await relay({ method: 'RN_META' }), { ready: true })
  }
  assert.ok((await local({ method: 'RN_CHUNK', id: '../foo', offset: 0 })).error)
  assert.ok((await local({ method: 'RN_CHUNK', id: '1'.repeat(32), offset: -1 })).error)
  assert.ok((await local({ method: 'RN_INDEX_CHUNK', id: '../foo', offset: 0 })).error)
  assert.ok((await local({ method: 'RN_INDEX_CHUNK', id: '1'.repeat(32), offset: -1 })).error)
  assert.ok((await local({ method: 'RN_INDEX_CHUNK', id: '1'.repeat(32), offset: MAX_INDEX_BYTES })).error)
})

test('a 4 MiB unchaptered book opens instantaneously without scanning both with and without an index', () => {
  const { fs, files } = fileSystem()
  globalThis.hmFS = fs
  const bytes = Buffer.alloc(MAX_BYTES, 'a')
  const emoji = Buffer.from('📚')
  emoji.copy(bytes, PART_BYTES - 2)
  const book = { id: '1'.repeat(32), title: '长篇', size: bytes.length, hash: hashBytes(bytes), slot: 0 }
  assert.ok(validMeta(book))
  assert.equal(validMeta({ ...book, size: MAX_BYTES + 1 }), false)
  assert.equal(validMeta({ ...book, indexSize: 24, indexHash: 1 }), true)
  assert.equal(validMeta({ ...book, indexSize: MAX_INDEX_BYTES + 1, indexHash: 1 }), false)
  files.set('rn-book-0.txt', bytes)
  const originalRead = fs.read
  const reads = []
  fs.read = (fd, array, start, length) => {
    assert.ok(length <= PART_BYTES + 4)
    reads.push(length)
    return originalRead(fd, array, start, length)
  }
  assert.equal(openBookPart(book, 0) + openBookPart(book, 1), bytes.subarray(0, PART_BYTES * 2).toString('utf8'))

  // Without index: instant segment fallback with zero full-book scan.
  reads.length = 0
  const widths = Array(7).fill(24)
  const fallback = new PartReader(book, widths, line => line.length, loadChapterIndex(book), 0)
  assert.equal(fallback.chapters.segments, true)
  assert.equal(fallback.chapters.length, 256)
  assert.equal(fallback.chapterTitle, '第 1 段')
  assert.ok(reads.length < 5, 'segment fallback must never scan the full book')

  // With precomputed packed index: single entry '正文' and zero full-book scan.
  files.set('rn-book-0-chapters.bin', Buffer.from(encodeChapterIndex(bytes, book.hash)))
  reads.length = 0
  const open = (offset = 0) => new PartReader(book, widths, line => line.length, loadChapterIndex(book), offset)
  const reader = open()
  assert.equal(reader.chapters.segments, false)
  assert.equal(reader.chapters.length, 1)
  assert.equal(reader.chapterTitle, '正文')
  assert.equal(reader.jump(1), false)
  assert.ok(reads.length < 10, 'precomputed index open must never scan the full book')
  reads.length = 0
  let sawEmoji = false
  while (reader.offset <= PART_BYTES + 168) {
    const joined = reader.visibleLines().join('')
    assert.equal(joined.includes('\ufffd'), false, 'UTF-8 emoji across block boundary must not split')
    if (joined.includes('📚')) sawEmoji = true
    assert.equal(reader.visibleLines().length, 7)
    assert.ok(reader.turn(1))
  }
  assert.ok(Math.max(...reads) <= 1028)
  assert.equal(sawEmoji, true)
  const boundary = reader.offset
  reads.length = 0
  const aligned = open(boundary)
  assert.equal(aligned.offset, boundary, 'restore an aligned position cleanly')
  assert.deepEqual(aligned.visibleLines(), reader.visibleLines())
  assert.ok(reads.length < 10)
  assert.equal(reader.turn(-1), true)
  assert.equal(reader.chapter, 0)
  assert.equal(reader.turn(1), true)
  assert.equal(reader.chapter, 0)
  assert.equal(reader.chapterTitle, '正文')
  const late = open(200 * PART_BYTES)
  late.turn(1)
  reads.length = 0
  const reopened = open(late.offset)
  assert.equal(reopened.offset, late.offset)
  assert.deepEqual(reopened.visibleLines(), late.visibleLines())
  assert.ok(reads.length < 10)
})

test('binary LZ4 transfer with 64 KiB HTTP batching and adaptive single-frame fallback works end-to-end', async () => {
  const { fs, files, handles } = fileSystem()
  globalThis.hmFS = fs
  const novel = Buffer.from('第一章 压缩测试\n' + '中文小说正文重复与自然段落测试，包含标点符号与对话。\n'.repeat(2200) + '第二章 终点\n完', 'utf8')
  const novelHash = hashBytes(novel)
  const novelIndex = Buffer.from(encodeChapterIndex(novel, novelHash))
  const novelIndexHash = hashBytes(novelIndex)
  const id = '3'.repeat(32)
  const httpCalls = []
  let wireBytes = 0, compressedPackets = 0, bleRequests = 0

  const relayFn = createRelay(async url => {
    const path = url.slice(address.length + 1)
    httpCalls.push(path)
    if (path === 'meta') {
      return {
        body: JSON.stringify({
          id, title: '快传测试', size: novel.length, hash: novelHash,
          chunkSize: LARGE_CHUNK_BYTES, batchSize: BATCH_BYTES,
          indexSize: novelIndex.length, indexHash: novelIndexHash
        })
      }
    }
    if (path === `done/${id}` || path === `already/${id}`) return { body: { ok: true } }
    const [verb, transferId, offsetText] = path.split('/')
    assert.equal(transferId, id)
    const offset = Number(offsetText)
    if (verb === 'batch') {
      return { body: { offset, b64: novel.subarray(offset, offset + BATCH_BYTES).toString('base64') } }
    }
    if (verb === 'indexbatch') {
      return { body: { offset, b64: novelIndex.subarray(offset, offset + BATCH_BYTES).toString('base64') } }
    }
    assert.fail('unexpected route: ' + path)
  }, () => address)

  let injectedDrop = false
  const wrappedRequest = async (payload, opts) => {
    bleRequests++
    if (!injectedDrop && payload.method === 'RN_BIN_CHUNK' && payload.offset === BIN_BLOCK_BYTES) {
      injectedDrop = true
      assert.equal(payload.length, BIN_BLOCK_BYTES)
      throw new Error('simulated multi-frame timeout')
    }
    const res = await relayFn(payload)
    if (opts && opts.dataType === 'bin') {
      wireBytes += res.byteLength
      if (res[0] === BIN_FLAG_LZ4) compressedPackets++
    }
    return res
  }

  const title = await receiveBook(wrappedRequest, () => true, () => {}, { binary: true })
  assert.equal(title, '快传测试')
  assert.deepEqual(files.get('rn-book-0.txt'), novel)
  assert.deepEqual(files.get('rn-book-0-chapters.bin'), novelIndex)
  assert.ok(injectedDrop, 'adaptive fallback was exercised')
  assert.ok(compressedPackets > 0, 'LZ4 compression was used over BLE')
  assert.ok(wireBytes < novel.length * 0.5, 'LZ4 wire bytes must be much smaller than raw TXT')
  assert.ok(httpCalls.filter(c => c.startsWith('batch/')).length <= Math.ceil(novel.length / BATCH_BYTES))
  assert.ok(bleRequests < 100)
  assert.equal(handles.size, 0)

  // Also verify lz4 round-trip on incompressible random-like bytes (returns null so raw flag is used).
  const noise = Uint8Array.from({ length: BIN_SINGLE_CHUNK_BYTES }, (_, i) => (Math.imul(i + 1, 1103515245) >>> 16) & 255)
  const compressed = lz4Compress(noise)
  if (compressed) {
    const out = new Uint8Array(noise.length)
    assert.deepEqual(lz4Decompress(compressed, out, noise.length), noise)
  }
})

test('the relay distinguishes a blocked local HTTP request from unreachable Reader Next', async () => {
  const blocked = createRelay(() => { throw new Error('CLEARTEXT communication not permitted') }, () => address)
  const unreachable = createRelay(() => { throw new Error('connection refused') }, () => address)
  assert.match((await blocked({ method: 'RN_META' })).error, /阻止/)
  assert.match((await unreachable({ method: 'RN_META' })).error, /连不上/)
})

test('book metadata falls back to the current saved address if the paired address returns 404', async () => {
  const saved = address.replace('127.0.0.1', '192.168.3.5')
  const meta = { id: '1'.repeat(32), size: 20 }
  const requested = []
  const transfer = createRelay(url => {
    requested.push(url)
    if (url === saved + '/meta') return { status: 200, body: meta }
    if (url === saved + '/done/' + meta.id) return { status: 200, body: { ok: true } }
    return { status: 404 }
  }, () => saved)
  await transfer({ method: 'RN_PING', pair: { port: 43210, key: 'a'.repeat(32) } })
  assert.deepEqual(await transfer({ method: 'RN_META' }), meta)
  assert.ok(requested[0].startsWith('http://127.0.0.1:43210/'))
  assert.deepEqual(await transfer({ method: 'RN_DONE', id: meta.id }), { ok: true })
  assert.equal(requested.at(-1), saved + '/done/' + meta.id)
})

test('failed metadata reports the HTTP status while older book-list endpoints remain optional', async () => {
  for (const status of [404, 405]) {
    const transfer = createRelay(() => ({ status }), () => address)
    assert.match((await transfer({ method: 'RN_META' })).error, new RegExp('HTTP ' + status))
    assert.deepEqual(await transfer({ method: 'RN_SYNC_BOOKS' }), { unsupported: true })
  }
})

test('interrupted append, cancelled append and damaged index preserve every original file', async () => {
  const disk = fileSystem()
  globalThis.hmFS = disk.fs
  const bookId = 'series:1'
  const id = '2'.repeat(32)
  await receiveBook(relay('1'.repeat(32), { bookId, withIndex: true }).request, () => true, () => {})
  const original = new Map([...disk.files].map(([path, value]) => [path, Buffer.from(value)]))
  const expanded = Buffer.concat([body, Buffer.alloc(3000, 65)])
  const updated = { id, bookId, title: '测试书', size: expanded.length, hash: hashBytes(expanded),
    indexSize: indexBytes.length, indexHash: (indexHash ^ 1) >>> 0 }
  for (const invalid of ['', 'x'.repeat(65), 12, null, 'a/b']) assert.equal(validMeta({ ...updated, bookId: invalid }), false)
  for (const mode of ['disconnect', 'cancel', 'bad index']) {
    let active = true
    const offsets = []
    const request = async data => {
      switch (data.method) {
        case 'RN_META': return updated
        case 'RN_PREFIX':
          assert.equal(data.length, body.length)
          assert.equal(data.hash, hash)
          return { match: true, offset: body.length }
        case 'RN_CHUNK':
          offsets.push(data.offset)
          if (offsets.length === 2 && mode === 'disconnect') throw new Error('BLE disconnected')
          if (offsets.length === 2 && mode === 'cancel') active = false
          return { offset: data.offset, hex: expanded.subarray(data.offset, data.offset + CHUNK_BYTES).toString('hex') }
        case 'RN_INDEX_CHUNK': return { offset: 0, hex: indexBytes.toString('hex') }
        default: assert.fail(data.method)
      }
    }
    const delivery = receiveBook(request, () => active, () => {})
    if (mode === 'cancel') assert.equal(await delivery, null)
    else await assert.rejects(delivery, mode === 'disconnect' ? /BLE disconnected/ : /目录校验失败/)
    assert.equal(offsets[0], body.length)
    assert.ok(offsets.length >= 2)
    assert.deepEqual(disk.files, original)
    assert.equal(disk.handles.size, 0)
  }
})
