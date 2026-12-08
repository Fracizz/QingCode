import { isTerminalRunning, t, terminalStatusLabel } from '@qn/codex-client'
import { Check, ChevronDown, Ellipsis, Plus, Terminal as TerminalIcon, X } from 'lucide-react'
import type { TermAgentStatus, TermExitInfo, TermInfo, TermOpenResult } from '@qn/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { publishProjectTerminals } from '../agentTerminals'
import { agentLabel, enabledAgents } from '../agents'
import { projectRpc } from '../projectApi'
import { errorCode, friendlyError } from '../state'
import { useApp } from '../store'
import type { MobileTerminalLaunch } from '../terminalLaunch'
import { subscribeTerminalEvents } from '../terminalEvents'
import { readTerminalPreferences, saveTerminalPreferences } from '../terminalPreferences'
import type { Project } from '../types'
import { SearchField } from './SearchField'
import { TerminalScreen } from './TerminalScreen'
import { Button, Dialog, Loading, LoadingIcon, Note } from './ui'

/** 切换列表里的状态说明：等待审批、等待回答与出错带上 CLI 自报的说明，其余只标运行中。 */
function termStatusText(item: TermInfo): string | null {
  if (item.status?.state === 'blocked' || item.status?.state === 'error') return terminalStatusLabel(item.status)
  return isTerminalRunning(item.status, item.busy) ? t('运行中') : null
}

/** 全屏终端页的内容：标题栏由本组件自绘，把终端切换、新建、操作与关闭合并成一行，给输出区腾出高度。 */
export function TerminalPanel({ project, launch, focus, onClose }: { project: Project; launch?: MobileTerminalLaunch; focus?: string; onClose: () => void }) {
  const desktopId = useApp((s) => s.activeId)
  const connected = useApp((s) => s.eventsConnected)
  const connectionWarning = useApp((s) => s.eventsError)
  const targetState = useApp((s) => s.targetStates[project.targetId]?.state)
  const preferenceKey = `qn.mobile.terminals:${JSON.stringify([desktopId, project.targetId, project.id, project.path])}`
  const [preferences] = useState(() => readTerminalPreferences(preferenceKey))
  const [list, setList] = useState<TermInfo[] | null>(null)
  const [termId, setTermId] = useState<string | null>(focus ?? preferences.selectedId ?? null)
  const [names, setNames] = useState(preferences.names)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loadingList, setLoadingList] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; action: 'list' | 'open' | 'connect' | 'close' } | null>(null)
  const needsTarget = error?.action === 'connect'
  const requestConnect = useApp((s) => s.requestConnect)
  const [refresh, setRefresh] = useState(0)
  const [sheet, setSheet] = useState<'switch' | 'actions' | 'rename' | 'close' | 'new' | null>(null)
  const agentSettings = useApp((s) => s.agentSettings)
  // 电脑网关支持时才可带 Agent 启动；旧电脑只能新建普通 Shell。
  const launchable = agentSettings?.agentTerminals ? enabledAgents(agentSettings, project.targetId) : []
  const pendingLaunch = useRef(launch)
  const [search, setSearch] = useState('')
  const [name, setName] = useState('')

  useEffect(() => saveTerminalPreferences(preferenceKey, { selectedId: termId ?? undefined, names }), [preferenceKey, termId, names])
  // 新建、关闭或读到列表后同步对话列表里的终端关联，不必等下一次轮询。
  useEffect(() => { if (desktopId && list) publishProjectTerminals(desktopId, project, list) }, [desktopId, project, list])

  const open = useCallback(async (agent?: MobileTerminalLaunch) => {
    setError(null)
    setBusy(true)
    try {
      // 只传 Agent 类型与续接会话；程序路径与配置目录由电脑按自己的设置补齐。
      const terminal = await projectRpc<TermOpenResult>(project, 'mobile.term.open', { cols: 80, rows: 20, ...(agent ? { agent } : {}) }, desktopId)
      if (!terminal.termId) throw new Error(t('电脑返回了无效的终端信息'))
      setList((items) => [...(items ?? []).filter((item) => item.termId !== terminal.termId), terminal])
      setTermId(terminal.termId)
    } catch (error) {
      setError({ message: friendlyError(error, t('新建项目终端失败')), action: 'open' })
    } finally {
      setBusy(false)
    }
  }, [desktopId, project])

  useEffect(() => {
    if (!desktopId || !connected) return
    let current = true
    setLoadingList(true)
    void projectRpc<{ terminals: TermInfo[] }>(project, 'mobile.term.list', {}, desktopId).then((result) => {
      if (!current) return
      if (!Array.isArray(result?.terminals)) throw new Error(t('当前电脑版本不支持手机终端，请更新电脑端。'))
      setError(null)
      const terminals = [...result.terminals].sort((a, b) => a.startedAt - b.startedAt)
      setList(terminals)
      const defaultId = terminals.find((item) => item.alive)?.termId ?? terminals[0]?.termId ?? null
      setTermId((id) => terminals.some((item) => item.termId === id) ? id : defaultId)
    }).catch((error: unknown) => {
      if (!current) return
      const code = errorCode(error)
      const message = friendlyError(error, t('读取终端失败'))
      if (code === 'terminal_disabled') {
        setError({ message: t('请在电脑「设置 → 手机连接」中启用项目终端，然后重试。'), action: 'list' })
      } else if (code === 'method') {
        setError({ message: t('项目主机的服务版本不支持终端。请从电脑重新连接项目主机后重试。'), action: 'list' })
      } else if (code === 'forbidden' && (error instanceof Error && error.message.includes('网关白名单') || message === t('该方法不在手机网关白名单内'))) { // i18n-ignore: 子串用于匹配旧网关的固定错误文本。
        setError({ message: t('当前电脑版本不支持手机终端，请更新电脑端。'), action: 'list' })
      } else {
        setError({ message, action: code === 'not_connected' ? 'connect' : 'list' })
      }
      setList((existing) => existing ?? [])
    }).finally(() => {
      if (current) setLoadingList(false)
    })
    return () => { current = false }
  }, [desktopId, project, connected, targetState, refresh])

  // 运行状态由目标 server 判定；网关只转发已接入终端的翻转，其余终端在重新读列表时更新。
  useEffect(() => {
    if (!desktopId) return
    return subscribeTerminalEvents(desktopId, (event) => {
      if (event.name !== 'term.activity' || event.targetId !== project.targetId || event.projectId !== project.id) return
      const payload = event.payload as { termId?: unknown; busy?: unknown; status?: TermAgentStatus } | null
      if (typeof payload?.termId !== 'string' || typeof payload.busy !== 'boolean') return
      const id = payload.termId
      const running = payload.busy
      const { status } = payload
      setList((items) => items?.map((item) => {
        if (item.termId !== id) return item
        const { status: _status, ...rest } = item
        return { ...rest, busy: running, ...(status ? { status } : {}) }
      }) ?? null)
    })
  }, [desktopId, project.targetId, project.id])

  // 列表就绪后执行一次外部请求（新建对话走终端、对话里「在终端中继续」）。
  useEffect(() => {
    const request = pendingLaunch.current
    if (!request || list === null || loadingList || busy || !connected) return
    pendingLaunch.current = undefined
    if (error && error.action !== 'open') return
    void open(request)
  }, [list, loadingList, busy, connected, error, open])

  const selectedIndex = list?.findIndex((item) => item.termId === termId) ?? -1
  const selected = list?.[selectedIndex]
  const label = (item: TermInfo, index: number) => names[item.termId]
    || (item.agent ? `${agentLabel(item.agent.kind)} ${index + 1}` : t('终端 {index}', { index: index + 1 }))
  const needle = search.trim().toLocaleLowerCase()
  const visibleTerms = (list ?? []).flatMap((item, index) => {
    const title = label(item, index)
    const shell = item.agent ? t('Agent 终端，可在电脑与手机间接管') : item.shell.split(/[\\/]/).at(-1) ?? item.shell
    return !needle || `${title} ${shell}`.toLocaleLowerCase().includes(needle) ? [{ item, title, shell }] : []
  })
  const canOpen = connected && !busy && !loadingList && list !== null && (!error || error.action === 'open' || error.action === 'close')

  const onExit = useCallback((id: string, exit: TermExitInfo) => {
    setList((items) => items?.map((item) => item.termId === id && item.alive ? { ...item, alive: false, busy: false, exit } : item) ?? null)
  }, [])

  const terminate = async () => {
    if (!selected || busy) return
    setError(null)
    setBusy(true)
    try {
      await projectRpc(project, 'mobile.term.close', { termId: selected.termId }, desktopId)
      setList((items) => (items ?? []).filter((item) => item.termId !== selected.termId))
      setTermId(list?.find((item) => item.termId !== selected.termId && item.alive)?.termId
        ?? list?.find((item) => item.termId !== selected.termId)?.termId ?? null)
      const { [selected.termId]: _name, ...remainingNames } = names
      setNames(remainingNames)
      setDrafts(({ [selected.termId]: _draft, ...remaining }) => remaining)
      setSheet(null)
    } catch (error) {
      setError({ message: friendlyError(error, t('关闭终端失败')), action: 'close' })
    } finally {
      setBusy(false)
    }
  }

  const retry = () => {
    if (!connected || busy) return
    switch (error?.action) {
      case 'open':
        void open()
        return
      case 'list':
        setRefresh((attempt) => attempt + 1)
        return
      case 'connect':
        requestConnect(project.targetId)
    }
  }

  function saveName() {
    if (!selected || !name.trim()) return
    setNames((current) => ({ ...current, [selected.termId]: name.trim() }))
    setSheet(null)
  }

  function dismissClose() {
    if (busy) return
    setSheet(null)
    if (error?.action === 'close') setError(null)
  }

  return (
    <section className="qn-terminal-panel">
      <div className="qn-terminal-toolbar" role="group" aria-label={t('项目终端')}>
        {selected
          ? <Button variant="ghost" className="qn-terminal-picker" aria-label={t('切换终端')} aria-haspopup="dialog" aria-expanded={sheet === 'switch'}
            disabled={busy} onClick={() => { setSearch(''); setSheet('switch'); setRefresh((attempt) => attempt + 1) }}>
            {selected.alive && isTerminalRunning(selected.status, selected.busy)
              ? <LoadingIcon size={16} className="text-qn-accent" role="img" aria-hidden={false} aria-label={t('运行中')} />
              : <TerminalIcon size={16} strokeWidth={1.75} aria-hidden />}
            <span className="qn-terminal-picker-label">
              <span className="truncate">{label(selected, selectedIndex)}{!selected.alive && t(' · 已退出')}</span>
              <span className="qn-terminal-picker-project">{project.name}</span>
            </span>
            <ChevronDown size={14} aria-hidden />
          </Button>
          : <h2 className="qn-title min-w-0 flex-1 truncate">{t('终端 · {name}', { name: project.name })}</h2>}
        <div className="qn-terminal-actions">
          <Button variant="ghost" className="qn-header-icon" aria-label={t('新建终端')} disabled={!canOpen}
            onClick={() => launchable.length ? setSheet('new') : void open()}><Plus size={20} aria-hidden /></Button>
          {selected && <Button variant="ghost" className="qn-header-icon" aria-label={t('终端操作')}
            aria-haspopup="dialog" aria-expanded={sheet === 'actions'} onClick={() => setSheet('actions')}><Ellipsis size={20} aria-hidden /></Button>}
          <Button variant="ghost" className="qn-header-icon" aria-label={t('关闭')} onClick={onClose}><X size={20} aria-hidden /></Button>
        </div>
      </div>
      {sheet === 'switch' && selected && <Dialog title={t('切换终端')} onClose={() => setSheet(null)}>
        <div className="grid gap-2">
          {(list?.length ?? 0) > 1 && <SearchField label={t('搜索终端会话')} query={search} onChange={setSearch} />}
          {visibleTerms.map(({ item, title, shell }) => (
            <button key={item.termId} type="button" className="qn-row qn-surface gap-3 px-3 py-2" aria-pressed={item.termId === termId}
              disabled={busy} onClick={() => { setTermId(item.termId); setSheet(null) }}>
              {item.alive && isTerminalRunning(item.status, item.busy) ? <LoadingIcon size={18} className="text-qn-accent" />
                : <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />}
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate text-sm">{title}</span>
                <span className="block truncate text-xs text-qn-muted">{shell}{!item.alive ? t(' · 已退出') : termStatusText(item) ? ` · ${termStatusText(item)}` : ''}</span>
              </span>
              {item.termId === termId && <Check size={18} className="shrink-0 text-qn-accent" aria-hidden />}
            </button>
          ))}
          {!visibleTerms.length && <p role="status" className="text-sm text-qn-muted">{t('无匹配')}</p>}
        </div>
      </Dialog>}
      {sheet === 'new' && <Dialog title={t('新建终端')} onClose={() => setSheet(null)}>
        <div className="qn-list-group">
          <button type="button" className="qn-row qn-list-row w-full text-left" disabled={!canOpen} onClick={() => { setSheet(null); void open() }}>
            <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
            <span className="qn-row-copy"><span className="qn-list-primary">{t('普通终端')}</span></span>
          </button>
          {launchable.map((agent) => (
            <button key={agent} type="button" className="qn-row qn-list-row w-full text-left" disabled={!canOpen}
              onClick={() => { setSheet(null); void open({ kind: agent }) }}>
              <TerminalIcon size={18} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
              <span className="qn-row-copy">
                <span className="qn-list-primary">{t('在终端中启动 {agent}', { agent: agentLabel(agent) })}</span>
                <span className="qn-subtitle block">{t('运行电脑目标上的官方程序，输入与审批都在终端里完成')}</span>
              </span>
            </button>
          ))}
        </div>
      </Dialog>}
      {sheet === 'rename' && selected && <Dialog title={t('重命名终端')} onClose={() => setSheet(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); saveName() }}>
          <input className="qn-input" aria-label={t('终端名称')} value={name} maxLength={60} onChange={(event) => setName(event.target.value)} />
          <p className="text-xs text-qn-muted">{t('终端名称只保存在此手机。')}</p>
          <Button variant="primary" type="submit" disabled={!name.trim()}>{t('保存')}</Button>
        </form>
      </Dialog>}
      {sheet === 'close' && selected && <Dialog title={t('关闭终端')} onClose={dismissClose}>
        <p className="mb-3 text-sm text-qn-muted">{t('关闭会终止该终端。')}</p>
        {error?.action === 'close' && <Note message={error.message} tone="error" />}
        <div className="flex justify-end gap-2">
          <Button disabled={busy} onClick={dismissClose}>{t('取消')}</Button>
          <Button variant="danger" disabled={busy || !connected} onClick={() => void terminate()}>{t('关闭')}</Button>
        </div>
      </Dialog>}
      {error && !(sheet === 'close' && error.action === 'close') && <Note message={error.message} tone="error" actionLabel={needsTarget ? t('连接目标') : t('重试')} onAction={retry} />}
      {list === null && connected && <Loading text={t('正在读取可接回的项目终端…')} />}
      {list !== null && !selected && busy && <Loading text={t('正在新建终端…')} />}
      {!connected && connectionWarning && <Note message={connectionWarning} tone="warn" />}
      {list?.length === 0 && !error && !busy && <div className="grid justify-items-center gap-3 py-5">
        <p className="text-center text-sm text-qn-muted">{t('该项目还没有手机终端。')}</p>
        <Button variant="primary" className="min-h-[44px] rounded-full" disabled={!canOpen}
          onClick={() => launchable.length ? setSheet('new') : void open()}><Plus size={18} aria-hidden />{t('新建终端')}</Button>
      </div>}
      {desktopId && selected && <TerminalScreen key={`${desktopId}:${selected.termId}`} desktopId={desktopId} project={project} info={selected}
        menu={sheet === 'actions'} busy={busy} onCloseMenu={() => setSheet(null)} onCloseTerminal={() => setSheet('close')}
        onRename={() => { setName(label(selected, selectedIndex)); setSheet('rename') }} onExit={onExit} draft={drafts[selected.termId] ?? ''}
        setDraft={(update) => setDrafts((current) => ({ ...current, [selected.termId]: typeof update === 'function' ? update(current[selected.termId] ?? '') : update }))} />}
    </section>
  )
}
