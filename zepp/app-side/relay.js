import {
  MAX_BYTES, MAX_INDEX_BYTES, CHUNK_BYTES, LARGE_CHUNK_BYTES,
  BIN_BLOCK_BYTES, BATCH_BYTES, BIN_FLAG_RAW, BIN_FLAG_ERROR, BIN_FLAG_LZ4
} from '../lib/transfer-limits.js'
import { lz4Compress } from '../lib/lz4.js'

const endpoint = /^http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})\/rn-zepp\/([0-9A-Za-z]{8,32})$/
const idPattern = /^[0-9a-f]{32}$/
const keyPattern = /^[0-9A-Za-z]{8,32}$/

function validPair(pair) {
  return Boolean(pair && Number.isInteger(pair.port) && pair.port >= 1024 && pair.port <= 65535 &&
    typeof pair.key === 'string' && keyPattern.test(pair.key))
}

const B64_TABLE = new Int8Array(128).fill(-1)
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => {
  B64_TABLE[c.charCodeAt(0)] = i
})

function decodeBase64(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0) return null
  let pad = 0
  if (text.endsWith('==')) pad = 2
  else if (text.endsWith('=')) pad = 1
  const out = new Uint8Array((text.length * 3) / 4 - pad)
  let op = 0
  for (let i = 0; i < text.length; i += 4) {
    const a = text.charCodeAt(i), b = text.charCodeAt(i + 1)
    const c = text.charCodeAt(i + 2), d = text.charCodeAt(i + 3)
    const v0 = a < 128 ? B64_TABLE[a] : -1
    const v1 = b < 128 ? B64_TABLE[b] : -1
    const v2 = c === 61 ? 0 : (c < 128 ? B64_TABLE[c] : -1)
    const v3 = d === 61 ? 0 : (d < 128 ? B64_TABLE[d] : -1)
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[op++] = (triple >>> 16) & 255
    if (c !== 61) out[op++] = (triple >>> 8) & 255
    if (d !== 61) out[op++] = triple & 255
  }
  return out
}

function decodeHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function packBinaryResponse(offset, rawBytes) {
  const compressed = lz4Compress(rawBytes)
  const flag = compressed ? BIN_FLAG_LZ4 : BIN_FLAG_RAW
  const body = compressed || rawBytes
  const packet = Buffer.alloc(9 + body.length)
  packet[0] = flag
  packet.writeUInt32LE(offset >>> 0, 1)
  packet.writeUInt32LE(rawBytes.length >>> 0, 5)
  packet.set(body, 9)
  return packet
}

function packBinaryError(message) {
  const text = Buffer.from(String(message || '传书失败'), 'utf-8')
  const packet = Buffer.alloc(1 + text.length)
  packet[0] = BIN_FLAG_ERROR
  packet.set(text, 1)
  return packet
}

function localAddress(host) {
  if (host === '127.0.0.1') return true
  const parts = host.split('.')
  if (parts.some(part => Number(part) > 255 || String(Number(part)) !== part)) return false
  const [first, second] = parts.map(Number)
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)
}

export function createRelay(fetchLocal, getLink) {
  let metaState = null
  let cache = null
  let activePair = null
  let pinnedTarget = null

  function clearCache() {
    cache = null
  }

  function resolveCandidates(pairOverride) {
    if (validPair(pairOverride)) {
      if (!activePair || activePair.port !== pairOverride.port || activePair.key !== pairOverride.key) {
        activePair = { port: pairOverride.port, key: pairOverride.key }
        pinnedTarget = null
      }
    }
    const savedLink = (getLink() || '').trim()
    const savedMatch = endpoint.exec(savedLink)
    const validSaved = savedMatch && localAddress(savedMatch[1]) &&
      Number(savedMatch[2]) >= 1024 && Number(savedMatch[2]) <= 65535
    const candidates = []
    const seen = new Set()
    const push = (link, host, fromPair) => {
      if (seen.has(link)) return
      seen.add(link)
      candidates.push({ link, host, fromPair })
    }
    if (activePair) {
      push('http://127.0.0.1:' + activePair.port + '/rn-zepp/' + activePair.key, '127.0.0.1', true)
      if (validSaved && savedMatch[1] !== '127.0.0.1') {
        push('http://' + savedMatch[1] + ':' + activePair.port + '/rn-zepp/' + activePair.key, savedMatch[1], true)
      }
    }
    if (validSaved) push(savedLink, savedMatch[1], false)
    if (pinnedTarget && seen.has(pinnedTarget.link)) {
      return [pinnedTarget].concat(candidates.filter(item => item.link !== pinnedTarget.link))
    }
    return candidates
  }

  async function fetchJson(link, host, path, options) {
    let response
    try { response = options ? await fetchLocal(link + path, options) : await fetchLocal(link + path) }
    catch (failure) {
      const message = typeof failure === 'string' ? failure : failure && failure.message
      if (typeof message === 'string' && /cleartext|not permitted|not allowed|insecure|明文/i.test(message)) {
        return { error: 'Zepp 阻止了手机本机 HTTP 连接', networkError: true, cleartext: true }
      }
      return {
        error: host === '127.0.0.1'
          ? 'Zepp 连不上本机地址，请在 Reader Next 改用 Wi-Fi 传书地址'
          : 'Zepp 连不上 Wi-Fi 地址，请确认 Reader Next 传书页仍打开',
        networkError: true
      }
    }
    if (!response) return { error: 'Zepp 未收到 Reader Next 的响应', networkError: true }
    if (response.status === 404 || response.status === 405) {
      const status = response.status
      const error = path === '/meta'
        ? '手机传书地址未匹配（HTTP ' + status + '），请重新配对或复制新地址'
        : '手机拒绝当前传书请求（HTTP ' + status + '），请重新准备这本书'
      return { error, status }
    }
    try {
      const result = typeof response.body === 'string' ? JSON.parse(response.body) : response.body
      return result && typeof result === 'object' ? result : { error: 'Reader Next 响应格式无效' }
    } catch (_) { return { error: 'Reader Next 响应格式无效' } }
  }

  async function fetchAcrossCandidates(candidates, path, options) {
    let lastError = null
    let addressError = null
    let sawLoopbackPairFail = false
    for (const target of candidates) {
      const result = await fetchJson(target.link, target.host, path, options)
      if (path === '/meta' && (result.status === 404 || result.status === 405)) {
        addressError = { target, result }
        continue
      }
      if (!result.networkError) {
        pinnedTarget = target
        return { target, result }
      }
      lastError = result
      if (target.fromPair && target.host === '127.0.0.1' && !result.cleartext) sawLoopbackPairFail = true
    }
    if (addressError) return addressError
    if (sawLoopbackPairFail && lastError && !lastError.cleartext) {
      return { target: candidates[0], result: { error: '回环地址不可达，请在 Zepp 设置粘贴手机 Wi-Fi 地址后重试' } }
    }
    return { target: candidates[0], result: lastError || { error: 'Zepp 未收到 Reader Next 的响应' } }
  }

  async function fetchBatch(link, host, id, kind, offset, expectedSize) {
    const verb = kind === 'idx' ? '/indexbatch/' : '/batch/'
    const result = await fetchJson(link, host, verb + id + '/' + offset)
    if (result.error) return { error: result.error }
    if (result.offset !== offset || typeof result.b64 !== 'string') {
      return { error: '传书批量分块无效' }
    }
    const bytes = decodeBase64(result.b64)
    if (!bytes || bytes.length === 0 || (expectedSize && bytes.length !== expectedSize)) {
      return { error: '传书批量分块无效' }
    }
    return { start: offset, bytes }
  }

  async function fetchLegacyChunk(link, host, id, kind, offset, chunkSize) {
    const verb = kind === 'idx'
      ? (chunkSize === LARGE_CHUNK_BYTES ? '/index2/' : '/index/')
      : (chunkSize === LARGE_CHUNK_BYTES ? '/chunk2/' : '/chunk/')
    const result = await fetchJson(link, host, verb + id + '/' + offset)
    if (result.error) return { error: result.error }
    if (result.offset !== offset || typeof result.hex !== 'string') {
      return { error: '书籍分块无效' }
    }
    const bytes = decodeHex(result.hex)
    if (!bytes || bytes.length === 0) return { error: '书籍分块无效' }
    return { start: offset, bytes }
  }

  async function readBinaryBlock(link, host, id, kind, offset, length) {
    const state = metaState && metaState.link === link && metaState.id === id ? metaState : null
    const total = state ? (kind === 'idx' ? state.indexSize : state.size) : 0
    const batchSize = state && state.batchSize > 0 ? state.batchSize : 0
    const chunkSize = state ? state.chunkSize : LARGE_CHUNK_BYTES
    const base = state && kind === 'txt' && offset >= state.resumeBase ? state.resumeBase : 0
    const want = total > 0 ? Math.min(length, total - offset) : length
    if (want <= 0) return { error: '传书请求无效' }

    const out = new Uint8Array(want)
    let written = 0
    let cursor = offset

    while (written < want) {
      if (cache && cache.link === link && cache.id === id && cache.kind === kind &&
          cursor >= cache.start && cursor < cache.start + cache.bytes.length) {
        const take = Math.min(want - written, cache.start + cache.bytes.length - cursor)
        out.set(cache.bytes.subarray(cursor - cache.start, cursor - cache.start + take), written)
        written += take
        cursor += take
        continue
      }

      if (batchSize > 0) {
        const batchStart = base + Math.floor((cursor - base) / batchSize) * batchSize
        const expected = total > 0 ? Math.min(batchSize, total - batchStart) : 0
        let fetched
        if (cache && cache.link === link && cache.id === id && cache.kind === kind &&
            cache.nextStart === batchStart && cache.nextPromise) {
          fetched = await cache.nextPromise
        } else {
          fetched = await fetchBatch(link, host, id, kind, batchStart, expected)
        }
        if (fetched.error) { clearCache(); return { error: fetched.error } }

        // Background-prefetch the next 64 KiB HTTP batch while BLE transmits the current one.
        let nextStart = -1, nextPromise = null
        const after = batchStart + fetched.bytes.length
        if (total > 0 && after < total) {
          nextStart = after
          const nextExpected = Math.min(batchSize, total - after)
          nextPromise = fetchBatch(link, host, id, kind, after, nextExpected).catch(err => ({
            error: err && err.message || '预取分块失败'
          }))
        }
        cache = { link, id, kind, start: fetched.start, bytes: fetched.bytes, nextStart, nextPromise }
      } else {
        const chunkStart = base + Math.floor((cursor - base) / chunkSize) * chunkSize
        const fetched = await fetchLegacyChunk(link, host, id, kind, chunkStart, chunkSize)
        if (fetched.error) { clearCache(); return { error: fetched.error } }
        cache = { link, id, kind, start: fetched.start, bytes: fetched.bytes, nextStart: -1, nextPromise: null }
      }
    }

    return { bytes: out }
  }

  return async data => {
    const isBinary = data && (data.method === 'RN_BIN_CHUNK' || data.method === 'RN_BIN_INDEX_CHUNK')
    const fail = message => (isBinary ? packBinaryError(message) : { error: message })

    if (!data || typeof data.method !== 'string') return fail('传书请求无效')
    if (data.method === 'RN_PING') {
      if (validPair(data.pair)) {
        activePair = { port: data.pair.port, key: data.pair.key }
        pinnedTarget = null
      }
      return { ready: true, binary: true, sync: true }
    }

    const candidates = resolveCandidates(data.pair)
    if (candidates.length === 0) {
      return fail('请在手机 Zepp 的 WatchReader 设置中粘贴传书地址')
    }
    const primary = candidates[0]

    if (isBinary) {
      const isIndex = data.method === 'RN_BIN_INDEX_CHUNK'
      const maxOffset = isIndex ? MAX_INDEX_BYTES : MAX_BYTES
      if (typeof data.id !== 'string' || !idPattern.test(data.id) ||
          !Number.isInteger(data.offset) || data.offset < 0 || data.offset >= maxOffset ||
          !Number.isInteger(data.length) || data.length < 1 || data.length > BIN_BLOCK_BYTES) {
        return packBinaryError('传书请求无效')
      }
      const result = await readBinaryBlock(primary.link, primary.host, data.id, isIndex ? 'idx' : 'txt', data.offset, data.length)
      if (result.error) return packBinaryError(result.error)
      return packBinaryResponse(data.offset, result.bytes)
    }

    if (data.method === 'RN_SYNC_BOOKS') {
      const booksPayload = Array.isArray(data.books) ? data.books.map(item => ({
        bookId: typeof item.bookId === 'string' ? item.bookId : '',
        title: typeof item.title === 'string' ? item.title : '',
        size: Number.isInteger(item.size) ? item.size : 0,
        transferId: typeof item.transferId === 'string' ? item.transferId : ''
      })) : []
      const { result } = await fetchAcrossCandidates(candidates, '/watch-books', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ books: booksPayload })
      })
      if (result.status === 404 || result.status === 405) return { unsupported: true }
      return result
    }

    let path
    if (data.method === 'RN_META') path = '/meta'
    else if (typeof data.id === 'string' && idPattern.test(data.id)) {
      if (data.method === 'RN_CHUNK' && Number.isInteger(data.offset) && data.offset >= 0 && data.offset < MAX_BYTES) {
        path = (data.length === LARGE_CHUNK_BYTES ? '/chunk2/' : '/chunk/') + data.id + '/' + data.offset
      } else if (data.method === 'RN_INDEX_CHUNK' && Number.isInteger(data.offset) && data.offset >= 0 && data.offset < MAX_INDEX_BYTES) {
        path = (data.length === LARGE_CHUNK_BYTES ? '/index2/' : '/index/') + data.id + '/' + data.offset
      } else if (data.method === 'RN_PREFIX' && Number.isInteger(data.length) && data.length > 0 &&
          data.length < MAX_BYTES && Number.isInteger(data.hash) && data.hash >= 0 && data.hash <= 0xffffffff) {
        path = '/prefix/' + data.id + '/' + data.length + '/' + data.hash
      } else if (data.method === 'RN_DONE') path = '/done/' + data.id
      else if (data.method === 'RN_ALREADY') path = '/already/' + data.id
    }
    if (!path) return { error: '传书请求无效' }
    if (data.method === 'RN_DONE' || data.method === 'RN_ALREADY') clearCache()
    const response = data.method === 'RN_META'
      ? await fetchAcrossCandidates(candidates, path)
      : { target: primary, result: await fetchJson(primary.link, primary.host, path) }
    const link = response.target.link
    const result = response.result
    if (data.method === 'RN_META' && !result.error && typeof result.id === 'string') {
      clearCache()
      metaState = {
        link,
        id: result.id,
        resumeBase: 0,
        size: Number.isInteger(result.size) ? result.size : 0,
        indexSize: Number.isInteger(result.indexSize) ? result.indexSize : 0,
        chunkSize: result.chunkSize === LARGE_CHUNK_BYTES ? LARGE_CHUNK_BYTES : CHUNK_BYTES,
        batchSize: Number.isInteger(result.batchSize) && result.batchSize > 0 && result.batchSize <= BATCH_BYTES
          ? result.batchSize : 0
      }
    }
    if (data.method === 'RN_PREFIX' && result.match === true && result.offset === data.length &&
        metaState && metaState.link === link && metaState.id === data.id) {
      metaState.resumeBase = result.offset
      clearCache()
    }
    return result
  }
}
