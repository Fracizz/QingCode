// pi 终端的会话跟随：pi 没有 Hook 配置，改用官方启动参数 `--extension <文件>` 只为本次启动加载一个小扩展。
// pi 在启动以及 /new、/resume、/fork 换会话后都会重新加载扩展并发出 session_start（官方 docs/extensions.md），
// 扩展读出当前会话 id，POST 到 daemon 的回环服务，终端随即改关联。思路参考 Orca（MIT）的 pi agent-status 扩展。
// 合规：扩展只读会话 id，不注册工具或命令、不弹界面、不输出内容，失败静默；令牌经 PTY 环境变量传入。
import { CLAUDE_HOOK_HEADER, CLAUDE_HOOK_TOKEN_ENV } from './claudeHookStatus'

export const PI_SESSION_PATH = '/pi/session'

/** 扩展源码（ESM，与 pi 对话模式的 history-revert.mjs 同一加载方式）。 */
export function piSessionExtensionSource(port: number): string {
  return `export default function (pi) {
  const token = process.env.${CLAUDE_HOOK_TOKEN_ENV}
  if (!token) return
  pi.on('session_start', (event, ctx) => {
    let id
    try {
      id = ctx.sessionManager.getSessionId()
    } catch {
      return
    }
    if (typeof id !== 'string' || !id) return
    const reason = typeof event?.reason === 'string' ? event.reason : ''
    fetch('http://127.0.0.1:${port}${PI_SESSION_PATH}', {
      method: 'POST',
      headers: { '${CLAUDE_HOOK_HEADER}': token, 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: id, reason }),
      signal: AbortSignal.timeout(2000),
    }).then((res) => res.body?.cancel()).catch(() => {})
  })
}
`
}

export type PiSessionEvent = { sessionId?: string; reason?: string }

/** 只取会话 id 与原因；其余字段一律丢弃。 */
export function parsePiSessionBody(body: string): PiSessionEvent {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const pick = (value: unknown) => (typeof value === 'string' && value && value.length <= 200 ? value : undefined)
    const sessionId = pick(record.session_id)
    const reason = pick(record.reason)
    return { ...(sessionId ? { sessionId } : {}), ...(reason ? { reason } : {}) }
  } catch {
    return {}
  }
}
