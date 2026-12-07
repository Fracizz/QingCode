function cellText(node: Node): string {
  if (node instanceof HTMLImageElement) return node.alt
  if (node instanceof HTMLBRElement) return '\n'
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  return Array.from(node.childNodes, cellText).join('')
}

function spreadsheetCell(value: string): string {
  // 表格内容来自消息，保护粘贴或打开 CSV 时可能被解释成公式的文本。
  if (/^[\s\uFEFF]*[=+@\-]/u.test(value) && !/^[+-]\d+(?:\.\d+)?$/.test(value)) return "'" + value
  return value
}

export function messageTableText(table: HTMLTableElement, format: 'tsv' | 'csv'): string {
  const delimiter = format === 'csv' ? ',' : '\t'
  const rows = Array.from(table.rows, (row) => Array.from(row.cells, (cell) => {
    const value = spreadsheetCell(cellText(cell))
    if (format === 'tsv') return value.replace(/[\t\r\n]+/g, ' ')
    return /[",\r\n]|^\s|\s$/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
  }).join(delimiter)).join(format === 'csv' ? '\r\n' : '\n')
  // Excel 通过 BOM 识别包含中文的 UTF-8 CSV。
  return format === 'csv' ? '\uFEFF' + rows : rows
}

export function downloadTableCsv(csv: string, from: HTMLElement): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'table.csv'
  // 原生模态框打开后，框外的元素无法响应操作。
  const container = from.closest('dialog[open], [role="dialog"]') ?? document.body
  container.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    // 浏览器处理下载点击后再释放 URL。
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
