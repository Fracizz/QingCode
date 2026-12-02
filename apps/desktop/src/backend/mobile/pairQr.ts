import { encodeWebQr } from '@qn/codex-client'
import { RouterError } from '../router'

export function encodePairQr(link: string): string[] {
  const rows = encodeWebQr(link)
  if (!rows) throw new RouterError('invalid_params', '连接信息太长，请使用复制导入')
  return rows
}
