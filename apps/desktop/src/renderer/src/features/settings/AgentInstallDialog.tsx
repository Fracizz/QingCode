import { useState, type RefObject } from 'react'
import { CircleAlert } from 'lucide-react'
import { AGENT_INSTALL_REGISTRIES, AGENT_INSTALL_SCRIPT_AVAILABLE, agentInstallCommandText, codexWindowsScriptCommandText } from '@qn/protocol'
import type { AgentInstallMethod, AgentInstallResult, AgentInstallSource, ServerParams } from '@qn/protocol'
import { t, translateMessage } from '@qn/codex-client'
import { Modal } from '../../components/ui'
import { BackendCallError, call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { Segmented } from './fields'
import { AGENT_INSTALL_SOURCE_OPTIONS, type SettingsAgentInfo } from './settingsModel'

type InstallError = { message: string; detail?: string }

/** 服务端错误首行是固定文案（可翻译），其后是裁剪过的 npm 错误行，原样展示。 */
export function describeInstallError(error: unknown): InstallError {
  if (error instanceof BackendCallError && error.code === 'method') {
    return { message: t('请升级目标服务后再安装 Agent') }
  }
  if (error instanceof BackendCallError && error.message.includes('\n')) {
    const [head = '', ...rest] = error.message.split('\n')
    return { message: translateMessage(head), detail: rest.join('\n') }
  }
  return { message: friendlyError(error, t('安装失败')) }
}

export function AgentInstallDialog({
  targetId,
  targetName,
  info,
  source,
  onSourceChange,
  onInstalled,
  onClose,
  returnFocus,
  replacing,
}: {
  targetId: string
  targetName: string
  info: SettingsAgentInfo
  source: AgentInstallSource
  onSourceChange: (source: AgentInstallSource) => void
  onInstalled: (result: AgentInstallResult) => void
  onClose: () => void
  returnFocus: RefObject<HTMLButtonElement | null>
  /** Set when updating a CLI whose install method is unknown: npm adds a new copy and the old one stays. */
  replacing?: { installed?: string; latest?: string }
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<InstallError>()
  // 目标机没有 npm 时换成官方脚本；命令变了，所以要用户再确认一次才执行。
  const [method, setMethod] = useState<AgentInstallMethod>('npm')
  const script = method === 'script'
  const command = script ? codexWindowsScriptCommandText() : agentInstallCommandText(info.id, source)

  const install = async () => {
    const params: ServerParams<'agent.install'> = { agent: info.id, source, ...(script ? { method } : {}) }
    setBusy(true)
    setError(undefined)
    try {
      const result = await call('server.req', { targetId, method: 'agent.install', params }) as AgentInstallResult
      onInstalled(result)
    } catch (err) {
      if (err instanceof BackendCallError && err.code === AGENT_INSTALL_SCRIPT_AVAILABLE) setMethod('script')
      else setError(describeInstallError(err))
      setBusy(false)
    }
  }

  const scriptDescription = replacing
    ? t('将在「{target}」上用 OpenAI 官方脚本另装 {agent} CLI 最新版，之后 QingCode 改用新安装的程序，原有程序保留。', { target: targetName, agent: info.label })
    : t('将在「{target}」上用 OpenAI 官方脚本安装 {agent} CLI。安装后仍需由你本人在目标机完成登录。', { target: targetName, agent: info.label })

  return (
    <Modal
      title={replacing ? t('升级 {agent}', { agent: info.label }) : t('安装 {agent}', { agent: info.label })}
      description={script ? scriptDescription : replacing ? t('无法识别「{target}」上 {agent} {installed} 的安装方式，不能原地升级。将用 npm 另装官方最新版 {latest}，之后 QingCode 改用新安装的程序，原有程序保留。', {
        target: targetName, agent: info.label, installed: replacing.installed ?? t('未知版本'), latest: replacing.latest ?? '',
      }) : t('将在「{target}」上用 npm 全局安装 {agent} 的官方 CLI。安装后仍需由你本人在目标机完成登录。', {
        target: targetName, agent: info.label,
      })}
      width="max-w-lg"
      onClose={busy ? undefined : onClose}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        returnFocus.current?.focus()
      }}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className="qn-button-subtle" disabled={busy} onClick={onClose}>{t('取消')}</button>
        <button autoFocus type="button" className="qn-button" disabled={busy}
          // 双击的第二下不能确认刚换成的脚本命令。
          onClick={(event) => { if (event.detail < 2) void install() }}>
          {busy ? t('正在安装…') : script ? t('用官方脚本安装') : replacing ? t('升级') : t('安装')}
        </button>
      </div>}
    >
      <div className="space-y-3">
        {script ? (
          <p role="status" className="flex items-start gap-1.5 text-qn-text">
            <CircleAlert size={14} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
            {t('目标机没有 npm，尚未安装任何内容。可以改用 OpenAI 官方脚本，不需要 Node.js。')}
          </p>
        ) : <div className="space-y-1.5">
          <div className="text-ui-sm text-qn-muted">{t('安装源')}</div>
          <Segmented
            ariaLabel={t('安装源')}
            value={source}
            options={AGENT_INSTALL_SOURCE_OPTIONS.map((option) => ({ ...option, disabled: busy && option.value !== source }))}
            onChange={onSourceChange}
          />
          <p className="break-all text-ui-xs text-qn-muted">{AGENT_INSTALL_REGISTRIES[source]}</p>
        </div>}
        <div className="space-y-1.5">
          <div className="text-ui-sm text-qn-muted">{t('将执行的命令')}</div>
          <code className="block break-all rounded-md bg-qn-fg/[0.06] px-2 py-1.5 font-mono text-ui-sm text-qn-text">{command}</code>
        </div>
        <p className="text-ui-sm leading-5 text-qn-muted">
          {script
            ? t('脚本会从 OpenAI 下载程序，并把安装目录加入你的用户 PATH。安装可能需要几分钟，请勿关闭窗口。')
            : t('目标机需已安装 Node.js 与 npm。安装可能需要几分钟，请勿关闭窗口。')}
        </p>
        {replacing && (
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('升级不会结束正在运行的对话，重启 Agent 后使用新版本。')}
          </p>
        )}
        {error && (
          <div role="alert" className="space-y-1.5">
            <p className="flex items-start gap-1.5 text-qn-text">
              <CircleAlert size={14} className="mt-0.5 shrink-0 text-qn-danger" aria-hidden />
              {error.message}
            </p>
            {error.detail && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-qn-fg/[0.06] px-2 py-1.5 font-mono text-ui-xs text-qn-muted">{error.detail}</pre>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}
