// Compact LZ4 block codec for WatchReader BLE transfers.
// Compressor runs on the phone Side Service; decompressor runs on the watch with a reused buffer.

export function lz4Compress(src) {
  const n = src.length
  if (n < 16) return null
  const out = new Uint8Array(n)
  // Keep four recent positions per hash. The newest match is often a short
  // UTF-8 prefix, while an earlier occurrence can match the rest of a phrase.
  const table = new Int32Array(4096 * 4)
  table.fill(-1)
  let ip = 0, anchor = 0, op = 0
  const limit = n - 12
  const mfLimit = n - 5

  const emit = (litStart, litLen, dist, matchLen) => {
    const litExtra = litLen >= 15 ? 1 + Math.floor((litLen - 15) / 255) : 0
    const matchExtra = dist && matchLen >= 19 ? 1 + Math.floor((matchLen - 19) / 255) : 0
    const need = 1 + litExtra + litLen + (dist ? 2 + matchExtra : 0)
    if (op + need >= n - 4) return false
    const tokenPos = op++
    let token = (litLen >= 15 ? 15 : litLen) << 4
    if (litLen >= 15) {
      let rem = litLen - 15
      while (rem >= 255) { out[op++] = 255; rem -= 255 }
      out[op++] = rem
    }
    out.set(src.subarray(litStart, litStart + litLen), op)
    op += litLen
    if (dist) {
      out[op++] = dist & 255
      out[op++] = (dist >>> 8) & 255
      const ml = matchLen - 4
      token |= ml >= 15 ? 15 : ml
      if (ml >= 15) {
        let rem = ml - 15
        while (rem >= 255) { out[op++] = 255; rem -= 255 }
        out[op++] = rem
      }
    }
    out[tokenPos] = token
    return true
  }

  while (ip < limit) {
    const v = src[ip] | (src[ip + 1] << 8) | (src[ip + 2] << 16) | (src[ip + 3] << 24)
    const bucket = (Math.imul(v, 2654435761) >>> 20) * 4
    let bestRef = -1, bestLength = 3
    for (let i = 0; i < 4; i++) {
      const ref = table[bucket + i]
      if (ref < 0 || ip - ref > 65535) break
      if (src[ref + bestLength] !== src[ip + bestLength] ||
          src[ref] !== src[ip] || src[ref + 1] !== src[ip + 1] ||
          src[ref + 2] !== src[ip + 2] || src[ref + 3] !== src[ip + 3]) continue
      let length = 4
      while (ip + length < mfLimit && src[ref + length] === src[ip + length]) length++
      if (length > bestLength) {
        bestRef = ref
        bestLength = length
        if (ip + length === mfLimit) break
      }
    }
    for (let i = 3; i > 0; i--) table[bucket + i] = table[bucket + i - 1]
    table[bucket] = ip
    if (bestRef >= 0) {
      const end = ip + bestLength
      while (ip > anchor && bestRef > 0 && src[bestRef - 1] === src[ip - 1]) {
        ip--
        bestRef--
      }
      if (!emit(anchor, ip - anchor, ip - bestRef, end - ip)) return null
      ip = end
      anchor = ip
    } else {
      ip++
    }
  }
  if (!emit(anchor, n - anchor, 0, 0)) return null
  return out.subarray(0, op)
}

export function lz4Decompress(src, dst, rawLen) {
  let ip = 0, op = 0
  const end = src.length
  while (ip < end) {
    const token = src[ip++]
    let litLen = token >>> 4
    if (litLen === 15) {
      let b
      do {
        if (ip >= end) throw new Error('压缩块损坏')
        b = src[ip++]
        litLen += b
      } while (b === 255)
    }
    if (ip + litLen > end || op + litLen > rawLen) throw new Error('压缩块损坏')
    for (let i = 0; i < litLen; i++) dst[op++] = src[ip++]
    if (ip >= end) break
    if (ip + 2 > end) throw new Error('压缩块损坏')
    const dist = src[ip] | (src[ip + 1] << 8)
    ip += 2
    if (dist === 0 || dist > op) throw new Error('压缩块损坏')
    let matchLen = (token & 15) + 4
    if ((token & 15) === 15) {
      let b
      do {
        if (ip >= end) throw new Error('压缩块损坏')
        b = src[ip++]
        matchLen += b
      } while (b === 255)
    }
    if (op + matchLen > rawLen) throw new Error('压缩块损坏')
    let ref = op - dist
    for (let i = 0; i < matchLen; i++) dst[op++] = dst[ref++]
  }
  if (op !== rawLen) throw new Error('压缩块长度不匹配')
  return dst.subarray(0, op)
}
