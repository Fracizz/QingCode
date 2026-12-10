import { agentInstallArgs } from '@qn/protocol'
import type { AgentInstallSource, AgentKind, AgentUpdateInfo } from '@qn/protocol'
import { buildNpmCommand, type NpmCommand } from './installLogic'
import { compareVersions, isNewerVersion, parseUpdatesParams, type UpdatesParams } from './updatesLogic'

// agent.update 的纯逻辑：参数校验、命令白名单拼装、成败判定、输出清理。
// 命令只来自常量表与已解析的可执行文件路径，不接受用户输入的命令（合规 §7、R5）。

export type UpdateParams = UpdatesParams & { agent: AgentKind }

export function parseUpdateParams(raw: unknown): UpdateParams | null {
  const base = parseUpdatesParams(raw)
  if (!base) return null
  const agent = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).agent : undefined
  if (agent !== 'codex' && agent !== 'claude' && agent !== 'pi') return null
  return { ...base, agent }
}

export type UpdatePlan = {
  /** 与确认框一致的完整命令文本 */
  text: string
  /** 实际 spawn 的命令与参数（Windows 的 .cmd 已经包装为 cmd.exe） */
  spec: NpmCommand
}

/**
 * 按识别出的安装方式给出要执行的命令；不可执行返回 null。
 * npm 与 agent.install 完全相同；native 与 codex 自更新直接调用已解析的可执行文件。
 */
export function planUpdate(
  info: Pick<AgentUpdateInfo, 'agent' | 'method' | 'command' | 'runnable'>,
  executable: string,
  npm: string,
  source: AgentInstallSource,
  platform: string,
  comspec?: string,
): UpdatePlan | null {
  if (!info.runnable || !info.command) return null
  if (info.method === 'npm') {
    return { text: info.command, spec: buildNpmCommand(npm, agentInstallArgs(info.agent, source), platform, comspec) }
  }
  if (info.command === 'claude update' || info.command === 'codex update') {
    return { text: info.command, spec: buildNpmCommand(executable, ['update'], platform, comspec) }
  }
  return null
}

/** 达到 latest（latest 未知时高于升级前）即成功；版本读不到一律算失败。 */
export function judgeUpdate(before: string | undefined, after: string | undefined, latest: string | undefined): boolean {
  if (!after) return false
  if (latest) {
    const cmp = compareVersions(after, latest)
    if (cmp !== null) return cmp >= 0
  }
  return before !== undefined && isNewerVersion(after, before)
}

// eslint-disable-next-line no-control-regex
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const OTHER_ESC = /\x1b[@-Z\\-_]/g

export const UPDATE_OUTPUT_MAX_BYTES = 4096

/** 去掉终端控制序列，进度条的回车只保留最后一次刷新，再取末尾 4 KiB（按字节，不切断多字节字符）。 */
export function tailUpdateOutput(raw: string, maxBytes = UPDATE_OUTPUT_MAX_BYTES): string {
  const text = raw.replace(OSC, '').replace(CSI, '').replace(OTHER_ESC, '')
    .split(/\r?\n/)
    .map((line) => line.slice(line.lastIndexOf('\r') + 1).trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let start = buffer.length - maxBytes
  // 落在多字节字符中间时向后挪到字符边界。
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1
  return buffer.subarray(start).toString('utf8')
}
