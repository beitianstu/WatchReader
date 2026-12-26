const SIZE = 21
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
// Coefficients after the leading 1 of product(x - alpha^i), i = 0..9.
const RS_GENERATOR = [216, 194, 159, 111, 199, 94, 95, 113, 157, 193]

function multiply(a, b) {
  let product = 0
  while (b) {
    if (b & 1) product ^= a
    a = (a << 1) ^ (a & 128 ? 0x11d : 0)
    b >>>= 1
  }
  return product
}

function codewords(text) {
  if (typeof text !== 'string' || text.length > 20) throw new Error('QR V1-M supports up to 20 alphanumeric characters')
  const words = new Uint8Array(26)
  let bit = 0
  function append(value, width) {
    for (let i = width - 1; i >= 0; i--, bit++) {
      words[bit >> 3] |= ((value >> i) & 1) << (7 - (bit & 7))
    }
  }
  append(2, 4)
  append(text.length, 9)
  for (let i = 0; i < text.length; i += 2) {
    const a = ALPHABET.indexOf(text[i])
    const hasSecond = i + 1 < text.length
    const b = hasSecond ? ALPHABET.indexOf(text[i + 1]) : 0
    if (a < 0 || b < 0) throw new Error('Invalid QR alphanumeric character')
    append(hasSecond ? a * 45 + b : a, hasSecond ? 11 : 6)
  }
  bit = Math.ceil(Math.min(128, bit + 4) / 8) * 8
  for (let pad = 0xec; bit < 128; pad ^= 0xfd) append(pad, 8)

  // Accumulate the remainder directly in the ten trailing codewords.
  for (let i = 0; i < 16; i++) {
    const factor = words[i] ^ words[16]
    for (let j = 0; j < 10; j++) {
      words[16 + j] = (j < 9 ? words[17 + j] : 0) ^ multiply(factor, RS_GENERATOR[j])
    }
  }
  return words
}

function drawFormat(cells, mask) {
  // M has level bits 00, leaving the mask number as the five-bit BCH input.
  let remainder = mask << 10
  for (let bit = 14; bit >= 10; bit--) {
    if (remainder & (1 << bit)) remainder ^= 0x537 << (bit - 10)
  }
  const format = ((mask << 10) | remainder) ^ 0x5412
  for (let i = 0; i < 15; i++) {
    const value = (format >> i) & 1
    if (i < 8) {
      cells[(i < 6 ? i : i + 1) * SIZE + 8] = value
      cells[8 * SIZE + SIZE - 1 - i] = value
    } else {
      cells[8 * SIZE + (i === 8 ? 7 : 14 - i)] = value
      cells[(SIZE - 15 + i) * SIZE + 8] = value
    }
  }
  cells[13 * SIZE + 8] = 1
}

function template() {
  const cells = new Int8Array(SIZE * SIZE).fill(-1)
  for (let i = 8; i <= 12; i++) {
    cells[6 * SIZE + i] = cells[i * SIZE + 6] = 1 - (i % 2)
  }
  function finder(cx, cy) {
    for (let y = Math.max(0, cy - 4); y <= Math.min(SIZE - 1, cy + 4); y++) {
      for (let x = Math.max(0, cx - 4); x <= Math.min(SIZE - 1, cx + 4); x++) {
        const radius = Math.max(Math.abs(x - cx), Math.abs(y - cy))
        cells[y * SIZE + x] = radius !== 2 && radius !== 4 ? 1 : 0
      }
    }
  }
  finder(3, 3)
  finder(17, 3)
  finder(3, 17)
  drawFormat(cells, 0)
  return cells
}

const masks = [
  (x, y) => (x + y) % 2,
  (x, y) => y % 2,
  x => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
  (x, y) => (x * y) % 2 + (x * y) % 3,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2
]

function linePenalty(cells, start, step, runs) {
  let score = 0, count = 0
  runs[0] = 0 // First run is white, including the quiet zone for finder detection.
  for (let i = 0; i < SIZE; i++) {
    if (cells[start + i * step] !== (count & 1)) runs[++count] = 0
    const length = ++runs[count]
    if (length === 5) score += 3
    if (length > 5) score++
  }
  if (count & 1) runs[++count] = 0
  runs[0] += SIZE
  runs[count] += SIZE
  for (let i = 1; i + 5 <= count; i += 2) {
    const n = runs[i]
    if (runs[i + 1] !== n || runs[i + 2] !== 3 * n || runs[i + 3] !== n || runs[i + 4] !== n) continue
    const left = runs[i - 1], right = runs[i + 5]
    if (left >= 4 * n && right >= n) score += 40
    if (right >= 4 * n && left >= n) score += 40
  }
  return score
}

function penalty(cells) {
  let score = 0, dark = 0
  const runs = new Uint8Array(SIZE + 2)
  for (let y = 0; y < SIZE; y++) {
    score += linePenalty(cells, y * SIZE, 1, runs) + linePenalty(cells, y, SIZE, runs)
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x, color = cells[i]
      dark += color
      if (x && y && color === cells[i - 1] && color === cells[i - SIZE] && color === cells[i - SIZE - 1]) score += 3
    }
  }
  return score + 10 * Math.floor(Math.abs(dark * 20 - cells.length * 10) / cells.length)
}

export function encodeQrV1M(text) {
  const words = codewords(text)
  const base = template()
  const cells = new Int8Array(base)
  const best = new Int8Array(base.length)
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    drawFormat(cells, mask)
    let bit = 0, upwards = true
    for (let right = SIZE - 1; right > 0; right -= 2) {
      if (right === 6) right--
      for (let row = 0; row < SIZE; row++) {
        const y = upwards ? SIZE - 1 - row : row
        for (let x = right; x >= right - 1; x--) {
          const i = y * SIZE + x
          if (base[i] >= 0) continue
          const raw = (words[bit >> 3] >> (7 - (bit & 7))) & 1
          cells[i] = masks[mask](x, y) === 0 ? 1 - raw : raw
          bit++
        }
      }
      upwards = !upwards
    }
    const score = penalty(cells)
    if (score < bestScore) { bestScore = score; best.set(cells) }
  }
  const matrix = []
  for (let y = 0; y < SIZE; y++) {
    const row = []
    for (let x = 0; x < SIZE; x++) row.push(Boolean(best[y * SIZE + x]))
    matrix.push(row)
  }
  return matrix
}

export function qrHorizontalRuns(matrix) {
  const runs = []
  for (let row = 0; row < matrix.length; row++) {
    const line = matrix[row]
    for (let col = 0; col < line.length;) {
      const start = col++
      if (!line[start]) continue
      while (col < line.length && line[col]) col++
      runs.push({ row, col: start, len: col - start })
    }
  }
  return runs
}
