import { createHash } from 'node:crypto'
import { normalizeTerminalPrompt } from '../../../protocol/src/terminalTranscript'

export const TERMINAL_TEXT_LIMIT = 16_384

// 两端展示的正文有长度上限。摘要在目标机同一处计算，兼容无 Web Crypto 的手机。
export function promptDigest(value: string): string {
  const body = normalizeTerminalPrompt(value)
  return createHash('sha256').update(body).digest('base64url')
}
