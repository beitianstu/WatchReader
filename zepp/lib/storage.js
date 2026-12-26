const RECORD_SIZE = 16
const MAGIC = 0x57525231

function complete(result) {
  return result === 0 || result === RECORD_SIZE
}

function readRecord(path, fingerprint, length) {
  try {
    const [stat, error] = hmFS.stat(path)
    if (error || !stat || stat.size !== RECORD_SIZE) return null
    const fd = hmFS.open(path, hmFS.O_RDONLY)
    if (typeof fd !== 'number' || fd < 0) return null
    const record = new Uint32Array(RECORD_SIZE / 4)
    try {
      if (!complete(hmFS.read(fd, record.buffer, 0, RECORD_SIZE))) return null
    } finally {
      hmFS.close(fd)
    }
    if (record[0] !== MAGIC || (fingerprint !== undefined && record[1] !== fingerprint) || !record[2] || record[3] >= length) return null
    return { revision: record[2], offset: record[3] }
  } catch (error) {
    console.log('WatchReader: 读取进度失败', path, String(error))
    return null
  }
}

function writeRecord(path, record) {
  try {
    const fd = hmFS.open(path, hmFS.O_WRONLY | hmFS.O_CREAT | hmFS.O_TRUNC)
    if (typeof fd !== 'number' || fd < 0) return false
    let closed
    let written
    try {
      written = hmFS.write(fd, record.buffer, 0, RECORD_SIZE)
    } finally {
      closed = hmFS.close(fd)
    }
    return complete(written) && closed === 0
  } catch (error) {
    console.log('WatchReader: 写入进度失败', path, String(error))
    return false
  }
}

export function openProgress(fingerprint, length, bookKey = '') {
  const prefix = bookKey ? 'progress-' + bookKey + '-' : 'progress-'
  const first = readRecord(prefix + '0.bin', fingerprint, length)
  const second = readRecord(prefix + '1.bin', fingerprint, length)
  let current = first || { revision: 0, offset: 0 }
  if (second && second.revision > current.revision) current = second
  return {
    offset: current.offset,
    exists: current.revision > 0,
    save(offset) {
      if (current.revision > 0 && current.offset === offset) return true
      // Alternate files so an interrupted write leaves the prior position readable.
      const revision = current.revision + 1
      const record = new Uint32Array([MAGIC, fingerprint, revision, offset])
      if (!writeRecord(prefix + (revision % 2) + '.bin', record)) return false
      current = { revision, offset }
      return true
    }
  }
}
