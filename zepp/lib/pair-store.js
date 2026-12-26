import { fileSize, read } from './imported-books.js'

const PATH = 'rn-pair.json'
const PORT = 45821
let current

function valid(pair) {
  return pair && Number.isInteger(pair.port) && pair.port >= 1024 && pair.port <= 65535 &&
    typeof pair.key === 'string' && /^[0-9A-F]{11}$/.test(pair.key)
}

export function loadSavedPair() {
  if (current) return current
  try {
    const size = fileSize(PATH)
    if (size > 0 && size <= 128) {
      const pair = JSON.parse(String.fromCharCode.apply(null, read(PATH, size)))
      if (valid(pair)) return (current = { port: pair.port, key: pair.key })
    }
  } catch (_) { /* An absent filesystem or damaged record is recoverable. */ }
  return null
}

export function loadPair() {
  return loadSavedPair() || regeneratePair()
}

export function regeneratePair() {
  const bytes = new Uint8Array(6)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  let key = ''
  for (let i = 0; i < bytes.length; i++) key += ('0' + bytes[i].toString(16)).slice(-2)
  current = { port: PORT, key: key.slice(0, 11).toUpperCase() }
  try {
    const json = JSON.stringify(current)
    const record = new Uint8Array(json.length)
    for (let i = 0; i < json.length; i++) record[i] = json.charCodeAt(i)
    const fd = hmFS.open(PATH, hmFS.O_WRONLY | hmFS.O_CREAT | hmFS.O_TRUNC)
    if (Number.isInteger(fd) && fd >= 0) {
      try { hmFS.write(fd, record.buffer, 0, record.length) } finally { hmFS.close(fd) }
    }
  } catch (_) { /* Keep the displayed pair usable for this session. */ }
  return current
}

export function formatPairPayload(pair) { return 'RN:' + pair.port + ':' + pair.key }
export function formatPairCode(pair) { return pair.port + '-' + pair.key }
