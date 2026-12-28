import { useEffect, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Download,
  EyeOff,
  FolderPlus,
  GripVertical,
  KeyRound,
  Monitor,
  MoreHorizontal,
  Pencil,
  Plus,
  Server,
  Trash2,
  Unplug,
  Wifi,
  Zap,
} from 'lucide-react'
import { isTargetDisabled, t, translateMessage } from '@qn/codex-client'
import type { DirectTarget, SshTarget, Target } from '../../../../shared/backendApi'
import { canShowServerUpdate, isTargetActive, matchTarget, targetDotClass, targetStateLabel } from '../../lib/targetStatus'
import { useProjects } from '../../store/projects'
import { sidebarTargets, useTargets } from '../../store/targets'
import { useUi } from '../../store/ui'
import { openForceUpdate } from '../ForceUpdateDialog'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, PopoverContent, PopoverRoot, PopoverTrigger } from '../primitives'
import { SearchField } from '../SearchField'
import { StatusDot } from '../StatusDot'
import { targetDisplayName } from '../targetName'
import { EmptyState, ErrorNote, IconButton } from '../ui'
import type { SidebarSortProps } from './useSidebarSort'

export type TargetActions = {
  onAdd: () => void
  onEdit: (target: SshTarget | DirectTarget) => void
  /** 设为活动目标（同时加入侧栏），未连接时发起连接。 */
  onSelect: (id: string) => void
  onConnect: (id: string) => void
  onDisconnect: (id: string) => void
  onForgetSecret: (id: string) => void
}

function TargetGlyph({
  target,
  className,
}: {
  target: Target
  className: string
}) {
  const Icon = target.kind === 'local' ? Monitor : target.kind === 'direct' && !target.node ? Zap : Server
  return <Icon className={className} aria-hidden />
}

export function targetSubtitle(target: Target): string {
  // 账户设备的地址是 Hub 内部域名，写出来看不懂，也不是实际走的线路。
  if (target.kind === 'direct' && target.node) return `${t('我的设备')} · ${t('自动选择局域网或 Hub')}`
  if (target.kind === 'direct') return `${target.host}:${target.port} · ${t('直连')}`
  if (target.kind === 'ssh') {
    return `${target.username}@${target.host}${target.port === 22 ? '' : `:${target.port}`}${target.direct ? ` · ${t('直连加速')}` : ''}`
  }
  return t('这台电脑')
}

/** 侧栏分组头与选择面板共用连接操作；侧栏另外提供会话和 Server 管理。 */
function TargetMenu({
  target,
  actions,
  onOpenChange,
  inSidebar,
}: {
  target: Target
  actions: TargetActions
  onOpenChange?: (open: boolean) => void
  inSidebar: boolean
}) {
  const remove = useTargets((s) => s.remove)
  const hide = useTargets((s) => s.hideFromSidebar)
  const status = useTargets((s) => s.states[target.id])
  const state = status?.state ?? 'idle'
  const active = isTargetActive(state)
  const showUpdate = inSidebar && canShowServerUpdate(target, status)
  const upToDate = status?.serverUpToDate === true
  // 账户设备的地址和授权随名单更新，删掉也会再出现，改名和移除都在「我的设备」。
  const accountNode = target.kind === 'direct' && target.node !== undefined
  const moreLabel = t('更多操作')
  if ((target.kind === 'local' || accountNode) && !inSidebar) return null
  return (
    <Menu onOpenChange={onOpenChange}>
      <MenuTrigger asChild>
        <IconButton label={moreLabel} size="sm" tooltip={!inSidebar} data-qn-tip={inSidebar ? moreLabel : undefined}>
          <MoreHorizontal size={14} />
        </IconButton>
      </MenuTrigger>
      {/* 关闭时悬停按钮可能先隐藏，菜单淡出期间也要随锚点隐藏，避免跳到左上角。 */}
      <MenuContent
        side={inSidebar ? 'right' : 'bottom'}
        align={inSidebar ? 'start' : 'end'}
        // 留出侧栏右内边距及滚动条的空间，使浮层落在主区。
        sideOffset={inSidebar ? 32 : undefined}
        className={inSidebar ? 'qn-scroll max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto' : undefined}
        hideWhenDetached
      >
        {inSidebar && (
          <MenuItem icon={<ChevronsDownUp size={14} />} onSelect={() => void useProjects.getState().collapseAll(target.id)}>
            {t('收起全部对话')}
          </MenuItem>
        )}
        {inSidebar && (showUpdate || target.kind !== 'local') && <MenuSeparator />}
        {showUpdate && (
          <MenuItem danger={!upToDate} disabled={upToDate} hint={upToDate ? t('已是当前版本') : undefined}
            icon={<Download size={14} />} onSelect={() => openForceUpdate(target)}>
            {t('强制更新 Server')}
          </MenuItem>
        )}
        {showUpdate && target.kind !== 'local' && <MenuSeparator />}
        {target.kind !== 'local' && (
          <>
          {!accountNode && <MenuItem icon={<Pencil size={14} />} onSelect={() => actions.onEdit(target)}>
            {t('编辑连接')}
          </MenuItem>}
          {!accountNode && <MenuItem icon={<KeyRound size={14} />} onSelect={() => actions.onForgetSecret(target.id)}>
            {t('忘记已保存的密码')}
          </MenuItem>}
          {inSidebar && (
            <MenuItem
              icon={<EyeOff size={14} />}
              onSelect={() => {
                if (active) actions.onDisconnect(target.id)
                hide(target.id)
              }}
            >
              {active ? t('断开并从侧栏移除') : t('从侧栏移除')}
            </MenuItem>
          )}
          {!accountNode && <MenuSeparator />}
          {!accountNode && <MenuItem danger icon={<Trash2 size={14} />} onSelect={() => void remove(target.id)}>
            {t('删除连接')}
          </MenuItem>}
          </>
        )}
      </MenuContent>
    </Menu>
  )
}

/** 创建项目时选择源文件夹所在的主机。 */
export function ProjectHostPicker({
  selectedTarget,
  onChange,
  actions,
  disabled,
  localLabel = window.qn?.web ? t('在「{name}」上添加文件夹', { name: window.qn.web.desktopName }) : t('在此电脑上添加文件夹'),
}: {
  selectedTarget: Target | undefined
  onChange: (targetId: string) => void
  actions: TargetActions
  disabled: boolean
  /** 选中本机时按钮上的文字；创建项目组时不是“添加文件夹”。 */
  localLabel?: string
}) {
  const targets = useTargets((s) => s.targets)
  const states = useTargets((s) => s.states)
  const sidebarIds = useTargets((s) => s.sidebarIds)
  const selectedId = useTargets((s) => s.selectedId)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const shown = new Set(sidebarTargets(targets, sidebarIds, selectedId).map((target) => target.id))
  const visible = targets.filter((target) => matchTarget(target, query))

  const run = (action: () => void) => {
    setOpen(false)
    setQuery('')
    action()
  }

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        if (!value) setQuery('')
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="inline-flex max-w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-ui text-qn-muted hover:bg-qn-hover hover:text-qn-text"
        >
          <span className="min-w-0 truncate">
            {selectedTarget?.kind === 'local' ? localLabel : selectedTarget ? targetDisplayName(selectedTarget) : t('选择主机')}
          </span>
          <ChevronDown size={15} className="shrink-0" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="center"
        className="flex max-h-[min(var(--radix-popover-content-available-height),360px)] w-80 max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0"
        aria-label={t('选择主机')}
      >
        <div className="shrink-0 border-b border-qn-border px-3 py-2.5">
          <SearchField
            autoFocus
            boxed
            label={t('搜索目标')}
            placeholder={t('搜索 {count} 个目标（名称 / 主机 / 用户）', { count: targets.length })}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              const first = visible.find((target) => !isTargetDisabled(target))
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && first) {
                event.preventDefault()
                run(() => onChange(first.id))
              }
            }}
          />
        </div>

        <ul className="qn-scroll min-h-0 flex-1 space-y-1 overflow-y-auto p-1.5">
          {visible.length === 0 && <li><EmptyState className="py-4 leading-5">{t('没有匹配的目标')}</EmptyState></li>}
          {visible.map((target) => {
            const state = states[target.id]?.state ?? 'idle'
            const stateLabel = isTargetDisabled(target) ? t('已禁用') : targetStateLabel[state]
            const inSidebar = shown.has(target.id)
            return (
              <li
                key={target.id}
                className="group flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-qn-hover focus-within:bg-qn-hover has-[[data-state=open]]:bg-qn-hover"
              >
                <button
                  type="button"
                  disabled={isTargetDisabled(target)}
                  aria-pressed={target.id === selectedTarget?.id}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
                  onClick={() => run(() => onChange(target.id))}
                >
                  <span className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-lg bg-qn-panel text-qn-muted" aria-hidden>
                    <TargetGlyph target={target} className="size-1/2 stroke-[1.7]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui text-qn-text">{targetDisplayName(target)}</span>
                    <span className="block truncate font-mono text-ui-xs leading-4 text-qn-muted">{targetSubtitle(target)}</span>
                  </span>
                  <span className={`shrink-0 text-ui-xs ${state === 'error' ? 'text-qn-danger' : 'text-qn-muted'}`}>
                    {stateLabel}
                  </span>
                  {inSidebar && <Check size={14} className="shrink-0 text-qn-brand group-hover:hidden" aria-label={t('已在侧栏')} />}
                </button>
                <div className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex group-has-[[data-state=open]]:flex">
                  <TargetMenu target={target} actions={{ ...actions, onEdit: (edited) => run(() => actions.onEdit(edited)) }} inSidebar={false} />
                </div>
                <StatusDot className={targetDotClass[state]} title={stateLabel} />
              </li>
            )
          })}
        </ul>

        <div className="border-t border-qn-border p-1.5">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-ui text-qn-text outline-none hover:bg-qn-hover focus-visible:bg-qn-hover"
            onClick={() => run(actions.onAdd)}
          >
            <Plus size={15} className="text-qn-muted" /> {t('添加 SSH 连接')}
          </button>
        </div>
      </PopoverContent>
    </PopoverRoot>
  )
}

/**
 * 展开时用紧凑标题保留折叠入口，连接提示与目标操作仍放在这一行。
 */
export function TargetSectionHeader({
  target,
  actions,
  collapsed,
  onToggle,
  sortProps,
}: {
  target: Target
  actions: TargetActions
  collapsed: boolean
  onToggle: () => void
  sortProps?: SidebarSortProps
}) {
  const state = useTargets((s) => s.states[target.id]?.state ?? 'idle')
  const detail = useTargets((s) => s.states[target.id]?.detail)
  const current = useTargets((s) => s.selectedId === target.id)
  const openPicker = useUi((s) => s.openDirectoryPicker)
  const [menuOpen, setMenuOpen] = useState(false)
  const active = isTargetActive(state)
  const disabled = isTargetDisabled(target)
  const showState = collapsed || state !== 'ready'
  const stateLabel = disabled ? t('已禁用') : targetStateLabel[state]
  const name = targetDisplayName(target)
  const connectionTip = [name, targetSubtitle(target), detail && state !== 'error' ? translateMessage(detail) : null]
    .filter(Boolean).join(' · ')
  const addLabel = t('添加项目')
  const connectLabel = t('连接')
  const disconnectLabel = t('断开')

  return (
    <div className="qn-target-section pt-1">
      <div
        className={`group flex h-9 items-center gap-1 rounded-lg pl-(--qn-tree-row-inset) pr-(--qn-tree-status-inset) ${menuOpen ? 'bg-qn-hover' : 'hover:bg-qn-hover'}`}
      >
        <button
          type="button"
          className="flex h-full min-w-0 flex-1 items-center gap-(--qn-tree-row-inset) rounded-lg text-left outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
          aria-expanded={!collapsed}
          aria-keyshortcuts={sortProps ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
          data-qn-tip={connectionTip}
          data-qn-tip-align="start"
          onClick={onToggle}
          {...sortProps}
        >
          {/* 主机图标用无底块线框，层级靠加粗标题区分，避免灰块与图形叠成重块。 */}
          <span className={`flex size-(--qn-tree-icon-size) shrink-0 items-center justify-center ${current ? 'text-qn-text' : 'text-qn-muted'}`} aria-hidden>
            <TargetGlyph target={target} className="size-3.75 stroke-[1.75]" />
          </span>
          <span
            className={`min-w-0 flex-1 truncate font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-list-font-size)] font-semibold ${current ? 'text-qn-text' : 'text-qn-text/80'}`}
          >
            {name}
          </span>
          <span className="sr-only">{stateLabel}</span>
          <span aria-hidden className="hidden shrink-0 items-center text-qn-muted group-hover:flex group-has-focus-visible:flex">
            {sortProps && <span className="flex size-5 items-center justify-center"><GripVertical size={14} /></span>}
            <span className="flex size-5 items-center justify-center">
              <ChevronRight size={15} className={`transition-transform ${collapsed ? '' : 'rotate-90'}`} />
            </span>
          </span>
        </button>
        {showState && (
          <span
            aria-hidden
            className={`shrink-0 font-(family-name:--qn-sidebar-font-family) text-[length:var(--qn-sidebar-list-detail-font-size)] group-hover:hidden ${menuOpen ? 'hidden' : ''} ${
              state === 'error' ? 'text-qn-danger' : collapsed ? 'text-qn-dim' : 'text-qn-muted'
            }`}
          >
            {stateLabel}
          </span>
        )}
        <span className={`shrink-0 items-center group-hover:flex ${menuOpen ? 'flex' : 'hidden'}`}>
          <IconButton label={addLabel} size="sm" tooltip={false} data-qn-tip={addLabel} onClick={() => openPicker(target.id)}>
            <FolderPlus size={14} />
          </IconButton>
          {disabled ? null : active ? (
            target.kind !== 'local' && (
              <IconButton label={disconnectLabel} size="sm" tooltip={false} data-qn-tip={disconnectLabel} onClick={() => actions.onDisconnect(target.id)}>
                <Unplug size={14} />
              </IconButton>
            )
          ) : (
            <IconButton label={connectLabel} size="sm" tooltip={false} data-qn-tip={connectLabel} onClick={() => actions.onConnect(target.id)}>
              <Wifi size={14} />
            </IconButton>
          )}
          <TargetMenu target={target} actions={actions} inSidebar onOpenChange={setMenuOpen} />
        </span>
        <StatusDot className={`size-(--qn-sidebar-dot-size) ${targetDotClass[state]} group-hover:hidden ${menuOpen ? 'hidden' : ''}`} title={stateLabel} />
      </div>
      <TargetConnectError targetId={target.id} onRetry={() => actions.onConnect(target.id)} />
    </div>
  )
}

const SIDEBAR_RECONNECT_GRACE_MS = 5000

/** 目标连接失败提示：主机标题下与按项目显示的列表共用。 */
export function TargetConnectError({ targetId, withName, onRetry }: { targetId: string; withName?: boolean; onRetry: () => void }) {
  const error = useTargets((s) => s.states[targetId]?.state === 'error' && !s.dismissedSidebarErrors[targetId]
    ? s.connectErrors[targetId] : undefined)
  const reconnectStartedAt = useTargets((s) => s.states[targetId]?.reconnectStartedAt)
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const [visibleSince, setVisibleSince] = useState<number>()

  useEffect(() => {
    if (reconnectStartedAt === undefined) return
    const remaining = reconnectStartedAt + SIDEBAR_RECONNECT_GRACE_MS - Date.now()
    if (remaining <= 0) {
      setVisibleSince(reconnectStartedAt)
      return
    }
    // 按断线时间计时，后续失败更换文案或切换布局时沿用同一段等待时间。
    const timer = window.setTimeout(() => setVisibleSince(reconnectStartedAt), remaining)
    return () => window.clearTimeout(timer)
  }, [reconnectStartedAt])

  if (isTargetDisabled(target) || !error || (reconnectStartedAt !== undefined && visibleSince !== reconnectStartedAt)) return null
  // 按项目显示时在错误前加主机名。先翻译错误再拼接，确保能匹配译文。
  const message = withName && target ? `${targetDisplayName(target)}: ${translateMessage(error)}` : error
  return <ErrorNote message={message} variant="compact" className="mx-1 mb-1 mt-0.5" onRetry={onRetry}
    onClose={() => useTargets.getState().dismissSidebarError(targetId)} />
}
