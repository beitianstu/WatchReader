export function finishSteps(work) {
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}

export function fileSystem() {
  const files = new Map()
  const handles = new Map()
  let next = 1
  const fs = {
    O_RDONLY: 0, O_WRONLY: 1, O_CREAT: 2, O_TRUNC: 4, SEEK_SET: 0,
    stat: path => files.has(path) ? [{ size: files.get(path).length }, 0] : [null, -4],
    open(path, flags) {
      if (flags & fs.O_TRUNC) files.set(path, Buffer.alloc(0))
      if (!files.has(path)) return -4
      handles.set(next, { path, offset: 0 })
      return next++
    },
    seek(fd, offset) { handles.get(fd).offset = offset },
    read(fd, array, start, length) {
      const handle = handles.get(fd)
      const count = files.get(handle.path).copy(Buffer.from(array), start, handle.offset, handle.offset + length)
      handle.offset += count
      return count === length ? 0 : count
    },
    write(fd, array, start, length) {
      const handle = handles.get(fd)
      const bytes = Buffer.from(array, start, length)
      const previous = files.get(handle.path)
      const output = Buffer.alloc(Math.max(previous.length, handle.offset + length))
      previous.copy(output)
      bytes.copy(output, handle.offset)
      files.set(handle.path, output)
      handle.offset += length
      return 0
    },
    close: fd => handles.delete(fd) ? 0 : -9,
    remove: path => files.delete(path) ? 0 : -4
  }
  return { fs, files, handles }
}
