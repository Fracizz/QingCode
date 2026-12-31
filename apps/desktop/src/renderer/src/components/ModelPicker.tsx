import { useEffect, useMemo, useRef, useState, type ComponentPropsWithRef, type ReactNode } from 'react'
import { contextPreviewRows, claudeFastModeNotice, modelSpeedOptions, estimatedTurnUsage, formatContextWindowTokens, modelPickerLabels, modelPickerName, t, toggleHiddenModel, ULTRAFAST_BOLT_PATH, withoutHiddenModels, type contextSpeed, type HiddenModels } from '@qn/codex-client'
import { Check, ChevronDown, Eye, EyeOff, RotateCw, SlidersHorizontal, Zap } from 'lucide-react'
import type { AgentKind } from '../../../shared/backendApi'
import { sessionKey } from '../lib/agents'
import { cn } from '../lib/cn'
import {
  contextUsage,
  effortLabel,
  effortTooltip,
  filterModels,
  localizeModelDescription,
  resolveSelection,
  type ModelOption, type ModelPrefs,
} from '../lib/models'
import { useSetting, useSettings } from '../features/settings/settingsStore'
import { useCodex } from '../store/codex'
import { prefsFor, useModels } from '../store/models'
import { ListOption } from './ListOption'
import { LoadingIcon } from './LoadingIcon'
import { ProgressRing } from './ProgressRing'
import { PopoverContent, PopoverRoot, PopoverTrigger, Tip } from './primitives'
import { SearchField } from './SearchField'
import { EmptyState, ErrorNote, IconButton, Modal, Spinner } from './ui'

const MODEL_LIST_RETRY_MS = 3_000
const modelTriggerClass = 'qn-composer-control inline-flex h-8 min-w-0 max-w-[16rem] items-center gap-1 rounded-lg px-2 text-ui'

/**
 * 输入框里的模型选择器（参考 Codex）：搜索模型 → 选模型 → 推理强度分段 → 速度档位。
 * 选择按 agent 记在本机，发送时作为 turn/start 的 model / effort / serviceTier 覆盖项。
 */
export function ModelPicker({ targetId, agent, threadId, open: controlledOpen, onOpenChange, draftSelection, speed = true }: {
  targetId: string
  agent: AgentKind
  threadId: string | null
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 终端启动参数不含速度档位，此时不显示。 */
  speed?: boolean
  draftSelection?: { prefs: ModelPrefs; onChange: (prefs: ModelPrefs) => void }
}) {
  const key = sessionKey(targetId, agent)
  const rpc = useCodex((s) => {
    const session = s.sessions[key]
    return session?.opened ? session.rpc : undefined
  })
  const directory = useCodex((s) => s.sessions[key]?.openedConfig?.directory)
  const hasClaudeTurn = useCodex((s) => agent === 'claude' && threadId !== null &&
    s.sessions[key]?.state.threads[threadId]?.turns?.some((turn) => turn.outcome !== undefined) === true)
  const list = useModels((s) => s.lists[key])
  // 草稿从最近一次发送的配置开始，手动改选只影响当前草稿或会话。
  const prefs = useModels((s) => draftSelection?.prefs ?? prefsFor(s, targetId, agent, threadId))
  const load = useModels((s) => s.load)
  const setPrefs = useModels((s) => s.setPrefs)
  const [ownOpen, setOwnOpen] = useState(false)
  const open = controlledOpen ?? ownOpen
  const setOpen = onOpenChange ?? setOwnOpen
  const ensureOpen = useCodex((s) => s.ensureOpen)
  const savedConfig = useCodex((s) => {
    const thread = threadId ? s.sessions[key]?.state?.threads[threadId] : undefined
    return thread?.lastTurnConfig ?? thread?.savedConfig
  })
  const seedFromHistory = useModels((s) => s.seedFromHistory)
  const scope = { targetId, threadId, saved: savedConfig }
  const pickPrefs = (patch: Partial<ModelPrefs>) => {
    if (draftSelection) draftSelection.onChange({ ...prefs, ...patch })
    else setPrefs(agent, patch, scope)
  }
  // 打开历史会话后，本机没记录就沿用该会话上次用的模型与强度，而不是最近一次在别处的选择。
  // 模型列表就绪后才能把历史里的模型对应到选项（Claude 历史记的是完整模型 ID），列表变化时重试。
  const listedModels = list?.models
  useEffect(() => {
    if (threadId) seedFromHistory(targetId, agent, threadId, savedConfig)
  }, [seedFromHistory, targetId, agent, threadId, savedConfig, listedModels])

  useEffect(() => {
    if (rpc) void load(targetId, agent, rpc, agent === 'claude' || (agent === 'pi' && threadId !== null))
  }, [rpc, threadId, directory, hasClaudeTurn, load, targetId, agent])

  useEffect(() => {
    if (open && agent === 'codex' && !rpc) void ensureOpen(targetId, agent)
  }, [open, agent, rpc, targetId, ensureOpen])

  // 会话切换中途的 model/list 偶尔失败且之后没有依赖变化触发重拉，按钮会一直停在通用名称；打开选择器时自动重试。
  // 每次打开只重试一次，仍失败就交给列表里的“重试”，避免失败与重拉来回循环。
  const models = list?.models ?? []
  const failedEmpty = !!list?.error && !list.loading && models.length === 0
  const retriedOnOpen = useRef(false)
  useEffect(() => {
    if (!open) {
      retriedOnOpen.current = false
      return
    }
    if (rpc && failedEmpty && !retriedOnOpen.current) {
      retriedOnOpen.current = true
      void load(targetId, agent, rpc, true)
    }
  }, [open, rpc, failedEmpty, load, targetId, agent])

  // 不打开选择器时按钮也会停在通用名称“模型”：失败后稍等自动重拉一次（会话刚切换时多半已就绪）。
  // 每个 rpc 只自动重试一次，成功拿到列表后清零，之后再失败还能再试。
  const autoRetried = useRef<unknown>(null)
  useEffect(() => {
    if (models.length > 0) autoRetried.current = null
    if (!rpc || !failedEmpty || autoRetried.current === rpc) return
    const timer = setTimeout(() => {
      autoRetried.current = rpc
      void load(targetId, agent, rpc, true)
    }, MODEL_LIST_RETRY_MS)
    return () => clearTimeout(timer)
  }, [rpc, failedEmpty, models.length, load, targetId, agent])

  const selection = useMemo(() => resolveSelection(models, prefs), [models, prefs])
  const speeds = speed ? modelSpeedOptions(agent, selection.model) : []
  const selectedSpeed = speeds.find((speed) => speed.id === selection.serviceTier)
  // Claude 快速模式会额外计费，开启前单独确认。换会话或模型后作废。
  const [confirmFast, setConfirmFast] = useState(false)
  useEffect(() => { setConfirmFast(false) }, [targetId, agent, threadId, selection.model?.model, speeds.length])
  const { name, effort, tooltip } = modelPickerLabels(selection.model, effortLabel(selection.effort), agent)
  const empty = models.length === 0 && !list?.loading && !list?.error
  if (!rpc || (!open && empty && agent !== 'pi')) return null

  const pick = (model: string) => {
    const option = models.find((item) => item.model === model)
    // 换模型时强度若不被新模型支持，交给 resolveSelection 回落到默认，这里不清空偏好里的强度。
    pickPrefs({ model, ...(option && prefs.effort && !option.efforts.some((e) => e.value === prefs.effort) ? { effort: null } : {}) })
  }

  return <>
    <ModelPickerPopover agent={agent} open={open} setOpen={setOpen} models={models}
      selectedModel={selection.model?.model} pick={pick} loading={list?.loading} error={list?.error}
      reload={(refresh) => void load(targetId, agent, rpc, true, refresh)}
      trigger={{ label: t('选择模型与推理强度'), name, effort, tooltip: selection.model ? tooltip : undefined, speed: selectedSpeed }}>
      {selection.model && <ModelSettings efforts={selection.model.efforts} selectedEffort={selection.effort}
        speeds={speeds} selectedSpeed={selection.serviceTier}
        onEffort={(effort) => pickPrefs({ effort })} onSpeed={(serviceTier) => {
          if (agent !== 'claude' || !serviceTier) return pickPrefs({ serviceTier })
          if (serviceTier === selection.serviceTier) return
          setOpen(false)
          setConfirmFast(true)
        }} />}
    </ModelPickerPopover>
    {confirmFast && (
      <Modal title={t('速度')} onClose={() => setConfirmFast(false)}
        footer={<div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={() => setConfirmFast(false)}>{t('取消')}</button>
          <button type="button" className="qn-button" onClick={() => {
            setConfirmFast(false)
            pickPrefs({ serviceTier: 'fast' })
          }}>{t('确认切换')}</button>
        </div>}>
        <p className="text-ui text-qn-muted">{claudeFastModeNotice()}</p>
      </Modal>
    )}
  </>
}

export function ModelSettings({ efforts, selectedEffort, speeds, selectedSpeed, onEffort, onSpeed, disabled }: {
  efforts: ModelOption['efforts']
  selectedEffort?: string | null
  speeds: ReturnType<typeof modelSpeedOptions>
  selectedSpeed?: string | null
  disabled?: boolean
  onEffort: (value: string) => void
  onSpeed: (id: string | null) => void
}) {
  if (!efforts.length && !speeds.length) return null
  // 七档时收紧间距，英文名称较长，让分段控件独占一行并按按钮换行。
  const compactEfforts = efforts.length > 6
  return (
    <div className="shrink-0 space-y-2 border-t border-qn-border px-3.5 py-3">
      {efforts.length > 0 && (
        <div className={cn('flex items-center justify-between gap-x-3 gap-y-1', compactEfforts && 'flex-wrap')}>
          <span className="shrink-0 text-ui-sm text-qn-muted">{t('推理强度')}</span>
          <div
            className={cn('qn-segment flex flex-wrap justify-end',
              compactEfforts ? 'grow basis-72 gap-0.5 [&:lang(en)]:basis-full' : 'gap-1')}
            role="radiogroup"
            aria-label={t('推理强度')}
          >
            {efforts.map((effort) => (
              <Tip key={effort.value} label={effortTooltip(effort.value, effort.description)}>
                <button
                  type="button"
                  role="radio"
                  disabled={disabled}
                  aria-checked={effort.value === selectedEffort}
                  className={cn('h-8 flex-1 whitespace-nowrap text-ui-sm',
                    compactEfforts ? 'px-1 [&:lang(en)]:basis-1/5' : 'px-2.5')}
                  onClick={() => onEffort(effort.value)}
                >
                  {effortLabel(effort.value)}
                </button>
              </Tip>
            ))}
          </div>
        </div>
      )}
      {speeds.length > 0 && (
        <div className="flex items-center justify-between gap-3">
          <span className="shrink-0 text-ui-sm text-qn-muted">{t('速度')}</span>
          <div className="qn-segment flex flex-wrap justify-end gap-1" role="radiogroup" aria-label={t('速度')}>
            {speeds.map((speed) => (
              <button key={speed.id ?? ''} type="button" role="radio"
                disabled={disabled}
                aria-checked={selectedSpeed === speed.id}
                data-qn-tip={speed.description || undefined}
                className="h-8 whitespace-nowrap px-2.5 text-ui-sm"
                onClick={() => onSpeed(speed.id)}>
                {speed.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** 共用列表、搜索和隐藏设置，底部控件由实际会话能力提供。 */
export function ModelPickerPopover({ agent, open, setOpen, models, selectedModel, pick, loading, error,
  reload, source, trigger, lockedReason, actions, children }: {
  agent: AgentKind
  open: boolean
  setOpen: (open: boolean) => void
  models: ModelOption[]
  selectedModel?: string
  pick: (model: string) => void
  loading?: boolean
  error?: string | null
  reload: (refresh: boolean) => void
  source?: string
  actions?: ReactNode
  lockedReason?: string
  trigger: {
    label: string
    name: string
    effort?: string
    tooltip?: string
    speed?: { label: string; boltCount: number }
    disabled?: boolean
  }
  children: ReactNode
}) {
  const { name, effort, tooltip, speed: selectedSpeed } = trigger
  const [query, setQuery] = useState('')
  // 管理模式：列出全部模型，点行切换隐藏；名单存在电脑设置里，手机经网关只读同一份。
  const [managing, setManaging] = useState(false)
  const hiddenList = useSetting((settings) => settings.general.hiddenModels?.[agent])
  const updateSettings = useSettings((s) => s.update)
  const searchRef = useRef<HTMLInputElement>(null)

  const filtered = useMemo(() => filterModels(models, query), [models, query])
  const visible = useMemo(
    () => managing ? filtered : withoutHiddenModels(filtered, hiddenList),
    [managing, filtered, hiddenList],
  )

  const toggleHidden = (model: string) => {
    const next: HiddenModels = {}
    next[agent] = toggleHiddenModel(hiddenList, model)
    void updateSettings({ general: { hiddenModels: next } })
  }

  useEffect(() => {
    if (!open) {
      setQuery('')
      setManaging(false)
    }
  }, [open])

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={modelTriggerClass}
          disabled={trigger.disabled}
          aria-label={trigger.label}
          aria-description={selectedSpeed?.label}
          data-qn-tip={open ? undefined : tooltip}
          data-qn-tip-align="start"
        >
          {loading && models.length === 0 ? (
            <LoadingIcon size={13} />
          ) : selectedSpeed && selectedSpeed.boltCount > 0 && (
            <span className="inline-flex shrink-0 text-qn-warn" aria-hidden>
              {selectedSpeed.boltCount === 2 ? (
                <svg className="qn-ultrafast-icon" width={15} height={13} viewBox="0 0 26 24" fill="none"
                  stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <path d={ULTRAFAST_BOLT_PATH} />
                </svg>
              ) : <Zap size={13} />}
            </span>
          )}
          <span className="truncate">{name}</span>
          {effort && <span className="qn-composer-effort">{effort}</span>}
          <ChevronDown size={14} className="shrink-0" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="qn-chat-float qn-scroll flex max-h-(--radix-popover-content-available-height) w-[min(420px,calc(100vw-32px))] flex-col overflow-y-auto overscroll-contain p-0"
        onEscapeKeyDown={(event) => {
          if (query && document.activeElement === searchRef.current) {
            event.preventDefault()
            setQuery('')
          }
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          searchRef.current?.focus({ preventScroll: true })
        }}
      >
        <SearchField
          onClear={query ? () => setQuery('') : undefined}
          ref={searchRef}
          label={t('搜索模型')}
          boxed
          className="mx-3.5 my-3 shrink-0"
          inputClassName="text-ui"
          placeholder={t('搜索模型…')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && visible[0] && !managing && !lockedReason) {
              event.preventDefault()
              pick(visible[0].model)
              setQuery('')
            }
          }}
        />
        {lockedReason && <p role="status" className="shrink-0 px-3.5 pb-2 text-ui-sm text-qn-muted">{lockedReason}</p>}
        {models.length > 0 && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-qn-border px-3.5 py-1.5">
            <span className="min-w-0 truncate text-ui-sm text-qn-muted">
              {managing
                ? t('隐藏的模型不会出现在电脑和手机的模型列表中')
                : hiddenList?.length ? t('{count} 个模型已隐藏', { count: hiddenList.length }) : source}
            </span>
            <span className="flex shrink-0 items-center gap-0.5">
            {actions}
            <IconButton
              size="sm"
              className="h-7 w-7"
              // pi 只在进程启动时加载模型配置，刷新会重启空闲的 Pi 进程。
              label={agent === 'pi' ? t('刷新模型列表（重新读取 Pi 模型配置）') : t('刷新模型列表')}
              disabled={loading}
              onClick={() => reload(true)}
            >
              <RotateCw size={13} className={cn(loading && 'animate-spin motion-reduce:animate-none')} aria-hidden />
            </IconButton>
            <button
              type="button"
              aria-pressed={managing}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-ui-sm outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
                managing ? 'bg-qn-active text-qn-text' : 'text-qn-muted hover:bg-qn-hover hover:text-qn-text',
              )}
              onClick={() => setManaging((value) => !value)}
            >
              {managing ? t('完成') : <><SlidersHorizontal size={13} aria-hidden /> {t('管理模型')}</>}
            </button>
            </span>
          </div>
        )}

        <div className="qn-scroll min-h-12 max-h-80 space-y-1 overflow-y-auto p-1.5" role="listbox" aria-label={t('模型')}>
          <ErrorNote
            message={error ?? null}
            variant="compact"
            onRetry={() => reload(false)}
          />
          {loading && models.length === 0 && (
            <div className="px-2.5 py-3"><Spinner label={t('正在加载模型…')} /></div>
          )}
          {!loading && visible.length === 0 && models.length > 0 && (
            <EmptyState className="px-2.5 py-3 leading-5">{t('没有匹配的模型')}</EmptyState>
          )}
          {agent === 'pi' && !models.length && !loading && !error && (
            <EmptyState className="px-2.5 py-3 leading-5">
              <p>{t('暂无可用模型。请在目标机器的 Pi 中配置模型后重试。')}</p>
              <button type="button" className="qn-button-subtle qn-button-sm" onClick={() => reload(false)}>
                {t('重新加载')}
              </button>
            </EmptyState>
          )}
          {managing && visible.map((model) => {
            const hidden = hiddenList?.includes(model.model) === true
            const name = modelPickerName(model, agent)
            return (
              <button
                key={model.id}
                type="button"
                aria-pressed={!hidden}
                aria-label={hidden ? t('显示 {name}', { name }) : t('隐藏 {name}', { name })}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
                onClick={() => toggleHidden(model.model)}
              >
                <span className={cn('min-w-0 flex-1 truncate text-ui', hidden ? 'text-qn-muted line-through' : 'font-medium text-qn-text')}>{name}</span>
                {hidden ? <EyeOff size={15} className="shrink-0 text-qn-muted" aria-hidden /> : <Eye size={15} className="shrink-0 text-qn-text" aria-hidden />}
              </button>
            )
          })}
          {!managing && visible.map((model) => {
            const selected = model.model === selectedModel
            return (
              <ListOption
                key={model.id}
                selected={selected}
                disabled={!!lockedReason}
                data-qn-tip={model.resolvedModel ?? model.model}
                className="px-3 py-2.5"
                onClick={() => pick(model.model)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui font-medium text-qn-text">{modelPickerName(model, agent)}</span>
                  {model.description && (
                    <span className="mt-0.5 line-clamp-2 block text-ui-sm leading-5 text-qn-muted">
                      {localizeModelDescription(model.description)}
                    </span>
                  )}
                </span>
                {selected && <Check size={16} className="shrink-0 text-qn-accent" aria-hidden />}
              </ListOption>
            )
          })}
        </div>

        {children}
      </PopoverContent>
    </PopoverRoot>
  )
}

function usageTone(percent: number): string {
  return percent >= 90 ? 'var(--color-qn-danger)' : percent >= 75 ? 'var(--color-qn-warn)' : 'var(--color-qn-muted)'
}

/** 悬浮详情卡：标题 + 已用/窗口 + 进度条；只有单轮统计时列出 tokens。 */
function ContextUsageCard({ tokenUsage, agent }: { tokenUsage: unknown; agent: AgentKind }) {
  const usage = contextUsage(tokenUsage)
  const turn = estimatedTurnUsage(tokenUsage)
  if (usage) {
    const rows = contextPreviewRows(tokenUsage, agent)
    const fill = usage.percent >= 90 ? 'bg-qn-danger' : usage.percent >= 75 ? 'bg-qn-warn' : 'bg-qn-accent'
    return (
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-medium text-qn-text">{t('上下文')}</span>
          <span className="shrink-0 tabular-nums text-qn-muted">
            {formatContextWindowTokens(usage.used)} / {formatContextWindowTokens(usage.window)}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-qn-text/10" role="progressbar"
          aria-label={t('上下文占用')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={usage.percent}>
          <div className={cn('h-full rounded-full transition-[width] duration-(--qn-motion-medium)', fill)} style={{ width: `${usage.percent}%` }} />
        </div>
        {rows.length > 0 && <>
          <div className="text-ui-xs text-qn-muted">{agent === 'pi' ? t('最近一轮用量') : t('最近上报明细')}</div>
          <dl className="space-y-0.5 tabular-nums">{rows.map(({ label, count, included }) => <div key={label} className={cn('flex justify-between gap-2', included && 'ps-2 text-qn-muted')}>
            <dt>{label}</dt>
            <dd>{formatContextWindowTokens(count)}</dd>
          </div>)}</dl>
        </>}
      </div>
    )
  }
  if (turn) {
    return (
      <div className="space-y-1">
        <p className="font-medium text-qn-text">{t('最近上报的单轮用量')}</p>
        <p className="tabular-nums text-qn-muted">{formatContextWindowTokens(turn.tokens)}</p>
      </div>
    )
  }
  return <p className="text-qn-muted">{t('暂无对话用量')}</p>
}

/**
 * 用量统一显示为圆环，随 tokenUsage 实时更新；悬浮显示详情卡，点击打开会话用量面板。
 * 没有窗口大小（Claude、pi 只有单轮统计）时只画底环。
 */
export function ContextRing({ tokenUsage, agent = 'codex', speed, ...buttonProps }: {
  agent?: AgentKind
  tokenUsage: unknown
  speed?: ReturnType<typeof contextSpeed>
} & ComponentPropsWithRef<'button'>) {
  const usage = contextUsage(tokenUsage)
  const turn = usage ? null : estimatedTurnUsage(tokenUsage)
  // 草稿没有会话也没有用量时不占位置。
  if (!buttonProps.onClick && !usage && !turn) return null
  const percent = usage?.percent ?? 0
  const label = usage ? t('上下文已用 {percent}%', { percent })
    : turn ? t('查看最近一轮用量') : t('查看对话用量')
  const ring = (
    <span className="relative shrink-0" style={{ color: usageTone(percent) }} aria-hidden>
      <ProgressRing percent={percent} size={22} fillBounds />
      {/* 高用量数字沿用额度提示红，确保在石墨灰输入框上仍清晰。 */}
      {/* 数字字形在行框内偏下，微调到圆心。 */}
      {usage && <span className={cn(
        'absolute inset-0 grid -translate-y-[0.5px] place-items-center text-[10px] leading-none font-medium tabular-nums',
        percent >= 90 && 'text-qn-quota-danger',
        percent === 100 && 'scale-x-85',
      )}>{percent}</span>}
    </span>
  )
  const card = <>
    {(usage || turn || !speed?.value) && <ContextUsageCard tokenUsage={tokenUsage} agent={agent} />}
    {speed?.value && <div className="flex items-baseline justify-between gap-2 pt-1.5">
      <span className="text-qn-muted">{speed.title}</span>
      <span className="shrink-0 tabular-nums text-qn-text">{speed.value}</span>
    </div>}
  </>
  const cardClass = 'w-56 px-3 py-2.5'
  if (buttonProps.onClick) {
    return (
      <Tip label={card} side="top" align="end" className={cardClass}>
        <IconButton label={label} tooltip={false} className="data-[state=open]:bg-qn-active" {...buttonProps}>{ring}</IconButton>
      </Tip>
    )
  }
  return (
    <Tip label={card} side="top" align="end" className={cardClass}>
      <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg" role="img" aria-label={label} tabIndex={0}>
        {ring}
      </span>
    </Tip>
  )
}
