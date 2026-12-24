import { AGENT_CAPABILITIES, type AgentKind } from '@qn/protocol'
import { readConversationStoragePath, readTerminalConversationMarkdown, t, type TerminalChatRpc } from '@qn/codex-client'
import { Copy, FileText, GitBranch, MessageSquarePlus, MoreHorizontal, RotateCcw, SquareTerminal } from 'lucide-react'
import { useState } from 'react'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../components/primitives'
import { ChatWidthMenuGroup } from '../../components/ChatWidthMenuGroup'
import { IconButton } from '../../components/ui'
import { agentLabel, sessionKey } from '../../lib/agents'
import { call } from '../../lib/backend'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'

/** 与主聊「对话操作」一致的复制入口。只读会话记录和存储路径，未启用 SDK 时同样可用。 */
export function TerminalConversationMenu({ targetId, agent, termId, sessionId, title, fork, newShell, rewind, side, sideExists, widthOptions = false }: {
  targetId: string
  agent: AgentKind
  termId: string
  sessionId: string
  title: () => string | undefined
  fork?: () => void
  newShell?: () => void
  rewind?: () => void
  /** 开启侧边对话，已有侧聊时再开一个。 */
  side?: () => void
  sideExists?: boolean
  /** 显示聊天宽度选项。侧聊沿用主聊设置，不提供入口。 */
  widthOptions?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const copy = async (format: 'markdown' | 'storagePath') => {
    if (busy) return
    setBusy(true)
    const notice = (text: string) => useCodex.setState({ notice: text })
    const readStoragePath = async () => {
      if (!await useCodex.getState().ensureOpen(targetId, agent)) throw new Error(t('请先连接当前 Agent'))
      const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
      const rpc = session?.opened ? session.rpc : undefined
      return readConversationStoragePath(rpc, sessionId, agent)
    }
    try {
      const content = format === 'storagePath' ? await readStoragePath() : await readTerminalConversationMarkdown({
        read: (params) => call('server.req', { targetId, method: 'term.chatRead', params }) as ReturnType<TerminalChatRpc['read']>,
        termId, sessionId, title: title() || t('未命名对话'), agent: agentLabel(agent),
      })
      if (!content) {
        notice(format === 'storagePath' ? t('当前对话没有可用的存储路径') : t('当前对话没有可复制的消息'))
        return
      }
      const copied = await copyText(content)
      notice(!copied ? t('复制失败') : format === 'storagePath' ? t('已复制对话存储路径') : t('已复制完整对话 Markdown'))
    } catch (error) {
      notice(friendlyError(error, t('复制失败')))
    } finally {
      setBusy(false)
    }
  }
  return <Menu>
    <MenuTrigger asChild>
      <IconButton size="sm" label={t('对话操作')}><MoreHorizontal size={14} aria-hidden /></IconButton>
    </MenuTrigger>
    <MenuContent align="end">
      {fork && <MenuItem icon={<GitBranch size={14} />} onSelect={fork}>{t('创建分支对话')}</MenuItem>}
      {newShell && <MenuItem icon={<SquareTerminal size={14} />} onSelect={newShell}>{t('新建终端')}</MenuItem>}
      {rewind && <MenuItem icon={<RotateCcw size={14} />} onSelect={rewind}
        data-qn-tip={t('在终端选择历史消息和恢复范围。恢复代码会修改工作目录中的文件。')}>{t('打开回退菜单')}</MenuItem>}
      {side && <MenuItem icon={<MessageSquarePlus size={14} />} onSelect={side}>{sideExists ? t('新建侧边对话') : t('开启侧边对话')}</MenuItem>}
      <MenuItem icon={<Copy size={14} />} disabled={busy} onSelect={() => void copy('markdown')}>{t('复制完整对话为 Markdown')}</MenuItem>
      {AGENT_CAPABILITIES[agent].sessionStoragePath && <MenuItem icon={<FileText size={14} />} disabled={busy}
        onSelect={() => void copy('storagePath')}>{t('复制对话存储路径')}</MenuItem>}
      {widthOptions && <ChatWidthMenuGroup />}
    </MenuContent>
  </Menu>
}
