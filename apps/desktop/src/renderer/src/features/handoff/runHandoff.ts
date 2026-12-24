import { readConversationMarkdown, readTerminalConversationMarkdown, t, type TerminalChatRpc } from '@qn/codex-client'
import { agentChatEnabled } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { agentLabel, sessionKey } from '../../lib/agents'
import { uploadToTarget } from '../../lib/attachmentIo'
import { MAX_FILE_BYTES, sanitizeFileName } from '../../lib/attachments'
import { call } from '../../lib/backend'
import { targetDisplayName } from '../../components/targetName'
import { composerDraftKey, useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { useSettings } from '../settings/settingsStore'
import { openDraft } from '../terminal/dockState'
import { offerHandoffDraft, type HandoffRequest } from './handoffStore'
import { transferCode, type CodeTransfer } from './transferCode'

export type HandoffStep = 'read' | 'pack' | 'copy' | 'restore' | 'upload'

/** 附件有大小上限，过长的记录保留最近的部分。按 UTF-8 单字最多 3 字节估算（代理对按两个单元计）。 */
const MAX_TRANSCRIPT_CHARS = Math.floor(MAX_FILE_BYTES / 3) - 1024

async function readTranscript({ project, agent, threadId, title, termId }: HandoffRequest, signal: AbortSignal): Promise<string> {
  const { targetId } = project
  const chat = agentChatEnabled(agent, useSettings.getState().settings.agents[targetId]?.[agent])
  let content: string | null
  if (termId) {
    content = await readTerminalConversationMarkdown({
      read: (params) => call('server.req', { targetId, method: 'term.chatRead', params }) as ReturnType<TerminalChatRpc['read']>,
      termId, sessionId: threadId, title, agent: agentLabel(agent),
    })
  } else {
    if (!chat) throw new Error(t('请先在终端中打开这个对话，再迁移'))
    const ready = await useCodex.getState().ensureOpen(targetId, agent)
    const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
    if (!ready || !session?.opened) throw new Error(session?.openError ?? t('请先连接当前 Agent'))
    // 界面里的消息窗口可能不完整，直接从目标读取全部历史。
    content = await readConversationMarkdown({ rpc: session.rpc, threadId, title, agent: agentLabel(agent), isCurrent: () => !signal.aborted })
  }
  signal.throwIfAborted()
  if (!content) throw new Error(t('当前对话没有可迁移的消息'))
  return content.length > MAX_TRANSCRIPT_CHARS
    ? `> ${t('较早的内容因长度限制已省略')}\n\n${content.slice(-MAX_TRANSCRIPT_CHARS)}` : content
}

export function handoffMessage({ title, host, sourcePath, destPath, code }: {
  title: string
  host: string
  sourcePath: string
  destPath: string
  code: CodeTransfer | null
}): string {
  const lines = [
    t('继续「{title}」这个对话，它从「{host}」迁移而来。完整记录见附件，请先读完再继续。', { title, host }),
    t('记录里的路径 {from} 对应现在的 {to}。', { from: sourcePath, to: destPath }),
  ]
  if (code) {
    const { branch, dirty, skipped } = code.package
    lines.push(branch ? t('代码来自分支 {branch}，已放在新的独立工作区。', { branch }) : t('代码已放在新的独立工作区。'))
    if (dirty) lines.push(t('原来未提交的改动已带过来，在这里都显示为未暂存。'))
    if (skipped.length) lines.push(t('以下内容没有带过来：{paths}', { paths: skipped.slice(0, 10).join(t('、')) + (skipped.length > 10 ? ' …' : '') }))
  } else {
    lines.push(t('代码没有随对话迁移，请以当前目录的文件为准。'))
  }
  return `${lines.join('\n')}\n\n`
}

/** 迁移完成后停在目标项目的新对话草稿，由用户核对后发送。源对话与源代码保持不变。 */
export async function runHandoff({ id, request, dest, withCode, signal, onProgress }: {
  id: string
  request: HandoffRequest
  dest: Project
  withCode: boolean
  signal: AbortSignal
  onProgress: (step: HandoffStep, percent?: number) => void
}): Promise<void> {
  const { project: source, agent, title } = request
  onProgress('read')
  // 先确认目标能运行同一个 Agent，避免搬完代码才发现无法继续。
  if (!await useCodex.getState().ensureOpen(dest.targetId, agent)) {
    throw new Error(useCodex.getState().sessions[sessionKey(dest.targetId, agent)]?.openError
      ?? t('目标主机上的 {agent} 不可用', { agent: agentLabel(agent) }))
  }
  signal.throwIfAborted()
  const transcript = await readTranscript(request, signal)
  const code = withCode ? await transferCode({ id, source, dest, signal, onProgress }) : null

  // 从这里起目标上已有新工作区，不再响应取消，直接完成收尾。
  onProgress('upload')
  const name = `${sanitizeFileName(title).slice(0, 60)}.md`
  const file = new File([transcript], name, { type: 'text/markdown' })
  const path = await uploadToTarget(dest.targetId, file)

  const projects = useProjects.getState()
  const worktreeCwd = code && (code.worktree.projectCwd ?? code.worktree.cwd)
  let opened: Project = dest
  useTargets.getState().select(dest.targetId)
  if (worktreeCwd) {
    const saved = await projects.add(dest.targetId, worktreeCwd, true, `${dest.name} · ${title}`.slice(0, 80))
    if (!saved) throw new Error(t('独立工作区已创建，但添加项目失败。可从列表重新打开。'))
    opened = saved
  } else {
    await projects.select(dest)
  }
  projects.setExpanded(opened, true)
  openDraft(agent)
  const host = useTargets.getState().targets.find((target) => target.id === source.targetId)
  offerHandoffDraft(composerDraftKey({ ...useCodex.getState(), currentTargetId: opened.targetId, currentCwd: opened.path, currentThreadId: null }), {
    text: handoffMessage({ title, host: host ? targetDisplayName(host) : source.targetId, sourcePath: source.path, destPath: opened.path, code }),
    file: { name, path, size: file.size },
  })
}
