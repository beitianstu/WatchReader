import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeQrV1M, qrHorizontalRuns } from '../lib/qr-v1.js'
import { formatPairCode, formatPairPayload } from '../lib/pair-store.js'
import { createRelay } from '../app-side/relay.js'

test('QR V1-M encodes pairing payload with valid structure and compact horizontal runs', () => {
  const payload = formatPairPayload({ port: 45821, key: 'A1B2C3D4E5F' })
  assert.equal(payload, 'RN:45821:A1B2C3D4E5F')
  assert.equal(formatPairCode({ port: 45821, key: 'A1B2C3D4E5F' }), '45821-A1B2C3D4E5F')
  const matrix = encodeQrV1M(payload)
  assert.equal(matrix.length, 21)
  assert.ok(matrix.every(row => row.length === 21))
  // Check top-left, top-right, bottom-left 7x7 finder outer ring and center 3x3
  for (const [ox, oy] of [[0, 0], [14, 0], [0, 14]]) {
    for (let i = 0; i < 7; i++) {
      assert.equal(matrix[oy][ox + i], true)
      assert.equal(matrix[oy + 6][ox + i], true)
      assert.equal(matrix[oy + i][ox], true)
      assert.equal(matrix[oy + i][ox + 6], true)
    }
    assert.equal(matrix[oy + 3][ox + 3], true)
  }
  // Dark module at (8, 13)
  assert.equal(matrix[13][8], true)
  // Horizontal runs reconstruct identical matrix and stay well below 130 widgets
  const runs = qrHorizontalRuns(matrix)
  assert.ok(runs.length > 30 && runs.length < 130, `unexpected run count: ${runs.length}`)
  const rebuilt = Array.from({ length: 21 }, () => Array(21).fill(false))
  for (const run of runs) {
    for (let c = 0; c < run.len; c++) rebuilt[run.row][run.col + c] = true
  }
  assert.deepEqual(rebuilt, matrix)
})

test('relay uses QR pairing on loopback, falls back to saved Wi-Fi host, and supports RN_SYNC_BOOKS', async () => {
  const calls = []
  let savedLink = 'http://192.168.3.18:12345/rn-zepp/0123456789abcdef0123456789abcdef'
  const relay = createRelay(async (url, opts) => {
    calls.push({ url, method: opts && opts.method || 'GET', body: opts && opts.body })
    if (url.startsWith('http://127.0.0.1:45821/')) throw new Error('connect ECONNREFUSED')
    if (url === 'http://192.168.3.18:45821/rn-zepp/A1B2C3D4E5F/watch-books') {
      return { status: 200, body: JSON.stringify({ ok: true, deleteBookIds: ['fanqie-1'], hasBook: false }) }
    }
    return { status: 404, body: '' }
  }, () => savedLink)

  const ping = await relay({ method: 'RN_PING', pair: { port: 45821, key: 'A1B2C3D4E5F' } })
  assert.equal(ping.ready, true)
  assert.equal(ping.sync, true)

  const sync = await relay({
    method: 'RN_SYNC_BOOKS',
    pair: { port: 45821, key: 'A1B2C3D4E5F' },
    books: [{ bookId: 'fanqie-1', title: '测试书', size: 1200, transferId: 'abc' }]
  })
  assert.deepEqual(sync, { ok: true, deleteBookIds: ['fanqie-1'], hasBook: false })
  assert.equal(calls[0].url, 'http://127.0.0.1:45821/rn-zepp/A1B2C3D4E5F/watch-books')
  assert.equal(calls[1].url, 'http://192.168.3.18:45821/rn-zepp/A1B2C3D4E5F/watch-books')
  assert.equal(calls[1].method, 'POST')

  // When no saved Wi-Fi host and loopback is unreachable, returns clear loopback hint
  savedLink = ''
  const relayLoopbackOnly = createRelay(async () => { throw new Error('ECONNREFUSED') }, () => '')
  await relayLoopbackOnly({ method: 'RN_PING', pair: { port: 45821, key: 'A1B2C3D4E5F' } })
  const failed = await relayLoopbackOnly({ method: 'RN_SYNC_BOOKS', books: [] })
  assert.match(failed.error, /回环地址不可达/)
})
