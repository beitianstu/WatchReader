import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

const source = new URL('./assets/raw/book.txt', import.meta.url)
const output = new URL('./lib/book.generated.js', import.meta.url)
function readBook(path, title) {
  const bytes = readFileSync(path)
  if (bytes.length > 128 * 1024) throw new Error(title + '：原型支持最大 128 KiB 的 TXT')

  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error(title + '：TXT 必须使用 UTF-8 编码')
  }
  text = text.replace(/\r\n?/g, '\n').trim()
  if (!text) throw new Error(title + '：TXT 没有可阅读的内容')
  return text
}

const text = readBook(source, 'book.txt')
const heading = /^第[^\s章]{1,12}章\s+([^\n]{1,32})(?:\n|$)/.exec(text)
const books = [{ id: '', title: heading ? heading[1] : '内置书籍', text }]
const directory = new URL('./books/', import.meta.url)
let entries = []
try {
  entries = readdirSync(directory, { withFileTypes: true })
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const names = entries.filter(entry => entry.isFile() && /\.txt$/i.test(entry.name))
  .map(entry => entry.name).sort()
for (const name of names) {
  const title = name.slice(0, -4)
  books.push({ id: name, title, text: readBook(new URL(encodeURIComponent(name), directory), title) })
}

// Opening a book still works on firmware where reading bundled resources fails.
const literal = JSON.stringify(books).replace(/[\u2028\u2029]/g, char =>
  '\\u' + char.charCodeAt(0).toString(16))
writeFileSync(output, 'export default ' + literal + '\n', 'utf8')
