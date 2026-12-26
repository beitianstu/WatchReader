import {
  MAX_BYTES, MAX_INDEX_BYTES, CHUNK_BYTES, LARGE_CHUNK_BYTES,
  BIN_SINGLE_CHUNK_BYTES, BIN_BLOCK_BYTES, BIN_FLAG_RAW, BIN_FLAG_ERROR, BIN_FLAG_LZ4,
  PACKED_INDEX_MAGIC, PACKED_INDEX_FOOTER_MAGIC
} from './transfer-limits.js'
import { lz4Decompress } from './lz4.js'
import { decodeUtf8 } from './utf8.js'

export { MAX_BYTES, MAX_INDEX_BYTES, CHUNK_BYTES } from './transfer-limits.js'
export const IN_MEMORY_BYTES = 128 * 1024
export const PART_BYTES = 16 * 1024
const SLOTS = 8
const PACKED_HEADER_BYTES = 16
const PACKED_FOOTER_BYTES = 4
const PACKED_RECORD_BYTES = 4
const BIN_HEADER_BYTES = 9
const idPattern = /^[0-9a-f]{32}$/
const metaPath = slot => 'rn-book-' + slot + '.json'
export const dataPath = slot => 'rn-book-' + slot + '.txt'
export const chapterIndexPath = slot => 'rn-book-' + slot + '-chapters.bin'
const deltaPath = slot => 'rn-book-' + slot + '.delta'
const tempIndexPath = slot => 'rn-book-' + slot + '-chapters.tmp'
const full = (result, size) => result === 0 || result === size

export function fileSize(path) {
  const [stat, error] = hmFS.stat(path)
  return error || !stat ? -1 : stat.size
}

export function read(path, size, offset = 0) {
  const bytes = new Uint8Array(size)
  const fd = hmFS.open(path, hmFS.O_RDONLY)
  if (!Number.isInteger(fd) || fd < 0) throw new Error('文件打开失败 (' + fd + ')')
  try {
    if (offset > 0) {
      const result = hmFS.seek(fd, offset, hmFS.SEEK_SET)
      if (typeof result === 'number' && result < 0) throw new Error('文件定位失败 (' + result + ')')
    }
    const result = hmFS.read(fd, bytes.buffer, 0, size)
    if (!full(result, size)) throw new Error('文件读取失败 (' + result + ')')
    return bytes
  } finally { hmFS.close(fd) }
}

// The official Zepp 1.0 polyfill provides Buffer on the device.
const decode = bytes => Buffer.from(bytes.buffer).toString('utf-8')

export function hasIndexMeta(meta) {
  return Boolean(meta && Number.isInteger(meta.indexSize) &&
    meta.indexSize >= PACKED_HEADER_BYTES + PACKED_RECORD_BYTES + PACKED_FOOTER_BYTES &&
    meta.indexSize <= MAX_INDEX_BYTES &&
    Number.isInteger(meta.indexHash) && meta.indexHash >= 0 && meta.indexHash <= 0xffffffff)
}

export function validMeta(meta) {
  const baseValid = meta && typeof meta.id === 'string' && idPattern.test(meta.id) &&
    (meta.bookId === undefined || (typeof meta.bookId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(meta.bookId))) &&
    typeof meta.title === 'string' && meta.title.length > 0 && meta.title.length <= 80 &&
    Number.isInteger(meta.size) && meta.size > 0 && meta.size <= MAX_BYTES &&
    Number.isInteger(meta.hash) && meta.hash >= 0 && meta.hash <= 0xffffffff
  if (!baseValid) return false
  if (meta.indexSize === undefined && meta.indexHash === undefined) return true
  return hasIndexMeta(meta)
}

export function importedBooks() {
  const books = []
  for (let slot = 0; slot < SLOTS; slot++) {
    try {
      const size = fileSize(metaPath(slot))
      if (size <= 0 || size > 1024) continue
      const meta = JSON.parse(decode(read(metaPath(slot), size)))
      if (validMeta(meta) && fileSize(dataPath(slot)) === meta.size) {
        books.push({ ...meta, id: 'received-' + meta.id, transferId: meta.id, slot })
      }
    } catch (_) { /* An interrupted metadata write is not a book. */ }
  }
  return books
}

export function hashBytes(bytes, hash = 0x811c9dc5) {
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0
  return hash
}

function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

function hasValidPackedIndex(slot, bookHash, bookSize, expectedSize) {
  try {
    const path = chapterIndexPath(slot)
    const size = fileSize(path)
    if (size !== expectedSize) return false
    const header = new Uint32Array(read(path, PACKED_HEADER_BYTES).buffer)
    if (header[0] !== PACKED_INDEX_MAGIC || header[1] !== bookHash || header[2] !== bookSize ||
        header[3] < 1 || size !== PACKED_HEADER_BYTES + header[3] * PACKED_RECORD_BYTES + PACKED_FOOTER_BYTES) {
      return false
    }
    const footer = new Uint32Array(read(path, PACKED_FOOTER_BYTES, size - PACKED_FOOTER_BYTES).buffer)
    return footer[0] === PACKED_INDEX_FOOTER_MAGIC
  } catch (_) { return false }
}

export function openImported(book) {
  if (fileSize(dataPath(book.slot)) !== book.size) throw new Error('书籍不完整，请重新传输')
  const bytes = read(dataPath(book.slot), book.size)
  if (hashBytes(bytes) !== book.hash) throw new Error('书籍校验失败，请重新传输')
  return decode(bytes)
}

export function openBookPart(book, part) {
  const start = part * PART_BYTES
  const end = Math.min(start + PART_BYTES, book.size)
  return openBookRange(book, start, end).text
}

export function openBookRange(book, start, end) {
  if (start < 0 || start >= end || end > book.size || fileSize(dataPath(book.slot)) !== book.size) throw new Error('书籍不完整')
  // Shift boundaries backwards to the first byte of a UTF-8 character.
  const base = Math.max(0, start - 3)
  const bytes = read(dataPath(book.slot), Math.min(end + 1, book.size) - base, base)
  const boundary = index => {
    while (index > 0 && (bytes[index] & 0xc0) === 0x80) index--
    return index
  }
  const from = boundary(start - base)
  const to = boundary(end - base)
  return { start: base + from, end: base + to, text: decodeUtf8(bytes, from, to) }
}

function verifyBook(book) {
  if (book.size <= IN_MEMORY_BYTES) return hashBytes(read(dataPath(book.slot), book.size)) === book.hash
  const fd = hmFS.open(dataPath(book.slot), hmFS.O_RDONLY)
  if (typeof fd !== 'number' || fd < 0) return false
  let hash = 0x811c9dc5
  const bytes = new Uint8Array(PART_BYTES)
  try {
    for (let offset = 0; offset < book.size; offset += PART_BYTES) {
      const count = Math.min(PART_BYTES, book.size - offset)
      if (!full(hmFS.read(fd, bytes.buffer, 0, count), count)) return false
      hash = hashBytes(bytes.subarray(0, count), hash)
    }
    return hash === book.hash
  } finally { hmFS.close(fd) }
}

export function removeImported(book) {
  const slot = book.slot
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) throw new Error('书籍位置无效')
  const path = dataPath(slot)
  const code = hmFS.remove(path)
  const [remaining, error] = hmFS.stat(path)
  if (remaining && !error || (error !== -4 && error !== -5 && code !== 0)) {
    throw new Error('正文删除失败 (' + (code || error || '文件仍在') + ')')
  }
  // importedBooks requires the matching TXT. A stale index must not prevent a
  // successful delete from refreshing the list or cleaning the other files.
  for (const sidecar of [metaPath(slot), deltaPath(slot), tempIndexPath(slot), chapterIndexPath(slot)]) {
    try {
      if (fileSize(sidecar) >= 0 && hmFS.remove(sidecar) !== 0) console.log('WatchReader: 清理失败 ' + sidecar)
    } catch (_) { console.log('WatchReader: 清理失败 ' + sidecar) }
  }
}

export function receiveBook(request, active, progress, complete, options = {}) {
  let cleanup = () => {}
  let finished = false
  const useBinary = Boolean(options && options.binary)
  let binBlockBytes = BIN_BLOCK_BYTES
  const decodeBuf = useBinary ? new Uint8Array(BIN_BLOCK_BYTES) : null

  function finish(error, title) {
    if (finished) return
    finished = true
    try { cleanup() } catch (failure) { if (!error) error = failure }
    complete(error, title)
  }

  function exchange(payload, next, opts, onError) {
    try {
      request(payload, (error, result) => {
        if (finished) return
        if (!active()) { finish(null, null); return }
        if (error) {
          if (onError && onError(error)) return
          finish(error)
          return
        }
        try { next(result) } catch (failure) { finish(failure) }
      }, opts)
    } catch (error) { finish(error) }
  }

  function acknowledge(method, meta) {
    // The local book is already saved, so a missing completion reply cannot block the UI.
    try { request({ method, id: meta.id }, () => {}) }
    catch (_) { /* The phone can acknowledge the same book on a later transfer. */ }
    finish(null, meta.title)
  }

  function receiveStream({ path, method, binMethod, total, expectedHash, id, chunkBytes, start = 0, initialHash = 0x811c9dc5, onProgress, onDone, onErrorCleanup }) {
    const fd = hmFS.open(path, hmFS.O_WRONLY | hmFS.O_CREAT | hmFS.O_TRUNC)
    if (typeof fd !== 'number' || fd < 0) throw new Error('手表无法写入文件')
    let closed = false, completed = false
    let offset = start, hash = initialHash
    const isIndex = method === 'RN_INDEX_CHUNK'
    cleanup = () => {
      if (!closed) { closed = true; hmFS.close(fd) }
      if (!completed) onErrorCleanup()
    }
    function next() {
      if (!active()) { finish(null, null); return }
      if (offset === total) {
        closed = true
        if (hmFS.close(fd) !== 0 || hash !== expectedHash || fileSize(path) !== total - start) {
          throw new Error(isIndex ? '目录校验失败，请重试' : '书籍校验失败，请重试')
        }
        onDone()
        completed = true
        return
      }
      if (useBinary) {
        const want = Math.min(binBlockBytes, total - offset)
        exchange(
          { method: binMethod, id, offset, length: want },
          packet => {
            if (!packet || typeof packet.byteLength !== 'number') {
              throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
            }
            const bytes = packet instanceof Uint8Array
              ? packet
              : new Uint8Array(packet.buffer || packet, packet.byteOffset || 0, packet.byteLength)
            if (bytes.length < 1) throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
            const flag = bytes[0]
            if (flag === BIN_FLAG_ERROR) {
              throw new Error(decodeUtf8(bytes, 1, bytes.length) || '传书失败')
            }
            if (bytes.length < BIN_HEADER_BYTES) throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
            const respOffset = readU32LE(bytes, 1)
            const rawLen = readU32LE(bytes, 5)
            if (respOffset !== offset || rawLen !== want) {
              throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
            }
            let out
            if (flag === BIN_FLAG_RAW) {
              if (bytes.length !== BIN_HEADER_BYTES + rawLen) throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
              decodeBuf.set(bytes.subarray(BIN_HEADER_BYTES, BIN_HEADER_BYTES + rawLen), 0)
              out = decodeBuf.subarray(0, rawLen)
            } else if (flag === BIN_FLAG_LZ4) {
              out = lz4Decompress(bytes.subarray(BIN_HEADER_BYTES), decodeBuf, rawLen)
            } else {
              throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
            }
            if (!full(hmFS.write(fd, decodeBuf.buffer, 0, rawLen), rawLen)) throw new Error('手表存储不足或写入失败')
            hash = hashBytes(out, hash)
            offset += rawLen
            onProgress(offset)
            next()
          },
          { dataType: 'bin', timeout: binBlockBytes > BIN_SINGLE_CHUNK_BYTES ? 6000 : 10000 },
          () => {
            if (binBlockBytes > BIN_SINGLE_CHUNK_BYTES) {
              binBlockBytes = BIN_SINGLE_CHUNK_BYTES
              next()
              return true
            }
            return false
          }
        )
        return
      }
      exchange({ method, id, offset, length: chunkBytes }, result => {
        if (result && result.error) throw new Error(result.error)
        const count = Math.min(chunkBytes, total - offset)
        if (!result || result.offset !== offset || typeof result.hex !== 'string' ||
            result.hex.length !== count * 2 || !/^[0-9a-f]+$/.test(result.hex)) {
          throw new Error(isIndex ? '目录分块无效' : '书籍分块无效')
        }
        const bytes = new Uint8Array(count)
        for (let i = 0; i < count; i++) bytes[i] = parseInt(result.hex.slice(i * 2, i * 2 + 2), 16)
        if (!full(hmFS.write(fd, bytes.buffer, 0, count), count)) throw new Error('手表存储不足或写入失败')
        hash = hashBytes(bytes, hash)
        offset += count
        onProgress(offset)
        next()
      })
    }
    next()
  }

  exchange({ method: 'RN_META' }, meta => {
    if (!validMeta(meta)) throw new Error(meta && meta.error || '手机没有准备好的书籍')
    // A phone can still be offering the same book queued for deletion in this sync.
    const deleted = options && options.deletedIds
    if (Array.isArray(deleted) && (deleted.indexOf(meta.id) >= 0 || (meta.bookId && deleted.indexOf(meta.bookId) >= 0))) {
      finish(null, null)
      return
    }
    const chunkBytes = meta.chunkSize === LARGE_CHUNK_BYTES ? LARGE_CHUNK_BYTES : CHUNK_BYTES
    const withIndex = hasIndexMeta(meta)
    const books = importedBooks()
    const exact = books.find(book => book.transferId === meta.id)
    const existing = exact || (meta.bookId && books.find(book => book.bookId === meta.bookId))
    let slot = existing ? existing.slot : 0
    if (!existing) {
      while (books.some(book => book.slot === slot)) slot++
      if (slot === SLOTS) throw new Error('手表最多保存 8 本，请先删除一本')
    }
    const clearTemps = () => {
      hmFS.remove(deltaPath(slot))
      hmFS.remove(tempIndexPath(slot))
    }
    const indexStream = (path, onProgress, onDone, onErrorCleanup) => receiveStream({
      path, method: 'RN_INDEX_CHUNK', binMethod: 'RN_BIN_INDEX_CHUNK',
      total: meta.indexSize, expectedHash: meta.indexHash, id: meta.id, chunkBytes,
      onProgress, onDone, onErrorCleanup
    })
    const verified = existing && existing.size <= meta.size &&
      fileSize(dataPath(slot)) === existing.size && verifyBook(existing)
    if (exact && verified && exact.size === meta.size && exact.hash === meta.hash) {
      const already = () => {
        if (!exact.bookId && meta.bookId) saveMetadata(slot, meta)
        acknowledge('RN_ALREADY', meta)
      }
      if (withIndex && !hasValidPackedIndex(slot, meta.hash, meta.size, meta.indexSize)) {
        indexStream(tempIndexPath(slot), n => progress(Math.floor(n * 100 / meta.indexSize)), () => {
          copyStaged(tempIndexPath(slot), chapterIndexPath(slot), meta.indexSize, 0)
          clearTemps()
          already()
        }, clearTemps)
      } else already()
      return
    }

    function download(start) {
      // Existing files stay readable throughout both network streams.
      const bodyPath = existing ? deltaPath(slot) : dataPath(slot)
      const indexPath = existing ? tempIndexPath(slot) : chapterIndexPath(slot)
      const discard = existing ? clearTemps : () => removeImported({ slot })
      if (!existing) {
        if (fileSize(metaPath(slot)) >= 0 && hmFS.remove(metaPath(slot)) !== 0) throw new Error('无法清理未完成的传输')
        hmFS.remove(chapterIndexPath(slot))
      }
      const total = meta.size - start + (withIndex ? meta.indexSize : 0)
      let lastProgress = -1
      const report = received => {
        const percent = Math.floor((received - start) * 100 / total)
        if (percent !== lastProgress) { lastProgress = percent; progress(percent) }
      }
      const commit = () => {
        if (existing) {
          if (existing.bookId && options.beforeUpdate) options.beforeUpdate(existing)
          copyStaged(bodyPath, dataPath(slot), meta.size - start, start)
          if (withIndex) copyStaged(indexPath, chapterIndexPath(slot), meta.indexSize, 0)
          else hmFS.remove(chapterIndexPath(slot))
        }
        saveMetadata(slot, meta)
        if (existing) clearTemps()
        cleanup = () => {}
        acknowledge('RN_DONE', meta)
      }
      receiveStream({
        path: bodyPath, method: 'RN_CHUNK', binMethod: 'RN_BIN_CHUNK',
        total: meta.size, start, initialHash: start ? existing.hash : undefined,
        expectedHash: meta.hash, id: meta.id, chunkBytes,
        onProgress: report, onErrorCleanup: discard,
        onDone: () => {
          if (withIndex) indexStream(indexPath, received => report(meta.size + received), commit, discard)
          else commit()
        }
      })
    }

    if (!exact && verified && existing.size < meta.size) {
      exchange({ method: 'RN_PREFIX', id: meta.id, length: existing.size, hash: existing.hash }, result => {
        if (result && result.match === false) download(0)
        else if (result && result.match === true && result.offset === existing.size) download(existing.size)
        else throw new Error(result && result.error || '正文前缀校验响应无效')
      })
    } else download(0)
  })
}

function copyStaged(source, target, size, start) {
  const flags = start ? hmFS.O_WRONLY : hmFS.O_WRONLY | hmFS.O_CREAT | hmFS.O_TRUNC
  const fd = hmFS.open(target, flags)
  if (!Number.isInteger(fd) || fd < 0) throw new Error('手表无法写入文件')
  let closed
  try {
    if (start && hmFS.seek(fd, start, hmFS.SEEK_SET) < 0) throw new Error('文件定位失败')
    for (let offset = 0; offset < size; offset += PART_BYTES) {
      const bytes = read(source, Math.min(PART_BYTES, size - offset), offset)
      if (!full(hmFS.write(fd, bytes.buffer, 0, bytes.length), bytes.length)) throw new Error('手表存储不足或写入失败')
    }
  } finally { closed = hmFS.close(fd) }
  if (closed !== 0 || fileSize(target) !== start + size) throw new Error('手表写入校验失败')
}

function saveMetadata(slot, { id, bookId, title, size, hash }) {
  const encoded = Buffer.from(JSON.stringify({ id, bookId, title, size, hash }), 'utf-8')
  const exact = new Uint8Array(encoded.length)
  exact.set(encoded)
  const index = hmFS.open(metaPath(slot), hmFS.O_WRONLY | hmFS.O_CREAT | hmFS.O_TRUNC)
  if (typeof index !== 'number' || index < 0) throw new Error('无法保存书库')
  let written, closeResult
  try { written = hmFS.write(index, exact.buffer, 0, exact.length) } finally { closeResult = hmFS.close(index) }
  if (!full(written, exact.length) || closeResult !== 0 || fileSize(metaPath(slot)) !== exact.length) throw new Error('无法保存书库')
}
