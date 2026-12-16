import { useId, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { AGENT_CAPABILITIES, insertSkillToken, t } from '@qn/codex-client'
import { scheduleSkillsInPrompt, type AgentKind, type ScheduleSkill } from '@qn/protocol'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from '../../components/primitives'
import { sessionKey } from '../../lib/agents'
import { slashToken } from '../../lib/attachments'
import { useCodex } from '../../store/codex'
import { skillsKey, useSkills } from '../../store/skills'
import { FieldName } from './ScheduleTimeField'

const MAX_PROMPT_LENGTH = 16_000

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
  const input = useRef<HTMLTextAreaElement>(null)
  const pickedCaret = useRef<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const key = sessionKey(targetId, agent)
  const directory = useCodex((state) => state.sessions[key]?.openedConfig?.directory)
  const list = useSkills((state) => state.lists[skillsKey(targetId, agent, cwd, directory)])

  async function load() {
    if (loading) return
    setLoading(true)
    setFailed(false)
    try {
      const opened = await useCodex.getState().ensureOpen(targetId, agent)
      const session = useCodex.getState().sessions[key]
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

  function insertion(skill: ScheduleSkill) {
    const start = input.current?.selectionStart ?? value.length
    const end = input.current?.selectionEnd ?? start
    if (scheduleSkillsInPrompt(value, [skill]).length) return { text: value, caret: end }
    const partial = start === end ? slashToken(value, start) : null
    const replace = partial && skill.name.startsWith(partial.query)
    return insertSkillToken(value, replace ? partial.start : start, end, skill.name)
  }

  return <div className="space-y-1">
    <div className="flex items-center justify-between gap-2">
      <label htmlFor={id}><FieldName required>{t('提示词')}</FieldName></label>
      {AGENT_CAPABILITIES[agent].skills && <Menu onOpenChange={(open) => { if (open) void load() }}>
        <MenuTrigger asChild>
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-sm"
            disabled={disabled || skillPickerDisabled || !targetId}>
            {t('选择技能')} <ChevronDown size={14} aria-hidden />
          </button>
        </MenuTrigger>
        <MenuContent align="end" className="qn-scroll max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto"
          onCloseAutoFocus={(event) => {
            if (pickedCaret.current === null) return
            event.preventDefault()
            input.current?.focus()
            input.current?.setSelectionRange(pickedCaret.current, pickedCaret.current)
            pickedCaret.current = null
          }}>
          {loading ? <MenuLabel>{t('正在加载技能…')}</MenuLabel>
            : failed || list?.error ? <MenuLabel>{t('加载技能失败')}</MenuLabel>
            : list?.items.length ? list.items.map((skill) => <MenuItem key={skill.id} textValue={skill.name}
              disabled={insertion(skill).text.length > MAX_PROMPT_LENGTH}
              onSelect={() => {
                const { text, caret } = insertion(skill)
                if (text.length > MAX_PROMPT_LENGTH) return
                pickedCaret.current = caret
                onPick({ name: skill.name, path: skill.path })
                onChange(text)
              }}>
              <code className="qn-user-skill">{`/${skill.name}`}</code>
            </MenuItem>)
            : <MenuLabel>{t('当前项目没有可选技能')}</MenuLabel>}
        </MenuContent>
      </Menu>}
    </div>
    <textarea id={id} ref={input} className="qn-input min-h-24 w-full resize-y" value={value}
      maxLength={MAX_PROMPT_LENGTH} required disabled={disabled}
      placeholder={t('输入每次运行时要发送给 Agent 的消息')}
      onChange={(event) => onChange(event.target.value)} />
  </div>
}
