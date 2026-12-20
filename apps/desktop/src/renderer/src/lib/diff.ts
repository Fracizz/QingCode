export function tailLines(text: string, maxLines = 200): string {
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 200
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-limit).join('\n')
}

export function lineCount(text: string): number {
  if (!text) return 0
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

export function isAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold = 48,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold
}
