import { useEffect, useState } from 'react'
import { RotateCw } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { CodexPluginInventory, ServerParams } from '@qn/protocol'
import { Badge, ErrorNote, IconButton, Spinner } from '../../components/ui'
import { BackendCallError, call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'
import { agentPrefs } from './settingsModel'
import { useSettings } from './settingsStore'

type InventoryState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'inactive' }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; inventory: CodexPluginInventory }

type AgentPluginsProps = { targetId: string | undefined; targetName: string | undefined; ready: boolean }

export function AgentPluginsSection({ targetId, targetName, ready }: AgentPluginsProps) {
  const loaded = useSettings((state) => state.loaded)
  const settingsError = useSettings((state) => state.error)
  const codexHome = useSettings((state) => targetId
    ? agentPrefs(state.settings, targetId, 'codex').configDir?.trim() || undefined
    : undefined)
  const canStart = useSettings((state) => Boolean(targetId && agentPrefs(state.settings, targetId, 'codex').enabled))

  return (
    <section className="rounded-xl bg-qn-card p-4 shadow-[var(--qn-card-shadow)]">
      {ready && targetId && loaded
        ? <CodexPluginList key={JSON.stringify([targetId, codexHome])} targetId={targetId} codexHome={codexHome} canStart={canStart} />
        : <>
          <h3 className="font-medium">{t('Agent 插件')}</h3>
          {!ready && <p className="mt-2 text-ui-sm text-qn-muted">{t('请先连接目标')}</p>}
          {ready && !settingsError && <Spinner label={t('正在读取 Codex 插件…')} />}
        </>}
      {ready && targetName && (
        <p className="mt-3 text-ui-sm text-qn-muted">
          {t('在 {target} 上运行 {add} 或 {remove} 管理插件。', {
            target: targetName, add: 'codex plugin add', remove: 'codex plugin remove',
          })}
        </p>
      )}
    </section>
  )
}

function CodexPluginList({ targetId, codexHome, canStart }: { targetId: string; codexHome?: string; canStart: boolean }) {
  const [state, setState] = useState<InventoryState>({ kind: 'idle' })
  const [request, setRequest] = useState<{ open: boolean } | null>(null)

  const refresh = (open: boolean) => {
    setState({ kind: 'loading' })
    setRequest({ open })
  }

  useEffect(() => {
    if (!request) return
    let active = true
    const refreshInventory = async (): Promise<InventoryState | null> => {
      if (request.open) {
        const opened = await useCodex.getState().ensureOpen(targetId, 'codex')
        if (!opened) return { kind: 'error', message: t('无法打开 Codex，请检查目标的 Agent 设置后重试') }
      }
      if (!active) return null
      const params: ServerParams<'plugins.codexInstalled'> = codexHome ? { codexHome } : {}
      const inventory = await call('server.req', { targetId, method: 'plugins.codexInstalled', params }) as CodexPluginInventory
      return { kind: 'ready', inventory }
    }
    void refreshInventory().then(
      (next) => { if (active && next) setState(next) },
      (error: unknown) => { if (active) setState(readFailure(error)) },
    )
    return () => { active = false }
  }, [targetId, codexHome, request])

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t('Agent 插件')}</h3>
        {state.kind === 'idle'
          ? <button type="button" className="qn-button-subtle" onClick={() => refresh(false)}>{t('读取已安装插件')}</button>
          : <IconButton label={t('刷新 Codex 插件')} disabled={state.kind === 'loading'} onClick={() => refresh(false)}>
            <RotateCw size={15} />
          </IconButton>}
      </div>
      {state.kind === 'idle' && <p className="text-ui-sm text-qn-muted">{t('读取时，Codex 可能同步此账号已安装的插件。')}</p>}
      {state.kind === 'loading' && <Spinner label={t('正在读取 Codex 插件…')} />}
      {state.kind === 'inactive' && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-ui-sm text-qn-muted">{t('Codex 尚未运行')}</p>
          {canStart
            ? <button type="button" className="qn-button-subtle" onClick={() => refresh(true)}>{t('打开 Codex 并读取')}</button>
            : <p className="text-ui-sm text-qn-muted">{t('可在此目标的 Agent 设置中启用 Codex')}</p>}
        </div>
      )}
      {state.kind === 'unsupported' && (
        <p className="text-ui-sm text-qn-muted">{t('当前 Codex 或目标服务版本不支持读取插件')}</p>
      )}
      {state.kind === 'error' && <ErrorNote message={state.message} />}
      {state.kind === 'ready' && <>
        {state.inventory.partial && <ErrorNote message={t('部分插件来源读取失败，请刷新后重试')} />}
        {state.inventory.plugins.length === 0 && (
          <p className="text-ui-sm text-qn-muted">{state.inventory.partial ? t('未读取到已安装的 Codex 插件') : t('暂无已安装的 Codex 插件')}</p>
        )}
        {state.inventory.plugins.length > 0 && (
          <ul
            aria-label={t('Agent 插件')}
            className="qn-scroll max-h-[min(18rem,28dvh)] divide-y divide-qn-card-divider overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover"
          >
            {state.inventory.plugins.map((plugin) => (
              <li key={plugin.id} className="flex items-start justify-between gap-3 py-1.5">
                <div className="min-w-0">
                  <div className="break-words font-medium">{plugin.name}</div>
                  <p className="break-words text-ui-sm text-qn-muted">
                    {t('版本 {version} · 来源 {source}', {
                      version: plugin.version ?? t('未知'),
                      source: [plugin.marketplace, sourceLabel(plugin.source)].filter(Boolean).join(' / ') || t('未知'),
                    })}
                  </p>
                </div>
                <Badge tone={plugin.enabled ? 'ok' : 'muted'}>
                  {plugin.enabled === null ? t('状态未知') : plugin.enabled ? t('已启用') : t('已停用')}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </>}
    </div>
  )
}

function readFailure(error: unknown): InventoryState {
  if (error instanceof BackendCallError) {
    if (error.code === 'agent_unavailable') return { kind: 'inactive' }
    if (error.code === 'agent_method_unsupported' || error.code === 'method') return { kind: 'unsupported' }
  }
  return { kind: 'error', message: friendlyError(error, t('无法读取 Codex 插件')) }
}

function sourceLabel(source: CodexPluginInventory['plugins'][number]['source']): string {
  switch (source) {
    case 'local': return t('本地')
    case 'git': return 'Git'
    case 'npm': return 'npm'
    case 'remote': return t('远程目录')
    default: return ''
  }
}
