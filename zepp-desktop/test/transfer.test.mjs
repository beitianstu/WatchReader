import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { createRelay } from '../../zepp/app-side/relay.js'
import { chapterIndexPath, dataPath, hashBytes, importedBooks, receiveBook } from '../../zepp/lib/imported-books.js'
import { encodeChapterIndex, loadChapterIndex } from '../../zepp/lib/chapter-index.js'
import { PartReader } from '../../zepp/lib/part-reader.js'
import { fileSystem } from '../../zepp/test/filesystem.mjs'

const host = process.env.ZEPP_DESKTOP_TEST_BIND || '127.0.0.1'
const probeDll = join(dirname(fileURLToPath(import.meta.url)), 'bin/Release/net8.0/Probe.dll')
const title = '局域网传书测试'
const MAX_BYTES = 4 * 1024 * 1024
const get = url => fetch(url, { signal: AbortSignal.timeout(3000) })

async function fixture(t, bytes, duration, fileTitle = title) {
  const directory = await mkdtemp(join(dirname(probeDll), 'zepp-desktop-test-'))
  const path = join(directory, `${fileTitle}.txt`)
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(path, bytes)
  return spawn('dotnet', [probeDll, path, host, ...(duration ? [String(duration)] : [])],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

async function ready(t, bytes, duration, fileTitle = title) {
  const process = await fixture(t, bytes, duration, fileTitle)
  const closed = once(process, 'close')
  t.after(async () => { process.stdin.end(); await closed })
  const output = createInterface({ input: process.stdout })[Symbol.asyncIterator]()
  const { value: address } = await output.next()
  assert.match(address ?? '', /^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/rn-zepp\/[0-9a-f]{32}$/)
  return {
    address,
    async status() { process.stdin.write('status\n'); return JSON.parse((await output.next()).value) },
    async close() { process.stdin.end(); await closed }
  }
}

function watchModel(address, { binary = true } = {}) {
  const urls = []
  const relay = createRelay(async url => {
    urls.push(url)
    return { body: await (await get(url)).text() }
  }, () => address)
  const acknowledged = []
  const progress = []
  const finish = new Promise((resolve, reject) => receiveBook((payload, callback) => {
    const response = relay(payload).then(result => { callback(null, result); return result }, callback)
    if (payload.method === 'RN_DONE' || payload.method === 'RN_ALREADY') acknowledged.push(response)
  }, () => true, n => progress.push(n), (error, name) => error ? reject(error) : resolve(name), { binary }))
  return finish.then(async name => ({ name, progress, urls, acks: await Promise.all(acknowledged) }))
}

test('real Zepp relay + watch importer receive 4 MiB with precomputed index, open chapters, and backfill duplicates', { timeout: 30000 }, async t => {
  const disk = fileSystem()
  globalThis.hmFS = disk.fs
  const sample = Buffer.alloc(MAX_BYTES, 0x61)
  sample.write('第一章：测试\n', 'utf8')
  sample.write('\n尾声', MAX_BYTES - 7, 'utf8')
  const expectedId = createHash('sha256').update(title).update(Buffer.of(0)).update(sample).digest('hex').slice(0, 32)
  const expectedHash = hashBytes(sample)
  const expectedIndex = Buffer.from(encodeChapterIndex(sample, expectedHash))
  const server = await ready(t, sample)
  const metadata = await (await get(`${server.address}/meta`)).json()
  assert.equal(metadata.id, expectedId)
  assert.equal(metadata.bookId, 'local-' + createHash('sha256').update(title).digest('hex').slice(0, 16))
  assert.equal(metadata.batchSize, 65536)
  assert.equal(metadata.indexSize, expectedIndex.length)
  assert.equal(metadata.indexHash, hashBytes(expectedIndex))
  const result = await watchModel(server.address, { binary: true })
  assert.equal(result.name, title)
  assert.equal(result.progress.at(-1), 100)
  assert.deepEqual(result.acks, [{ ok: true }])
  assert.ok(result.urls.filter(u => u.includes('/batch/')).length === 64, '4 MiB transfers in exactly 64 HTTP batches')
  const [book] = importedBooks()
  assert.equal(book.transferId, expectedId)
  assert.deepEqual(disk.files.get(dataPath(book.slot)), sample)
  assert.deepEqual(disk.files.get(chapterIndexPath(book.slot)), expectedIndex)
  const reader = new PartReader(book, Array(7).fill(14), line => line.length, loadChapterIndex(book))
  assert.equal(reader.chapters.segments, false)
  assert.deepEqual(reader.chapters.slice(0, 4).map(row => row.title), ['第一章：测试', '尾声'])
  assert.equal((await server.status()).status, 'Complete')
  assert.equal((await get(`${server.address}/meta`)).status, 404)

  // Repeat delivery when index is already present skips TXT and index.
  const second = await ready(t, sample)
  assert.notEqual(second.address, server.address)
  assert.deepEqual((await watchModel(second.address)).acks, [{ ok: true }])
  assert.equal((await second.status()).status, 'AlreadyOnWatch')

  // If an existing watch book lacks chapters.bin, re-sending backfills only the index.
  disk.files.delete(chapterIndexPath(book.slot))
  const third = await ready(t, sample)
  assert.deepEqual((await watchModel(third.address)).acks, [{ ok: true }])
  assert.equal((await third.status()).status, 'AlreadyOnWatch')
  assert.deepEqual(disk.files.get(chapterIndexPath(book.slot)), expectedIndex)
})

test('legacy chunks (without index fetch), retry, early completion, wrong token, and closing', async t => {
  const text = `第一章\n${'字'.repeat(800)}`
  const bytes = Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), Buffer.from(`\r\n${text.replace('\n', '\r\n')}\r\n`)])
  const server = await ready(t, bytes)
  const { pathname, origin } = new URL(server.address)
  const wrongPath = pathname.slice(0, -1) + (pathname.endsWith('0') ? '1' : '0')
  assert.equal((await get(`${origin}${wrongPath}/meta`)).status, 404)
  const meta = await (await get(`${server.address}/meta`)).json()
  assert.equal(meta.size, Buffer.byteLength(text))
  assert.equal((await get(`${server.address}/done/${meta.id}`)).status, 404)
  const endpoint = `${server.address}/chunk/${meta.id}`
  assert.equal((await get(`${endpoint}/768`)).status, 404)
  const chunks = []
  for (let offset = 0; offset < meta.size; offset += 768) {
    const response = await (await get(`${endpoint}/${offset}`)).json()
    assert.equal(response.offset, offset)
    chunks.push(Buffer.from(response.hex, 'hex'))
    if (offset === 0) assert.deepEqual(await (await get(`${endpoint}/0`)).json(), response)
  }
  assert.equal(Buffer.concat(chunks).toString('utf8'), text)
  assert.deepEqual(await (await get(`${server.address}/done/${meta.id}`)).json(), { ok: true })
  await server.close()
  await assert.rejects(get(`${server.address}/meta`))
})

test('GBK text, UTF-16 with BOM, idle timeout, oversize and empty books', async t => {
  const verifyText = async (input, expected) => {
    const server = await ready(t, input)
    const meta = await (await get(`${server.address}/meta`)).json()
    const { hex } = await (await get(`${server.address}/chunk2/${meta.id}/0`)).json()
    assert.equal(Buffer.from(hex, 'hex').toString(), expected)
  }
  await verifyText(Buffer.of(0xd6, 0xd0, 0xce, 0xc4), '中文')
  await verifyText(Buffer.concat([Buffer.of(0xff, 0xfe), Buffer.from('中文', 'utf16le')]), '中文')
  const idle = await ready(t, 'test', 250)
  await delay(320)
  assert.equal((await get(`${idle.address}/meta`)).status, 404)
  assert.equal((await idle.status()).ReleaseListener, true)
  for (const bytes of [Buffer.from(' \r\n '), Buffer.alloc(MAX_BYTES + 1, 0x61)]) {
    const bad = await fixture(t, bytes)
    bad.stderr.resume()
    assert.deepEqual(await once(bad, 'close'), [2, null])
  }
})

test('Probe resumes an unaligned Fanqie book across batches and replaces a rewritten prefix in the same slot', async t => {
  const disk = fileSystem()
  globalThis.hmFS = disk.fs
  const name = title + '_00123456'
  const first = Buffer.from('第一章 开始\n' + '旧'.repeat(1001))
  const more = Buffer.from('\n第二章 新章\n' + '新'.repeat(23000))
  const expanded = Buffer.concat([first, more])
  const initial = await ready(t, first, undefined, name)
  await watchModel(initial.address)
  const update = await ready(t, expanded, undefined, '更名_00123456')
  const meta = await (await get(update.address + '/meta')).json()
  const prefix = update.address + '/prefix/' + meta.id + '/' + first.length + '/'
  assert.deepEqual(await (await get(prefix + ((hashBytes(first) ^ 1) >>> 0))).json(), { match: false })
  assert.equal((await get(update.address + '/batch/' + meta.id + '/' + first.length)).status, 404)
  const result = await watchModel(update.address)
  assert.deepEqual(result.acks, [{ ok: true }])
  assert.ok(result.urls.includes(prefix + hashBytes(first)))
  assert.deepEqual(result.urls.filter(u => u.includes('/batch/')).map(u => Number(u.split('/').pop())),
    [first.length, first.length + 65536])
  const [book] = importedBooks()
  assert.equal(book.bookId, 'fanqie-00123456')
  assert.equal(book.slot, 0)
  assert.equal(importedBooks().length, 1)
  assert.deepEqual(disk.files.get(dataPath(0)), expanded)
  const reader = new PartReader(book, Array(7).fill(14), line => line.length, loadChapterIndex(book))
  assert.ok(reader.jump(1))
  assert.equal(reader.chapterTitle, '第二章 新章')

  const rewritten = Buffer.concat([Buffer.from('改'), expanded])
  const replacement = await ready(t, rewritten, undefined, name)
  const full = await watchModel(replacement.address, { binary: false })
  assert.ok(full.urls.some(u => u.includes('/prefix/')))
  assert.ok(full.urls.some(u => u.includes('/chunk2/') && u.endsWith('/0')))
  assert.deepEqual(importedBooks().map(b => b.slot), [0])
  assert.deepEqual(disk.files.get(dataPath(0)), rewritten)
})
