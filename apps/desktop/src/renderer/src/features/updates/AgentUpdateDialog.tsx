import type { AgentKind, AgentUpdateInfo } from '@qn/protocol'
import { t } from '@qn/codex-client'
import { Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'

/**
 * 升级 Agent CLI 前的确认框：展示将在目标机执行的完整命令（合规 §7）。
 * 确认后立即关闭，进度与结果显示在底栏 CLI 更新入口和设置页对应行。
 */
export function AgentUpdateConfirmDialog({ agent, targetName, info, onConfirm, onClose, onCloseAutoFocus }: {
  agent: AgentKind
  targetName: string
  info: AgentUpdateInfo
  onConfirm: () => void
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
}) {
  const label = agentLabel(agent)
  return (
    <Modal
      title={t('升级 {agent}', { agent: label })}
      description={t('将在「{target}」上把 {agent} 从 {installed} 升级到 {latest}。升级不会结束正在运行的对话，新版本在新建对话或重启 Agent 后生效。', {
        target: targetName, agent: label, installed: info.installed ?? t('未知版本'), latest: info.latest ?? t('最新版本'),
      })}
      width="max-w-lg"
      onClose={onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
        <button autoFocus type="button" className="qn-button" onClick={() => { onConfirm(); onClose() }}>{t('升级')}</button>
      </div>}
    >
      <div className="space-y-1.5">
        <div className="text-ui-sm text-qn-muted">{t('将执行的命令')}</div>
        <code className="block break-all rounded-md bg-qn-fg/[0.06] px-2 py-1.5 font-mono text-ui-sm text-qn-text">{info.command}</code>
        <p className="text-ui-sm leading-5 text-qn-muted">{t('升级可能需要几分钟，以升级后读到的版本判断是否成功。')}</p>
      </div>
    </Modal>
  )
}

/** 升级失败详情：执行的命令与输出末尾，便于用户自行在终端重试。 */
export function AgentUpdateFailedDialog({ agent, targetName, command, message, output, onClose }: {
  agent: AgentKind
  targetName: string
  command: string
  message: string
  output?: string
  onClose: () => void
}) {
  return (
    <Modal
      title={t('{agent} 升级失败', { agent: agentLabel(agent) })}
      description={t('目标：{target}', { target: targetName })}
      width="max-w-xl"
      onClose={onClose}
      footer={<div className="flex justify-end"><button autoFocus type="button" className="qn-button" onClick={onClose}>{t('关闭')}</button></div>}
    >
      <div className="space-y-3">
        <p className="text-qn-text">{message}</p>
        <div className="space-y-1.5">
          <div className="text-ui-sm text-qn-muted">{t('执行的命令')}</div>
          <code className="block break-all rounded-md bg-qn-fg/[0.06] px-2 py-1.5 font-mono text-ui-sm text-qn-text">{command}</code>
        </div>
        {output && (
          <div className="space-y-1.5">
            <div className="text-ui-sm text-qn-muted">{t('输出')}</div>
            <pre className="qn-scroll max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md bg-qn-fg/[0.06] px-2 py-1.5 font-mono text-ui-xs text-qn-muted">{output}</pre>
          </div>
        )}
      </div>
    </Modal>
  )
}

export type UpdateAllItem = { key: string; agent: AgentKind; targetName: string; info: AgentUpdateInfo }

/** 全部更新的确认框：逐条列出目标、版本与将执行的命令，确认后一并排队执行。 */
export function AgentUpdateAllDialog({ items, onConfirm, onClose }: {
  items: readonly UpdateAllItem[]
  onConfirm: () => void
  onClose: () => void
}) {
  return (
    <Modal
      title={t('全部更新 Agent CLI')}
      description={t('将执行以下 {count} 条升级命令。不同目标同时进行，同一目标逐个执行；正在运行的对话不会结束。', { count: items.length })}
      width="max-w-xl"
      onClose={onClose}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
        <button autoFocus type="button" className="qn-button" onClick={() => { onConfirm(); onClose() }}>
          {t('全部更新（{count}）', { count: items.length })}
        </button>
      </div>}
    >
      <ul className="qn-scroll max-h-80 space-y-3 overflow-y-auto">
        {items.map((item) => (
          <li key={item.key} className="space-y-1">
            <div className="flex items-baseline gap-2 text-ui-sm">
              <span className="font-medium text-qn-text">{agentLabel(item.agent)}</span>
              <span className="min-w-0 truncate text-qn-muted">{item.targetName}</span>
              <span className="ml-auto shrink-0 tabular-nums text-qn-muted">{item.info.installed ?? '?'} → {item.info.latest}</span>
            </div>
            <code className="block break-all rounded-md bg-qn-fg/[0.06] px-2 py-1 font-mono text-ui-xs text-qn-text">{item.info.command}</code>
          </li>
        ))}
      </ul>
    </Modal>
  )
}
