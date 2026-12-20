/**
 * 按 RFC 4180 解析 CSV / TSV：引号内可含分隔符、换行和双写引号。
 * 格式不规范时按原文保留内容，不报错也不丢字符；各行列数以原文为准，由界面补齐。
 */
export function parseCsv(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let pos = text.startsWith('\uFEFF') ? 1 : 0
  while (pos < text.length) {
    let field = ''
    if (text[pos] === '"') {
      pos++
      for (;;) {
        const quote = text.indexOf('"', pos)
        if (quote < 0) {
          // 引号没有闭合，多见于只加载了一部分的文件。
          field += text.slice(pos)
          pos = text.length
          break
        }
        field += text.slice(pos, quote)
        pos = quote + 1
        if (text[pos] !== '"') break
        field += '"'
        pos++
      }
    }
    const start = pos
    while (pos < text.length && text[pos] !== delimiter && text[pos] !== '\n' && text[pos] !== '\r') pos++
    row.push(field + text.slice(start, pos))
    if (text[pos] === delimiter) {
      pos++
      // 文件以分隔符结尾时，后面还有一个空字段。
      if (pos < text.length) continue
      row.push('')
    } else {
      if (text[pos] === '\r' && text[pos + 1] === '\n') pos++
      pos++
    }
    rows.push(row)
    row = []
  }
  return rows
}
