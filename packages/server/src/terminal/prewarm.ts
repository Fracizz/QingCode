// 终端预热的纯逻辑：规格签名、路径比较、声明差集、过期与 LRU、异常退出退避。不碰任何 IO。
import type { ScheduleRuntime, TermAgentLaunch } from '@qn/protocol'

/** 声明有效期；客户端每 5 分钟续一次。 */
export const PREWARM_TTL_MS = 10 * 60 * 1000
/** 同时保留的 cwd 声明上限。 */
export const PREWARM_MAX_CWDS = 2
/** 进程异常退出后的重试退避；用尽后不再重试，直到下次声明。 */
export const PREWARM_RETRY_DELAYS_MS: readonly number[] = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000]

/** 普通 Shell 的规格：隐藏终端一律用默认 Shell、默认尺寸、无自定义 env。 */
export const SHELL_SPEC = 'shell'
const AGENT_SPEC_PREFIX = 'agent:'

/** 递归排序对象键，让 kind + runtime 的 JSON 与字段先后顺序无关。 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`
}

/** Agent 规格取 kind、runtime 与新会话的模型和强度；from/fork 属于一次性启动，不参与预热。 */
export function agentSpec(agent: TermAgentLaunch): string {
  return `${AGENT_SPEC_PREFIX}${canonicalJson({ kind: agent.kind, runtime: agent.runtime ?? {}, model: agent.model, effort: agent.effort })}`
}

/** 声明转成去重后的规格集合；同一 cwd 每个规格最多一个隐藏终端。 */
export function desiredSpecs(shell: boolean, agents: readonly TermAgentLaunch[]): string[] {
  const specs = agents.map(agentSpec)
  if (shell) specs.unshift(SHELL_SPEC)
  return [...new Set(specs)]
}

/** term.open 能否领取预热条目：带 from/fork 的启动计划不属于可复用规格。 */
export function claimSpec(agent?: TermAgentLaunch): string | null {
  if (!agent) return SHELL_SPEC
  if (agent.from !== undefined || agent.fork !== undefined) return null
  return agentSpec(agent)
}

/** 与手机网关一致：Windows 忽略大小写与分隔符差异，POSIX 只规整 . 与 ..。 */
export function prewarmPathKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32'
  const value = windows ? cwd.replace(/^\/(?=[A-Za-z]:[\\/])/, '').replace(/\\/g, '/') : cwd
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return windows ? parts.join('/').toLowerCase() : `/${parts.join('/')}`
}

export interface SpecDiff {
  add: string[]
  keep: string[]
  remove: string[]
}

/** 声明式差集：仍需要的保留，不再需要的结束，缺少的异步补齐。 */
export function diffSpecs(desired: readonly string[], existing: readonly string[]): SpecDiff {
  const want = new Set(desired)
  const have = new Set(existing)
  return {
    add: desired.filter((spec) => !have.has(spec)),
    keep: existing.filter((spec) => want.has(spec)),
    remove: existing.filter((spec) => !want.has(spec)),
  }
}

export interface PrewarmDeclarationState {
  key: string
  cwd: string
  specs: string[]
  declaredAt: number
}

export function isExpired(declaredAt: number, now: number, ttlMs: number = PREWARM_TTL_MS): boolean {
  return now - declaredAt >= ttlMs
}

export interface PrewarmPlanResult {
  declarations: PrewarmDeclarationState[]
  /** 声明被清除（过期、LRU 挤出或显式清空）的 cwd，需结束其全部条目。 */
  closedKeys: string[]
}

/**
 * 声明式计划：先清过期，再按声明时刻挤出最久未声明的 cwd；空集合直接清除该 cwd。
 * 重新声明同一个 cwd 时续上旧条目，不把它列入 closedKeys。
 */
export function planDeclarations(
  current: readonly PrewarmDeclarationState[],
  next: { key: string; cwd: string; specs: readonly string[]; at: number },
  options: { ttlMs?: number; maxCwds?: number } = {},
): PrewarmPlanResult {
  const ttl = options.ttlMs ?? PREWARM_TTL_MS
  const max = Math.max(1, options.maxCwds ?? PREWARM_MAX_CWDS)
  const active = current.filter((item) => !isExpired(item.declaredAt, next.at, ttl))
  const closedKeys = current
    .filter((item) => isExpired(item.declaredAt, next.at, ttl) && item.key !== next.key)
    .map((item) => item.key)
  if (next.specs.length === 0) {
    if (active.some((item) => item.key === next.key)) closedKeys.push(next.key)
    return { declarations: active.filter((item) => item.key !== next.key), closedKeys }
  }
  const rest = active.filter((item) => item.key !== next.key)
  const declarations: PrewarmDeclarationState[] = [
    ...rest,
    { key: next.key, cwd: next.cwd, specs: [...next.specs], declaredAt: next.at },
  ]
  while (declarations.length > max) {
    // declaredAt 最小的先淘汰；同一刻按原顺序，刚声明的 cwd 排在最后。
    let oldest = 0
    for (let index = 1; index < declarations.length; index++) {
      if (declarations[index]!.declaredAt < declarations[oldest]!.declaredAt) oldest = index
    }
    const [evicted] = declarations.splice(oldest, 1)
    if (evicted) closedKeys.push(evicted.key)
  }
  return { declarations, closedKeys }
}

/** 第 n 次连续异常退出后的等待毫秒数；退避表用尽返回 null，等下次声明。 */
export function prewarmRetryDelay(failures: number): number | null {
  return PREWARM_RETRY_DELAYS_MS[failures - 1] ?? null
}

// ---- 跨项目 CLI 预热（docs/agent-adapters.md §2.2）----
// 支持会话内切换目录的 CLI 在 QingCode 专用空目录预先启动，领取时用 `/cd` 切到目标项目并核对。
// Claude Code 的 `/cd` 会把会话连同记录一起移到新目录（2.1.337 实测）；Codex、pi 未确认有等价命令，仍按项目预热。

/** 可跨项目预热的 Agent。 */
export const ROAMING_AGENT_KINDS: ReadonlySet<string> = new Set(['claude'])
/** 跨项目条目的内部键，不会与规整后的路径冲突。 */
export const ROAMING_KEY = '\0roaming'
/** 所有项目都撤销声明后，跨项目条目再保留这么久：切换项目时先撤旧声明再发新声明，不应杀掉已就绪的 CLI。 */
export const ROAMING_GRACE_MS = 15 * 1000
/** 输出静止这么久且启动满 ROAMING_MIN_AGE_MS 才视为可输入。 */
export const ROAMING_QUIET_MS = 1000
export const ROAMING_MIN_AGE_MS = 2000
/** 已画出 Claude 输入提示符时只等一轮重绘，免受启动后状态栏刷新影响。 */
export const ROAMING_PROMPT_QUIET_MS = 300
/** 输入 `/cd` 与回车之间的间隔：一次写入会被 CLI 当作粘贴，回车只换行不提交。 */
export const ROAMING_SUBMIT_DELAY_MS = 300
/** 等待切换确认的上限，超时结束该进程并在目标目录正常启动。 */
export const ROAMING_CD_TIMEOUT_MS = 5000
/** 跨项目条目正在启动（如刚被领取后补位）时，打开终端最多等它就绪这么久，再回退为正常启动。 */
export const ROAMING_WAIT_MS = 10 * 1000
export const ROAMING_WAIT_POLL_MS = 200
/** 续接时等待 CLI 换到原会话的上限（含加载会话记录），超时结束该进程，在目标目录正常启动。 */
export const ROAMING_RESUME_TIMEOUT_MS = 10 * 1000
/** 分支时等待 CLI 换到新会话的上限（含复制原会话记录），超时结束该进程，在目标目录正常启动。 */
export const ROAMING_BRANCH_TIMEOUT_MS = 15 * 1000
/** 续接刚完成时界面还在重绘；输出静止这么久才提交 `/branch`，等不到就按上限继续。 */
export const ROAMING_BRANCH_QUIET_MS = 400
export const ROAMING_BRANCH_QUIET_TIMEOUT_MS = 5 * 1000
/** 分支命令；官方 `/branch` 不接受参数，新会话名由 CLI 按原标题加「(Branch)」生成。 */
export const ROAMING_BRANCH_COMMAND = '/branch'
/** `/branch` 的最低 CLI 版本：官方 CHANGELOG 自 2.1.292 起记载该命令，更早的版本未确认。 */
export const ROAMING_BRANCH_FIRST_VERSION = '2.1.292'

/** 定时额度预热：等 CLI 就绪、确认提交和等一轮结束的上限。 */
export const WARMUP_READY_TIMEOUT_MS = 60 * 1000
export const WARMUP_SUBMIT_TIMEOUT_MS = 15 * 1000
export const WARMUP_TURN_TIMEOUT_MS = 5 * 60 * 1000

/**
 * 定时额度预热的结果：unavailable 无法启动 CLI；needsUser 停在登录等需要用户处理的提示；
 * unconfirmed 没有确认提示词已提交；exited 为 CLI 中途退出或被停止。
 */
export type ClaudeWarmupOutcome =
  | 'completed' | 'rateLimited' | 'turnFailed' | 'unavailable' | 'needsUser' | 'unconfirmed' | 'timeout' | 'exited'

export interface ClaudeWarmupOptions {
  runtime: ScheduleRuntime
  prompt: string
  signal: AbortSignal
  /** 一轮完成后、结束 CLI 之前调用：状态栏要等回复后才上报额度。 */
  onCompleted?: () => Promise<void>
}

export function isRoamingAgent(agent: TermAgentLaunch | undefined): boolean {
  return !!agent && ROAMING_AGENT_KINDS.has(agent.kind)
}

/**
 * 从原会话启动（带 from，续接或分支）能否领取跨项目条目：领取后先 `/cd` 再 `/resume <id>`，
 * 分支再提交一次 `/branch`，都省掉 CLI 冷启动。
 * 只限 Claude：它的 `/resume` 接受会话 id，`/branch` 从当前会话分出新会话，
 * 两次切换都由 SessionStart Hook 带回的会话 id 确认（`/resume` 2.1.340、`/branch` 2.1.346 实测）。
 * `/branch` 的版本门槛另见 ROAMING_BRANCH_FIRST_VERSION，由 manager 按本次预热进程的 CLI 版本判断。
 */
export function roamingResumeSpec(agent: TermAgentLaunch | undefined): string | null {
  if (!agent || !ROAMING_AGENT_KINDS.has(agent.kind) || !agent.from) return null
  return agentSpec(agent)
}

/** 续接命令；会话 id 已按 isAgentSessionId 校验，只含字母、数字与少量分隔符。 */
export function roamingResumeCommand(sessionId: string): string {
  return `/resume ${sessionId}`
}

/** 去掉终端控制序列；光标右移按空格计，保留可读文本供提示识别。 */
export function terminalPlainText(text: string): string {
  return text
    .replace(/\x1b\[(\d*)C/g, (_, n: string) => ' '.repeat(Math.min(Number(n || 1), 200)))
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_()][0-9A-Za-z]?/g, '')
}

/** 去掉空白并转小写：TUI 重绘会把空格换成光标移动，比较前统一压平。 */
function compact(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase()
}

/** 切换命令里的目录：含引号、空白或控制字符时不走跨项目领取，回退为正常启动。 */
export function roamingCdCommand(cwd: string): string | null {
  if (!cwd || /[\s"'`\x00-\x1f\x7f]/.test(cwd)) return null
  return `/cd ${cwd}`
}

/** CLI 界面是否已渲染出可见文字（输出里除控制序列外还有内容）。 */
export function hasVisibleText(plain: string): boolean {
  return compact(plain).length > 0
}

/** Claude 欢迎屏已经绘制输入区时，启动阶段无需等满通用的静止时间。 */
export function hasRoamingInputPrompt(plain: string): boolean {
  const text = compact(plain)
  const banner = text.lastIndexOf('claudecode')
  return banner >= 0 && text.indexOf('❯', banner) >= 0 && !isTrustPrompt(plain)
}

/** 专用空目录的首次信任提示；只在该目录自动确认，目标项目的信任提示交给用户。 */
export function isTrustPrompt(plain: string): boolean {
  const text = compact(plain)
  return text.includes('trustthisfolder') || text.includes('trustthefilesinthisfolder')
}

/** 信任菜单最多按几次「下」去找「是」；超出说明菜单不认识，停止代答。 */
export const ROAMING_TRUST_MAX_MOVES = 3
const KEY_DOWN = '\x1b[B'

/**
 * 专用空目录信任菜单的下一步按键：光标在「是」时回车，在「否」时先下移。
 * 旧版 CLI 默认选中「1. Yes, proceed」；2.1.347 起默认选中「No, exit」，直接回车会退出 CLI。
 * 认不出当前选项时返回 null，不代答。
 */
export function roamingTrustKey(plain: string): '\r' | typeof KEY_DOWN | null {
  if (!isTrustPrompt(plain)) return null
  const index = plain.lastIndexOf('❯')
  if (index < 0) return null
  const choice = compact(plain.slice(index + 1))
  if (/^(?:\d+\.)?yes/.test(choice)) return '\r'
  if (/^(?:\d+\.)?no/.test(choice)) return KEY_DOWN
  return null
}

/** `/cd` 切到未信任目录时 CLI 先询问是否信任；这是用户项目的信任，不代答，立即放弃领取。 */
export function isMoveTrustPrompt(plain: string): boolean {
  const text = compact(plain)
  return text.includes('isthisadirectoryyoucreatedoroneyoutrust') || text.includes('yes,movehere')
}

/** 登录、升级等需要用户处理的提示：遇到就不领取，也不代答。 */
export function needsUser(plain: string): boolean {
  const text = compact(plain)
  return text.includes('/login') || text.includes('selectloginmethod') || text.includes('invalidapikey')
}

function cwdForCompare(cwd: string, platform: NodeJS.Platform): string {
  const value = compact(cwd).replace(/[\\/]+$/, '')
  return platform === 'win32' ? value.replace(/\\/g, '/') : value
}

/** CLI 回显「Moved to <目录>」且目录与目标一致才算切换成功。 */
export function roamingMoveConfirmed(plain: string, cwd: string, platform: NodeJS.Platform = process.platform): boolean {
  let text = compact(plain)
  if (platform === 'win32') text = text.replace(/\\/g, '/')
  const index = text.lastIndexOf('movedto')
  if (index < 0) return false
  const rest = text.slice(index + 'movedto'.length)
  const target = cwdForCompare(cwd, platform)
  // 目标之后紧跟路径字符说明是另一个更长的目录（/work/repo 与 /work/repo2）。
  return rest.startsWith(target) && !/^[\p{L}\p{N}._~+@#$%&-]/u.test(rest.slice(target.length))
}
