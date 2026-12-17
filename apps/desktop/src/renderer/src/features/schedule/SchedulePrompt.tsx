import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { AGENT_CAPABILITIES, insertSkillToken, t } from '@qn/codex-client'
import type { AgentKind, ScheduleSkill } from '@qn/protocol'
import { SlashOption } from '../../components/ComposerSlashMenu'
import { PopoverAnchor, PopoverContent, PopoverRoot } from '../../components/primitives'
import { revealActiveOption } from '../../components/SearchSelect'
import { sessionKey } from '../../lib/agents'
import { filterSlashItems, slashToken, type SlashItem } from '../../lib/attachments'
import { useCodex } from '../../store/codex'
import { skillsKey, useSkills } from '../../store/skills'
import { FieldName } from './ScheduleTimeField'

const MAX_PROMPT_LENGTH = 16_000

/** 当前项目和 Agent 已读取的技能。 */
export function useScheduleSkills(targetId: string, agent: AgentKind, cwd: string) {
  const directory = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.openedConfig?.directory)
  return useSkills((state) => state.lists[skillsKey(targetId, agent, cwd, directory)])
}

export function SchedulePrompt({ agent, targetId, cwd, value, disabled, skillPickerDisabled, onChange, onPick }: {
  agent: AgentKind
  targetId: string
  cwd: string
  value: string
  disabled: boolean
  skillPickerDisabled: boolean
  onChange: (value: string) => void
  onPick: (skill: ScheduleSkill) => void
}) {
  const id = useId()
  const listId = `${id}-skills`
  const input = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const [caret, setCaret] = useState(0)
  // 只在输入时弹出，点到已有的技能标记上不打扰编辑。
  const [typing, setTyping] = useState(false)
  const [active, setActive] = useState(0)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const list = useScheduleSkills(targetId, agent, cwd)
  const available = AGENT_CAPABILITIES[agent].skills && !disabled && !skillPickerDisabled && !!targetId
  const token = typing && available ? slashToken(value, caret) : null
  const open = token !== null
  const matches = token ? filterSlashItems(list?.items ?? [], token.query) : []

  async function load() {
    if (loading) return
    setLoading(true)
    setFailed(false)
    try {
      const opened = await useCodex.getState().ensureOpen(targetId, agent)
      const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
      if (!opened || !session?.opened) {
        setFailed(true)
        return
      }
      await useSkills.getState().load(skillsKey(targetId, agent, cwd, session.openedConfig?.directory), cwd, session.rpc, true)
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => { if (open) void loadRef.current() }, [open])
  useEffect(() => setActive(0), [token?.query])
  useEffect(() => revealActiveOption(listRef.current), [active])
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return
    input.current?.focus()
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  }, [value])

  function choose(skill: SlashItem | undefined) {
    if (!token || !skill) return
    const next = insertSkillToken(value, token.start, token.end, skill.name)
    if (next.text.length > MAX_PROMPT_LENGTH) return
    pendingCaret.current = next.caret
    setCaret(next.caret)
    setTyping(false)
    onPick({ name: skill.name, path: skill.path ?? '' })
    onChange(next.text)
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!matches.length || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index + delta + matches.length) % matches.length)
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) choose(matches[active] ?? matches[0])
    }
  }

  return <div className="space-y-1">
    <label htmlFor={id}><FieldName required>{t('提示词')}</FieldName></label>
    <PopoverRoot open={open} onOpenChange={(next) => { if (!next) setTyping(false) }}>
      <PopoverAnchor asChild>
        <textarea id={id} ref={input} className="qn-input min-h-24 w-full resize-y" value={value}
          maxLength={MAX_PROMPT_LENGTH} required disabled={disabled}
          placeholder={t('输入每次运行时要发送给 Agent 的消息，输入 / 选择技能')}
          aria-autocomplete="list" aria-controls={open ? listId : undefined}
          aria-activedescendant={matches.length ? `${listId}-${active}` : undefined}
          onChange={(event) => {
            setCaret(event.target.selectionStart)
            setTyping(true)
            onChange(event.target.value)
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown} />
      </PopoverAnchor>
      <PopoverContent aria-label={t('技能')} sideOffset={4}
        className="flex max-h-[min(320px,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) flex-col overflow-hidden p-1"
        // 焦点始终留在提示词里，边输入边筛选。
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) event.preventDefault()
        }}>
        {!matches.length && <p role="status" className="px-2.5 py-2 text-ui-sm text-qn-muted">
          {loading || list?.loading ? t('正在加载技能…')
            : failed || list?.error ? t('加载技能失败')
            : !list ? t('正在加载技能…') : list.items.length ? t('没有匹配的技能') : t('当前项目没有可选技能')}
        </p>}
        <div ref={listRef} id={listId} role="listbox" aria-label={t('技能')} className="qn-scroll relative min-h-0 overflow-y-auto">
          {matches.map((item, index) => <SlashOption key={item.id} id={`${listId}-${index}`} tabIndex={-1}
            item={item} index={index} selected={index === active} onHover={setActive} onChoose={choose} />)}
        </div>
      </PopoverContent>
    </PopoverRoot>
  </div>
}
