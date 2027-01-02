import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Bot,
  ChartColumn,
  FolderSync,
  HardDrive,
  Info,
  Languages,
  Network,
  Palette,
  Plus,
  Puzzle,
  SlidersHorizontal,
  Smartphone,
  SquareTerminal,
} from 'lucide-react'
import { t } from '@qn/codex-client'
import type { DirectTarget, SshTarget } from '../../../../shared/backendApi'
import { cn } from '../../lib/cn'
import { MobileSettings } from '../../components/MobileSettings'
import { SearchField } from '../../components/SearchField'
import { EmptyState, ErrorNote, Spinner } from '../../components/ui'
import { AppearanceSection } from './AppearanceSection'
import { AboutSection } from './AboutSection'
import { AgentSection } from './AgentSection'
import { ConfigTransferSection } from './ConfigTransferSection'
import { ConnectionSection } from './ConnectionSection'
import { GeneralSection } from './GeneralSection'
import { PluginsSection } from './PluginsSection'
import { StorageSection } from './StorageSection'
import { TranslationSection } from './TranslationSection'
import { TerminalSection } from './TerminalSection'
import { UsageReportsSection } from './UsageReportsSection'
import { closeSettings, openSettings, useSettingsDialog } from './dialogState'
import { SectionHeading } from './fields'
import {
  SETTINGS_SECTIONS,
  SETTING_ITEMS,
  filterSettings,
  settingsSection,
  type SettingsSectionId,
} from './settingsModel'
import { useSettings } from './settingsStore'

export type SettingsPageProps = {
  /** 复用宿主的新增连接表单。 */
  onAddTarget?: (trigger: HTMLButtonElement) => void
  /** 复用宿主的 SSH 凭据和主机指纹确认流程。 */
  onConnectTarget?: (id: string) => void
  /** 编辑连接表单由宿主提供；不传时只隐藏编辑按钮。 */
  onEditTarget?: (target: SshTarget | DirectTarget, trigger: HTMLButtonElement) => void
  /** 删除连接由宿主确认后执行；不传时只隐藏删除按钮。 */
  onRemoveTarget?: (id: string) => void
  /** 打开首次使用引导的「准备 AI 助手」一步；不传时不显示入口。 */
  onCheckAgents?: () => void
}

function SectionIcon({ id }: { id: SettingsSectionId }) {
  switch (id) {
    case 'general':
      return <SlidersHorizontal size={16} />
    case 'appearance':
      return <Palette size={16} />
    case 'agents':
      return <Bot size={16} />
    case 'translation':
      return <Languages size={16} />
    case 'terminal':
      return <SquareTerminal size={16} />
    case 'connections':
      return <Network size={16} />
    case 'plugins':
      return <Puzzle size={16} />
    case 'usage':
      return <ChartColumn size={16} />
    case 'storage':
      return <HardDrive size={16} />
    case 'mobile':
      return <Smartphone size={16} />
    case 'transfer':
      return <FolderSync size={16} />
    case 'about':
      return <Info size={16} />
  }
}

export function SettingsPage({
  onAddTarget,
  onConnectTarget,
  onEditTarget,
  onRemoveTarget,
  onCheckAgents,
}: SettingsPageProps) {
  const load = useSettings((state) => state.load)
  const loading = useSettings((state) => state.loading)
  const saving = useSettings((state) => state.saving)
  const error = useSettings((state) => state.error)
  const dismissError = useSettings((state) => state.dismissError)

  const active = useSettingsDialog((state) => state.section) ?? 'general'
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const clearSearch = () => {
    setQuery('')
    searchRef.current?.focus()
  }
  const titleRef = useRef<HTMLHeadingElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void load()
    titleRef.current?.focus({ preventScroll: true })
  }, [load])

  useEffect(() => {
    setQuery('')
  }, [active])

  const filter = useMemo(() => filterSettings(query), [query])
  const searching = filter.query.length > 0
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [active, filter.query])

  const currentSection = settingsSection(active)
  const shown = searching
    ? filter.sections
    : currentSection
      ? [{
          id: currentSection.id,
          itemIds: SETTING_ITEMS.filter((item) => item.section === currentSection.id).map((item) => item.id),
        }]
      : []

  const renderSection = (id: SettingsSectionId, visible: (itemId: string) => boolean): ReactNode => {
    switch (id) {
      case 'general':
        return <GeneralSection visible={visible} searching={searching} />
      case 'appearance':
        return <AppearanceSection visible={visible} searching={searching} />
      case 'agents':
        return <AgentSection visible={visible} searching={searching} onCheckAgents={onCheckAgents} />
      case 'translation':
        return <TranslationSection onConnectTarget={onConnectTarget} />
      case 'terminal':
        return <TerminalSection visible={visible} />
      case 'connections':
        return <ConnectionSection visible={visible} onConnectTarget={onConnectTarget} onEditTarget={onEditTarget} onRemoveTarget={onRemoveTarget} />
      case 'plugins':
        return <PluginsSection visible={visible} />
      case 'usage':
        return <UsageReportsSection visible={visible} />
      case 'storage':
        return <StorageSection />
      case 'mobile':
        return <MobileSettings />
      case 'transfer':
        return <ConfigTransferSection visible={visible} />
      case 'about':
        return <AboutSection visible={visible} />
    }
  }

  return (
    <main
      aria-labelledby="settings-title"
      className="qn-vt-settings flex min-h-0 flex-1 flex-col bg-qn-bg text-ui text-qn-text"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
        event.preventDefault()
        if (query) clearSearch()
        else closeSettings()
      }}
    >
      {/* 左侧的返回入口和分类已说明所在页面，标题只留给读屏和打开时的初始焦点。 */}
      <h1 id="settings-title" ref={titleRef} tabIndex={-1} className="sr-only">{t('设置')}</h1>

      <div className="flex min-h-0 flex-1">
        {/* 返回、搜索与分类同列，靠底色与内容区分层，不画竖线。跨分类搜索结果显示在右侧内容区。 */}
        <div className="flex w-52 shrink-0 flex-col bg-qn-sidebar">
          <div className="shrink-0 space-y-2 px-3 pt-1 pb-2">
            <button
              type="button"
              className="qn-press flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-qn-muted hover:bg-qn-hover hover:text-qn-text focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
              onClick={closeSettings}
            >
              <ArrowLeft size={16} className="shrink-0" aria-hidden="true" />
              {t('返回工作区')}
            </button>
            <SearchField
              ref={searchRef}
              boxed
              className="w-full"
              label={t('搜索设置')}
              placeholder={t('搜索设置…')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onClear={query ? clearSearch : undefined}
            />
          </div>
          <nav
            aria-label={t('设置分类')}
            className="qn-scroll min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pt-1 pb-4"
          >
            {SETTINGS_SECTIONS.map((section) => {
              const current = active === section.id && !searching
              return (
                <button
                  key={section.id}
                  type="button"
                  aria-current={current ? 'page' : undefined}
                  onClick={() => {
                    setQuery('')
                    openSettings(section.id)
                  }}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-qn-outline-hover forced-colors:aria-[current=page]:outline',
                    current
                      ? 'bg-qn-nav-selected font-semibold text-qn-text'
                      : 'text-qn-muted hover:bg-qn-hover hover:text-qn-text',
                  )}
                >
                  <span aria-hidden="true" className={cn('shrink-0', current ? 'text-qn-brand' : 'text-qn-muted')}>
                    <SectionIcon id={section.id} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{section.label}</span>
                </button>
              )
            })}
          </nav>
          <div className="shrink-0 px-6 pb-4 text-ui-sm text-qn-muted empty:hidden" role="status">
            {loading ? <Spinner label={t('加载设置…')} /> : saving ? <Spinner label={t('保存中…')} /> : null}
          </div>
        </div>

        <div ref={scrollRef} className="qn-scroll qn-grouped-page min-w-0 flex-1 overflow-y-auto">
          <div className={cn(
            'mx-auto px-8 py-6',
            shown.length === 1 && shown[0]?.id === 'mobile' ? 'max-w-7xl' : 'max-w-5xl',
          )}>
            <ErrorNote message={error} onClose={dismissError} />
            {searching && (
              <p role="status" className="mb-4 text-ui text-qn-muted">
                {t('匹配到 {count} 项设置', { count: filter.itemIds.length })}
              </p>
            )}
            {shown.length === 0 ? (
              <EmptyState>{t('没有匹配的设置项，试试别的关键词。')}</EmptyState>
            ) : (
              shown.map(({ id, itemIds }) => {
                const section = settingsSection(id)
                const content = renderSection(id, (itemId) => itemIds.includes(itemId))
                return (
                  <section key={id} className="mb-8 last:mb-0">
                    <SectionHeading
                      title={section?.label ?? id}
                      description={section?.description}
                      action={id === 'connections' && onAddTarget && (
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          className="qn-button-subtle ml-auto flex shrink-0 items-center gap-1.5"
                          onClick={(event) => onAddTarget(event.currentTarget)}
                        >
                          <Plus size={14} aria-hidden />
                          {t('新增连接')}
                        </button>
                      )}
                    />
                    <div className="rounded-xl bg-qn-card p-4 shadow-[var(--qn-card-shadow)] sm:px-5">{content}</div>
                  </section>
                )
              })
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
