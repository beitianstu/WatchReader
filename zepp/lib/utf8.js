// Decode bounded TXT windows without making native Buffer views on the watch.
export function decodeUtf8(bytes, from = 0, end = bytes.length) {
  const chunks = []
  let text = ''
  for (let i = from; i < end;) {
    if (text.length >= 128) { chunks.push(text); text = '' }
    const first = bytes[i++]
    if (first < 0x80) {
      text += String.fromCharCode(first)
      continue
    }
    let remaining = first >= 0xc2 && first <= 0xdf ? 1 :
      first >= 0xe0 && first <= 0xef ? 2 : first >= 0xf0 && first <= 0xf4 ? 3 : 0
    if (!remaining) { text += '\ufffd'; continue }
    let point = first & (0x7f >> (remaining + 1))
    let low = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80
    let high = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf
    while (remaining && i < end && bytes[i] >= low && bytes[i] <= high) {
      point = (point << 6) | (bytes[i++] & 63)
      remaining--
      low = 0x80; high = 0xbf
    }
    if (remaining) text += '\ufffd'
    else if (point <= 0xffff) text += String.fromCharCode(point)
    else {
      point -= 0x10000
      text += String.fromCharCode(0xd800 + (point >> 10), 0xdc00 + (point & 1023))
    }
  }
  chunks.push(text)
  return chunks.join('')
}
