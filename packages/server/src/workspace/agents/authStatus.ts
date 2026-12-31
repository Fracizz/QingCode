import { execFile } from 'node:child_process'
import { AGENT_AUTH_STATUS_MAX_AGE_MS, type AgentAccountDetails, type AgentAuthStatus, type AgentKind, type ServerResult } from '@qn/protocol'
import { agentConfigEnv, parseAgentConfigDir } from '../../agentHost'
import { asRecord } from '../../agentV2'
import { resolveClaudeExecutable } from '../../claude/resolve'
import { resolveCodexCliCommand, wrapCommand, type CodexHost } from '../../codexHost'
import { withCompanionNode } from '../../nodePath'
import { resolvePiExecutable } from '../../pi/resolve'

type Command = { command: string; args: string[]; windowsVerbatimArguments?: boolean }
type Output = { code: number; stdout: string; stderr: string }

const TIMEOUT_MS = 3_000
const MAX_CACHED_READINGS = 64
const RUNTIME_KEYS = {
  codex: ['codexPath', 'codexHome'],
  claude: ['claudePath', 'claudeConfigDir'],
  pi: ['piPath'],
} as const

function run(spec: Command, env: NodeJS.ProcessEnv): Promise<Output | null> {
  return new Promise((resolve) => {
    const child = execFile(spec.command, spec.args, {
      env: withCompanionNode(env, spec.command),
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    }, (error, stdout, stderr) => {
      const code = error ? error.code : 0
      resolve(typeof code === 'number' ? { code, stdout, stderr } : null)
    })
    child.stdin?.end()
  })
}

export function parseAuthStatus(agent: AgentKind, output: Output | null): AgentAuthStatus {
  if (!output) return 'unknown'
  if (agent === 'codex') {
    const lines = `${output.stdout}\n${output.stderr}`.split(/\r?\n/)
    if (output.code === 1 && lines.includes('Not logged in')) return 'required'
    if (output.code !== 0) return 'unknown'
    if (lines.includes('Logged in using ChatGPT')) return 'loggedIn'
    if (lines.some((line) => /^(API key configured\b|Logged in using an API key\b)/.test(line))) return 'apiKey'
    return 'configured'
  }
  let data: ReturnType<typeof asRecord>
  try {
    data = asRecord(JSON.parse(output.stdout))
  } catch {
    return 'unknown'
  }
  if (agent === 'pi') {
    if (data?.reason === 'provider_not_found') return 'unknown'
    if (output.code === 0 && data?.status === 'ready') return 'configured'
    if ((output.code === 1 && data?.status === 'not_ready') || (output.code === 2 && data?.status === 'invalid')) return 'required'
    return 'unknown'
  }
  if (output.code === 1 && data?.loggedIn === false && data.authMethod === 'none') return 'required'
  if (output.code !== 0 || data?.loggedIn !== true) return 'unknown'
  if (data.authMethod === 'claude.ai') return 'loggedIn'
  if (data.authMethod === 'api_key' || data.authMethod === 'api_key_helper') return 'apiKey'
  return 'configured'
}

function atLeastVersion(output: Output | null, major: number, minor: number, patch: number): boolean {
  const version = output?.code === 0 && /^\s*(\d+)\.(\d+)\.(\d+)(?=\s|$)/.exec(output.stdout)
  if (!version) return false
  const actualMajor = Number(version[1])
  const actualMinor = Number(version[2])
  const actualPatch = Number(version[3])
  if (actualMajor !== major) return actualMajor > major
  if (actualMinor !== minor) return actualMinor > minor
  return actualPatch >= patch
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 254 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() || undefined : undefined
}

function profile(email: unknown, plan: unknown, org: unknown) {
  const address = label(email)
  const subscription = label(plan)
  const organization = label(org)
  return {
    ...(address && /^[^@\s]+@[^@\s]+$/.test(address) ? { email: address } : {}),
    ...(subscription ? { plan: subscription } : {}),
    ...(organization ? { organization } : {}),
  }
}

export function codexDetails(raw: unknown): AgentAccountDetails {
  const result = asRecord(raw)
  const account = asRecord(result?.account)
  if (account?.type === 'chatgpt') return { status: 'loggedIn', method: 'ChatGPT',
    ...profile(account.email, account.planType, account.workspaceName) }
  if (account?.type === 'apiKey') return { status: 'apiKey' }
  if (account) return { status: 'configured', ...(account.type === 'amazonBedrock' ? { method: 'Amazon Bedrock' }
    : account.type === 'gcp' ? { method: 'Google Cloud' } : {}) }
  if (result?.account === null && typeof result.requiresOpenaiAuth === 'boolean') {
    return { status: result.requiresOpenaiAuth ? 'required' : 'notRequired' }
  }
  return { status: 'unknown' }
}

export function cliDetails(agent: AgentKind, output: Output | null): AgentAccountDetails {
  const status = parseAuthStatus(agent, output)
  if (!output || (status !== 'loggedIn' && status !== 'configured')) return { status }
  if (agent === 'codex') return { status, ...(status === 'loggedIn' ? { method: 'ChatGPT' } : {}) }
  const data = asRecord(JSON.parse(output.stdout))
  if (agent === 'claude') {
    if (status === 'loggedIn') return { status, method: 'Claude.ai',
      ...profile(data?.email, data?.subscriptionType, data?.orgName) }
    if (data?.authMethod === 'oauth_token') return { status, method: 'OAuth' }
    return { status }
  }
  if (data?.authType === 'oauth') return { status, method: 'OAuth' }
  if (data?.authType === 'api_key') return { status: 'apiKey' }
  return { status }
}

async function check(agent: AgentKind, path: string | undefined, directory: string | undefined, provider: string | undefined, codex?: CodexHost, details = false): Promise<AgentAccountDetails> {
  const parse = (kind: AgentKind, output: Output | null) => details
    ? cliDetails(kind, output) : { status: parseAuthStatus(kind, output) }
  if (agent === 'codex') {
    if (details && codex) {
      const { raw, outOfSync } = await codex.readDisplayAccount(path, directory)
      const account = codexDetails(raw)
      if (outOfSync) account.outOfSync = true
      if (account.status !== 'unknown') return account
    } else {
      const active = await codex?.readAuthStatus(path, directory)?.catch(() => undefined)
      if (active && active !== 'unknown') return { status: active }
    }
    const env = agentConfigEnv(process.env, 'CODEX_HOME', directory)
    return parse(agent, await run(resolveCodexCliCommand(['login', 'status'], path), env))
  }
  if (agent === 'claude') {
    const env = agentConfigEnv(process.env, 'CLAUDE_CONFIG_DIR', directory)
    const { path: file } = resolveClaudeExecutable(path, { versionOf: () => 'unknown' })
    // 旧版可能把未知子命令当成提示词。先以官方版本号确认支持。
    if (!atLeastVersion(await run({ command: file, args: ['--version'] }, env), 2, 1, 268)) return { status: 'unknown' }
    return parse(agent, await run({ command: file, args: ['auth', 'status', '--json'] }, env))
  }
  if (!provider) return { status: 'providerRequired' }
  const executable = resolvePiExecutable(path, { versionOf: () => 'unknown' })
  const command = (args: string[]) => executable.shell
    ? wrapCommand(executable.path, args)
    : { command: executable.command, args: [...executable.args, ...args] }
  const env = process.env
  if (!atLeastVersion(await run(command(['--version']), env), 1, 6, 0)) return { status: 'unknown' }
  return parse(agent, await run(command(['auth', 'check', '--provider', provider, '--json', '--no-refresh', '--offline']), env))
}

export function createAgentAuthProbe() {
  const pending = new Map<AgentKind, { key: string; details: boolean; result: Promise<AgentAccountDetails> }>()
  const readings = new Map<string, { status: AgentAuthStatus; expiresAt: number }>()
  return async (agent: AgentKind, params: Record<string, unknown>, direct: boolean, codex?: CodexHost): Promise<ServerResult<'agent.authStatus'>> => {
    const [pathKey, dirKey] = RUNTIME_KEYS[agent]
    const rawPath = params[pathKey]
    const rawDir = dirKey ? params[dirKey] : undefined
    // 仅持主 token 的连接可向 daemon 指定要启动的程序或配置目录。
    if (direct && (rawPath !== undefined || rawDir !== undefined)) return { status: 'unknown' }
    const path = typeof rawPath === 'string' ? rawPath.trim() || undefined : undefined
    if ((rawPath !== undefined && typeof rawPath !== 'string') || path?.startsWith('[') || path?.includes('\0')) {
      return { status: 'unknown' }
    }
    const directory = dirKey ? parseAgentConfigDir(rawDir, agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR') : undefined
    const provider = typeof params.provider === 'string' ? params.provider.trim() || undefined : undefined
    if (agent === 'pi' && provider && !/^[a-z\d][a-z\d._-]{0,127}$/i.test(provider)) return { status: 'unknown' }
    const key = JSON.stringify([agent, path, directory, agent === 'pi' ? provider : undefined])
    const details = params.details === true
    const active = pending.get(agent)
    if (active?.key === key) {
      const previous = await active.result
      if (!details) return { status: previous.status }
      if (active.details && !params.force) return previous
    }
    const cached = readings.get(key)
    const now = Date.now()
    if (!details && params.force !== true && cached && cached.expiresAt > now) {
      return { status: cached.status, cacheForMs: cached.expiresAt - now }
    }
    if (pending.has(agent)) return { status: 'unknown' }

    readings.delete(key)
    const result = check(agent, path, directory, provider, codex, details)
      .catch((): AgentAccountDetails => ({ status: 'unknown' })).then((reading) => {
        const { status } = reading
        pending.delete(agent)
        if (status === 'unknown') return reading
        // 提供方和配置由调用方指定，只保留最近完成的一批结果。
        if (readings.size >= MAX_CACHED_READINGS) {
          const oldest = readings.keys().next().value
          if (oldest !== undefined) readings.delete(oldest)
        }
        readings.set(key, { status, expiresAt: Date.now() + AGENT_AUTH_STATUS_MAX_AGE_MS })
        return reading
      })
    pending.set(agent, { key, details, result })
    return details ? result : { status: (await result).status }
  }
}
