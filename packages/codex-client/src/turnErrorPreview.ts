/** 长错误只预览前四行和前 240 个字符，展开与复制仍使用原文。 */
export function turnErrorPreview(error: string): string | undefined {
  const start = error.slice(0, 240)
  const lines = start.split(/\r\n?|\n/, 5)
  if (start.length === error.length && lines.length <= 4) return undefined
  const preview = lines.slice(0, 4).join('\n').trimEnd().replace(/[\uD800-\uDBFF]$/u, '')
  return `${preview}…`
}
