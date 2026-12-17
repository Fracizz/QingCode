import { tmpdir } from 'node:os'
import type { Options } from '@anthropic-ai/claude-agent-sdk'

const PROBE_TIMEOUT_MS = 10_000

interface ProbeQuery {
  supportedModels?(): Promise<unknown[]>
  close(): void
}

/**
 * 只读取一次 CLI 的模型表（适配规范 R9 的只读例外）：只做 SDK 初始化，不发送 prompt，因此不产生模型调用。
 * 保留用户设置以识别自定义模型，关闭 hooks、MCP、工具、会话落盘和自动更新，避免只读查询带来副作用。
 */
export async function probeClaudeModels(
  query: (params: { prompt: AsyncIterable<never>; options: Options }) => ProbeQuery,
  executable: string,
  env: Record<string, string>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<unknown[]> {
  let finish = (): void => {}
  const finished = new Promise<void>((resolve) => { finish = resolve })
  // 输入流保持打开且始终为空，读完后随 query 一起结束。
  // eslint-disable-next-line require-yield
  const prompt = (async function* (): AsyncGenerator<never> { await finished })()
  const running = query({
    prompt,
    options: {
      cwd: tmpdir(),
      pathToClaudeCodeExecutable: executable,
      env: { ...env, DISABLE_AUTOUPDATER: '1' },
      settingSources: ['user'],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      mcpServers: {},
      tools: [],
      persistSession: false,
      stderr: () => {},
    },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (!running.supportedModels) return []
    return await Promise.race([
      running.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('读取超时')), timeoutMs) // i18n-ignore: 仅进日志
      }),
    ])
  } finally {
    clearTimeout(timer)
    finish()
    running.close()
  }
}
