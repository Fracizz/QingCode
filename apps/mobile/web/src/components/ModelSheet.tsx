import { Check, ChevronDown, SlidersHorizontal, SquareTerminal, Zap } from 'lucide-react'
import { claudeFastModeNotice, modelPickerLabels, modelSpeedOptions, terminalModelChoices, terminalSpeedConfirmation, type TerminalModelSetting, t, translateMessage, ULTRAFAST_BOLT_PATH, withoutHiddenModels } from '@qn/codex-client'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { sessionKey } from '../agents'
import { effortHint, effortLabel, pickModel, prefsFor, resolveSelection, visibleModels, type ModelPrefs } from '../models'
import { useApp } from '../store'
import type { AgentKind } from '../types'
import { Button, Dialog, Loading, LoadingIcon, Note, SheetAction } from './ui'
import { SearchField } from './SearchField'

/** 可见模型超过这个数才显示搜索框。 */
const SEARCH_THRESHOLD = 8

/**
 * 输入区的"模型 · 推理强度"入口 + 底部弹层。
 * 数据来自当前会话 Agent 的 model/list，Claude 终端的速度切换单独确认。
 */
export function ModelPicker({ targetId, agent, open: controlledOpen, onOpenChange, terminal }: {
  terminal?: {
    model?: string
    /** 会话还没上报模型时的启动参数，只用于显示名称。 */
    launchModel?: string
    modelIds: boolean
    effort?: string
    effortPicker: boolean
    commandPicker: boolean
    fastMode?: boolean
    fastModeCommand?: boolean
    setOption: (setting: TerminalModelSetting) => Promise<void>
    disabled: boolean
    unavailable: boolean
    /** 运行中或切换尚未完成时，仍可查看选项。 */
    lockedReason?: string
    send: (command: string) => Promise<void>
  }
  targetId: string; agent: AgentKind; open?: boolean; onOpenChange?: (open: boolean) => void
}) {
  const key = sessionKey(targetId, agent)
  const opened = useApp((s) => s.sessions[key]?.opened === true)
  const opening = useApp((s) => s.sessions[key]?.opening === true)
  const openError = useApp((s) => s.sessions[key]?.openError)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const list = useApp((s) => s.models[key])
  // 手动改选只写入当前会话，发送确认后才更新新会话默认值。
  const threadId = useApp((s) => s.selectedThreadId)
  const draft = useApp((s) => s.selectedLocalDraftId ? s.localDrafts[s.selectedLocalDraftId] : undefined)
  const table = useApp((s) => s.modelPrefs)
  const saved = useApp((s) => {
    const thread = threadId ? s.sessions[key]?.state.threads[threadId] : undefined
    return thread?.lastTurnConfig ?? thread?.savedConfig
  })
  const prefs = useMemo(() => draft?.prefs ?? (draft?.preset
    ? { model: draft.preset.model, effort: draft.preset.effort, serviceTier: null }
    : prefsFor(table, agent, key, threadId, list?.models, saved)),
  [draft?.prefs, draft?.preset, table, agent, key, threadId, list?.models, saved])
  const load = useApp((s) => s.loadModels)
  const ensureOpen = useApp((s) => s.ensureOpen)
  const setModelPrefs = useApp((s) => s.setModelPrefs)
  const setPrefs = (target: string, kind: AgentKind, next: ModelPrefs) => setModelPrefs(target, kind, next, threadId)
  const [ownOpen, setOwnOpen] = useState(false)
  const open = !terminal?.unavailable && (controlledOpen ?? ownOpen)
  const setOpen = onOpenChange ?? setOwnOpen
  const [query, setQuery] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [hasMoreBelow, setHasMoreBelow] = useState(false)
  // 电脑端设置的隐藏名单，手机只读。
  const hidden = useApp((s) => s.agentSettings?.hiddenModels?.[agent])

  useEffect(() => {
    if (!open) setQuery('')
    if (terminal?.unavailable) setOwnOpen(false)
  }, [open, terminal?.unavailable])

  // 终端聊天只在用户打开选择器时取模型元数据。切换仍交给原 PTY。
  const terminalPicker = !!terminal
  useEffect(() => {
    if (!eventsConnected || (terminalPicker && !open)) return
    if (opened) {
      const cached = useApp.getState().models[key]
      // 打开选择器时重新读取空缓存，进行中的预取仍可以共用。
      if (open && cached && !cached.loading && !cached.error && cached.models.length === 0) {
        void load(targetId, agent, true)
      } else {
        void load(targetId, agent)
      }
    } else if (open) void ensureOpen(targetId, agent, { waitFor: 'agent' })
  }, [opened, open, eventsConnected, load, ensureOpen, key, targetId, agent, terminalPicker])

  function retryModels() {
    if (opened) void load(targetId, agent, true)
    else void ensureOpen(targetId, agent, { waitFor: 'agent' })
  }

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!open || !scroll || !content) return
    const update = () => setHasMoreBelow(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 1)
    update()
    // 筛选模型、切换模型和窗口高度变化都可能改变剩余可滚动距离。
    const observer = new ResizeObserver(update)
    observer.observe(scroll)
    observer.observe(content)
    scroll.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', update)
    }
  }, [open, opened])

  const models = list?.models ?? []
  const locked = !!(terminal?.disabled || terminal?.lockedReason)
  const choices = terminal && terminalModelChoices(models, terminal.model, terminal.modelIds, hidden, terminal)
  const selection = useMemo(() => resolveSelection(models, prefs), [models, prefs])
  const selectedModel = choices ? choices.selected : selection.model?.model
  const offered = choices?.options ?? models
  const options = withoutHiddenModels(visibleModels(offered, selectedModel, query), hidden)
  const searchable = withoutHiddenModels(offered, hidden).length > SEARCH_THRESHOLD || query !== ''

  const error = opened ? list?.error : openError
  const loading = eventsConnected && (opening || list?.loading || (open && !error && (!opened || !list)))
  const efforts = choices?.efforts ?? selection.model?.efforts ?? []
  const currentEffort = terminal ? terminal.effort : selection.effort
  const effortPending = choices?.canReadEffort && !currentEffort
  const speeds = choices?.speeds ?? modelSpeedOptions(agent, selection.model)
  const speedId = choices ? choices.speedId : selection.serviceTier
  const selectedSpeed = speeds.find((speed) => speed.id === speedId)
  const [pendingSpeed, setPendingSpeed] = useState<boolean>()
  useEffect(() => { setPendingSpeed(undefined) }, [locked, terminal?.unavailable, terminal?.model, terminal?.fastMode, speeds.length, key, threadId, selectedModel])
  function apply(setting: TerminalModelSetting) {
    if (terminal && !locked) void terminal.setOption(setting)
  }
  const { name, effort } = choices
    ? { name: choices.label, effort: effortPending ? t('档位待确认') : effortLabel(currentEffort) }
    : modelPickerLabels(selection.model, hidden, effortLabel(selection.effort))
  const modelDescription = [choices?.tooltip ?? name, effort && `${t('推理强度')} · ${effort}`, selectedSpeed?.label]
    .filter(Boolean).join(' · ')
  const close = () => {
    setOpen(false)
    setQuery('')
  }

  function runTerminal(command: string) {
    if (!terminal || terminal.disabled || locked) return
    close()
    void terminal.send(command)
  }

  return (
    <div className="qn-composer-model">
      <Button variant="ghost" onClick={() => setOpen(true)}
        disabled={terminal?.disabled} aria-label={terminal ? t('切换模型') : t('选择模型与推理强度')}
        aria-description={modelDescription} aria-haspopup="dialog" aria-expanded={open} title={modelDescription}>
        {loading && models.length === 0 && <LoadingIcon size={13} />}
        {(terminal?.fastMode || (selectedSpeed && selectedSpeed.boltCount > 0)) && (
          <span className="inline-flex shrink-0 text-qn-warn" aria-hidden>
            {selectedSpeed?.boltCount === 2 ? (
              <svg className="qn-ultrafast-icon" width={15} height={13} viewBox="0 0 26 24" fill="none"
                stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <path d={ULTRAFAST_BOLT_PATH} />
              </svg>
            ) : <Zap size={13} />}
          </span>
        )}
        {/* 窄屏只截断模型名，推理强度始终可见。 */}
        <span className="min-w-0 truncate">{name}</span>
        {effort && <span className="qn-composer-effort">{effort}</span>}
        <ChevronDown size={14} className="shrink-0" aria-hidden />
      </Button>
      {open && (
        <Dialog title={t('模型与推理强度')} onClose={close}>
          {/* 正文的滑动交给浏览器，避免在顶部向下滑时被弹层收起手势接管。 */}
          <div ref={scrollRef} className="qn-model-sheet-body" role="region" aria-label={t('模型与推理强度')} tabIndex={0}
            onTouchStart={(event) => event.stopPropagation()} onTouchEnd={(event) => event.stopPropagation()}>
            <div ref={contentRef}>
              {terminal?.lockedReason && <Note message={terminal.lockedReason} />}
              {choices?.tooltip && !choices.selected && (
                <p className="mb-2 break-words text-sm text-qn-muted">{t('当前终端模型为 {model}。', { model: choices.tooltip })}</p>
              )}
              {eventsConnected && !loading && error && <Note tone="error" message={error} actionLabel={t('重试')} onAction={retryModels} />}
              {efforts.length > 0 && (
                <div className="mb-3">
                  <div className="qn-label">{t('推理强度')}</div>
                  <div className={efforts.length > 6 ? 'qn-segment qn-efforts' : 'qn-segment'}
                    role="radiogroup" aria-label={t('推理强度')}>
                    {efforts.map((effort) => {
                      const active = effort.value === currentEffort
                      return (
                        <button
                          key={effort.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={locked}
                          onClick={() => {
                            if (!terminal) setPrefs(targetId, agent, { ...prefs, effort: effort.value })
                            else if (!active) apply({ effort: effort.value })
                          }}
                        >
                          {effortLabel(effort.value)}
                        </button>
                      )
                    })}
                  </div>
                  {currentEffort && effortHint(currentEffort) && (
                    <p className="qn-hint text-qn-muted">{effortHint(currentEffort)}</p>
                  )}
                </div>
              )}

              {searchable && (
                <SearchField className="mb-2" label={t('搜索模型')} query={query} onChange={setQuery} />
              )}
              {loading && models.length === 0 && <Loading text={t('正在加载模型…')} />}
              {!eventsConnected && models.length === 0 && <Note message={t('请先连接当前 Agent')} />}
              {eventsConnected && !loading && !error && options.length === 0 && (
                <Note message={query.trim() ? t('没有匹配的模型') : t('暂无可选模型')}
                  {...(models.length === 0 ? { actionLabel: t('重试'), onAction: retryModels } : {})} />
              )}
              {/* 紧凑单行列表：只显示模型名。描述由关键词粗略翻译，常与模型不符，手机上不再展示。 */}
              {options.length > 0 && (
                <div className="mb-3 qn-surface divide-y divide-qn-divider overflow-hidden" role="listbox" aria-label={t('模型')}>
                  {options.map((model) => {
                    const selected = model.model === selectedModel
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={locked}
                        className="qn-row px-3 py-2 active:bg-qn-raised focus-visible:outline-offset-[-2px]"
                        onClick={() => {
                          if (!terminal) setPrefs(targetId, agent, pickModel(models, prefs, model.model))
                          else if (!locked && !selected) void terminal.send('/model ' + model.model)
                        }}
                      >
                        <span className={`min-w-0 flex-1 truncate text-[15px] ${selected ? 'font-medium' : ''}`}>{translateMessage(model.displayName)}</span>
                        <Check size={16} className={`shrink-0 text-qn-accent${selected ? '' : ' invisible'}`} aria-hidden />
                      </button>
                    )
                  })}
                </div>
              )}

              {speeds.length > 0 && (
                <div className="mb-3">
                  <div className="qn-label">{t('速度')}</div>
                  <div className="qn-segment" role="radiogroup" aria-label={t('速度')}>
                    {speeds.map((speed) => (
                      <button key={speed.id ?? ''} type="button" role="radio" aria-checked={speedId === speed.id} disabled={locked}
                        onClick={() => {
                          // Claude 快速模式会额外计费，开启前与终端聊天一样单独确认。
                          if (!terminal && (agent !== 'claude' || !speed.id)) setPrefs(targetId, agent, { ...prefs, serviceTier: speed.id })
                          // 终端没有回执时“标准”只是默认显示，仍允许点选以明确关闭 CLI 记住的快速模式。
                          else if (!locked && (speedId !== speed.id || (terminal && terminal.fastMode === undefined))) {
                            close()
                            setPendingSpeed(speed.id === 'fast')
                          }
                        }}>
                        {speed.label}
                      </button>
                    ))}
                  </div>
                  {!terminal && selectedSpeed?.description && <p className="qn-hint text-qn-muted">{selectedSpeed.description}</p>}
                </div>
              )}
              {terminal && (
                <div className="qn-sheet-options">
                  <SheetAction icon={SquareTerminal} disabled={locked} onClick={() => runTerminal('/model')}>{t('在终端中选择模型')}</SheetAction>
                  {terminal.effortPicker && (!efforts.length || effortPending) && <SheetAction icon={SlidersHorizontal} disabled={locked}
                    onClick={() => runTerminal('/effort')}>{effortPending ? t('查看当前思考强度') :
                      terminal.commandPicker ? t('调整思考强度') : t('在终端中调整思考强度')}</SheetAction>}
                </div>
              )}
            </div>
          </div>
          <div className="qn-model-sheet-footer">
            <p className="qn-model-scroll-hint" aria-hidden={!hasMoreBelow}>
              {t('滑动查看更多')} <ChevronDown size={14} aria-hidden />
            </p>
            <Button variant="primary" className="w-full" onClick={close}>
              {t('完成')}
            </Button>
          </div>
        </Dialog>
      )}
      {!terminal?.unavailable && !locked && pendingSpeed !== undefined && speeds.length > 0 && (
        <Dialog title={t('速度')} onClose={() => setPendingSpeed(undefined)}>
          <p className="qn-hint text-qn-muted">{terminal ? terminalSpeedConfirmation(pendingSpeed) : claudeFastModeNotice()}</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setPendingSpeed(undefined)}>{t('取消')}</Button>
            <Button variant="primary" onClick={() => {
              setPendingSpeed(undefined)
              if (terminal) apply({ fastMode: pendingSpeed })
              else setPrefs(targetId, agent, { ...prefs, serviceTier: pendingSpeed ? 'fast' : null })
            }}>{t('确认切换')}</Button>
          </div>
        </Dialog>
      )}
    </div>
  )
}
