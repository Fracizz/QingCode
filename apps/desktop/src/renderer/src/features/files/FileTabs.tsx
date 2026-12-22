import { useLayoutEffect, useRef } from 'react'
import { FileDiff, FileText, Image as ImageIcon, TriangleAlert, X } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { sandboxRelativePath, t } from '@qn/codex-client'
import { LoadingIcon } from '../../components/LoadingIcon'
import { StatusDot } from '../../components/StatusDot'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { copyText } from '../../lib/clipboard'
import { cn } from '../../lib/cn'
import { isOnThisComputer } from '../../lib/webWorkbench'
import { useTargets } from '../../store/targets'
import { canRevealInExplorer, revealInExplorer } from '../explorer/revealInExplorer'
import { openLocalPath, revealLabel } from '../workspace/openLocal'
import { basename, fileKind } from './fileLinks'
import { tabLabel, type Tab } from './filesModel'
import { useFiles } from './filesStore'

async function copyWithNotice(text: string, confirmation: string): Promise<void> {
  useTargets.setState({ notice: await copyText(text) ? confirmation : t('复制失败') })
}

/** 独立成组件，菜单打开时才按当前项目判断能否定位。 */
function RevealTabItem({ tab }: { tab: Tab }) {
  if (tab.kind !== 'file' || !canRevealInExplorer(tab.targetId, tab.path)) return null
  return <ContextMenuItem onSelect={() => revealInExplorer(tab.targetId, tab.path)}>
    {t('在资源管理器中定位')}
  </ContextMenuItem>
}

/** 在系统文件管理器中选中文件，不限当前项目；远程目标和对话沙箱里的文件不在这台电脑上，不提供。 */
function SystemRevealTabItem({ tab }: { tab: Tab }) {
  if (tab.kind !== 'file' || !isOnThisComputer(tab.targetId) || sandboxRelativePath(tab.path) !== null) return null
  return <ContextMenuItem onSelect={() => void openLocalPath(tab.path, 'reveal')}>
    {revealLabel(window.qn?.platform)}
  </ContextMenuItem>
}

export function FileTabs({ tabs, activeId }: { tabs: Tab[]; activeId: string | undefined }) {
  const activate = useFiles((state) => state.activate)
  const requestClose = useFiles((state) => state.requestClose)
  const requestCloseAll = useFiles((state) => state.requestCloseAll)
  const activeTab = useRef<HTMLDivElement>(null)
  const closeTabs = (items: Tab[]) => requestCloseAll(items.map((tab) => tab.id))

  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  return (
    <div className="min-w-0 flex-1 self-stretch overflow-x-auto overflow-y-hidden [&::-webkit-scrollbar]:h-[3px] [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-qn-border-strong">
      <div role="tablist" aria-label={t('文件标签')} className="flex h-[calc(var(--spacing)*9-1px)] w-max items-center gap-1">
        {tabs.map((tab, index) => {
          const { name, directory } = tabLabel(tab)
          return <ContextMenu.Root key={tab.id}>
            <ContextMenu.Trigger asChild>
              <div
                ref={tab.id === activeId ? activeTab : undefined}
                role="tab"
                aria-selected={tab.id === activeId}
                tabIndex={0}
                data-qn-tip={tab.path}
                onClick={() => activate(tab.id)}
                onAuxClick={(event) => {
                  if (event.button === 1) requestClose(tab.id)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    activate(tab.id)
                  }
                }}
                className={cn(
                  'group/tab flex h-7 min-w-0 max-w-56 shrink-0 items-center gap-1.5 rounded-lg px-2 text-ui-sm outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
                  tab.id === activeId ? 'bg-qn-active text-qn-text' : 'text-qn-muted hover:bg-qn-hover',
                )}
              >
                {tab.busy || tab.saving ? (
                  <LoadingIcon size={12} className="text-qn-brand" />
                ) : tab.kind === 'diff' ? (
                  <FileDiff size={12} className="shrink-0 text-qn-dim" />
                ) : fileKind(tab.path) === 'image' ? (
                  <ImageIcon size={12} className="shrink-0 text-qn-dim" />
                ) : (
                  <FileText size={12} className="shrink-0 text-qn-dim" />
                )}
                {tab.dirty && <StatusDot className="bg-qn-warn" title={t('未保存')} />}
                {tab.diskChanged && (
                  <span className="shrink-0" data-qn-tip={t('磁盘已更改')} aria-label={t('磁盘已更改')}>
                    <TriangleAlert size={11} className="text-qn-danger" />
                  </span>
                )}
                <span className="truncate">{name}</span>
                <span className="truncate text-ui-xs text-qn-dim">{directory}</span>
                <IconButton
                  label={t('关闭 {name}', { name })}
                  size="sm"
                  tooltip={false}
                  className="ml-auto size-4 text-qn-dim"
                  onKeyDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    requestClose(tab.id)
                  }}
                >
                  <X size={11} />
                </IconButton>
              </div>
            </ContextMenu.Trigger>
            <ContextMenuContent aria-label={t('文件标签操作')}>
              <ContextMenuItem onSelect={() => requestClose(tab.id)}>{t('关闭标签')}</ContextMenuItem>
              <ContextMenuItem disabled={tabs.length < 2}
                onSelect={() => closeTabs(tabs.filter((item) => item.id !== tab.id))}>
                {t('关闭其他标签')}
              </ContextMenuItem>
              <ContextMenuItem disabled={index === 0} onSelect={() => closeTabs(tabs.slice(0, index))}>
                {t('关闭左侧标签')}
              </ContextMenuItem>
              <ContextMenuItem disabled={index === tabs.length - 1} onSelect={() => closeTabs(tabs.slice(index + 1))}>
                {t('关闭右侧标签')}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => closeTabs(tabs)}>{t('关闭全部标签')}</ContextMenuItem>
              {/* 审阅标签对应整个目录，没有单个文件可复制。 */}
              {!tab.review && <>
                <ContextMenuSeparator />
                <RevealTabItem tab={tab} />
                <SystemRevealTabItem tab={tab} />
                <ContextMenuItem onSelect={() => void copyWithNotice(basename(tab.path), t('已复制文件名'))}>
                  {t('复制文件名')}
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => void copyWithNotice(tab.path, t('已复制路径'))}>
                  {t('复制文件路径')}
                </ContextMenuItem>
              </>}
            </ContextMenuContent>
          </ContextMenu.Root>
        })}
      </div>
    </div>
  )
}
