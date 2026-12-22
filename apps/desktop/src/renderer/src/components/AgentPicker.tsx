import { agentChatEnabled } from '@qn/protocol'
import { useRef, useState } from 'react'
import { Check, ChevronDown, Pin, PinOff, RotateCw } from 'lucide-react'
import { agentAuthStatusLabel, agentPresetModelAvailable, piModelProvider, sessionAccessOptions, t, translateMessage, type AgentAuthStatus, type AgentPreset } from '@qn/codex-client'
import type { AgentKind, TargetStateEvent } from '../../../shared/backendApi'
import { AGENTS, agentLabel, availabilityReason, sessionKey } from '../lib/agents'
import { queryAgentAuth } from '../lib/agentAuth'
import { agentPrefs, useSettings } from '../features/settings'
import { useCodex } from '../store/codex'
import { startConversation } from '../features/terminal/agentConversation'
import { useModels } from '../store/models'
import { useProjects } from '../store/projects'
import { isCwdUntrusted } from '../store/projectTrust'
import { useTargets } from '../store/targets'
import { AgentIcon } from './AgentIcon'
import { targetDisplayName } from './targetName'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from './primitives'
import { Badge, Modal } from './ui'

/**
 * 新会话草稿态下选择 Agent（Codex / Claude）。会话一旦创建 Agent 就固定，只显示不可切换。
 * 不可用的 Agent 置灰并给出原因（未安装/未登录），不隐藏，方便用户知道还能装什么。
 */
export function AgentPicker({ targetId, agent, locked }: { targetId: string | null; agent: AgentKind; locked: boolean }) {
  if (locked) {
    return (
      <span className="inline-flex h-8 items-center gap-1.5 pr-2 text-ui text-qn-muted">
        <AgentIcon agent={agent} size={14} />
        {agentLabel(agent)}
      </span>
    )
  }

  return <DraftAgentPicker targetId={targetId} agent={agent} />
}

function DraftAgentPicker({ targetId, agent }: { targetId: string | null; agent: AgentKind }) {
  const statuses = useCodex((s) => (targetId ? s.agents[targetId] : undefined))
  const setDraftAgent = useCodex((s) => s.setDraftAgent)
  const probeAgents = useCodex((s) => s.probeAgents)
  const settings = useSettings((s) => s.settings)
  const loaded = useSettings((s) => s.loaded)
  const update = useSettings((s) => s.update)
  const [pending, setPending] = useState<AgentPreset>()
  const [checking, setChecking] = useState(false)
  const [auth, setAuth] = useState<{ connection: TargetStateEvent; key: string; readings: Partial<Record<AgentKind, AgentAuthStatus>> }>()
  const confirmation = useRef(false)
  const applying = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const defaultAgent = targetId ? settings.defaultAgents[targetId] : undefined
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const connection = useTargets((s) => targetId ? s.states[targetId] : undefined)
  const provider = useModels((s) => targetId ? piModelProvider(s.lists[sessionKey(targetId, 'pi')]?.models.find((model) => model.isDefault)?.model) : undefined)
  const targetName = target ? targetDisplayName(target) : t('此连接')
  const isDefault = defaultAgent === agent
  // 设置 → Agent 里对该目标关闭的 Agent 不出现在新建会话的选择里（当前所选除外，避免选中项消失）。
  const enabled = !targetId || agentPrefs(settings, targetId, agent).enabled
  const visible = AGENTS.filter((item) => item === agent || !targetId || agentPrefs(settings, targetId, item).enabled)
  const authKey = JSON.stringify([targetId, provider, visible.map((item) => {
    const prefs = targetId ? agentPrefs(settings, targetId, item) : undefined
    return [item, prefs?.path, prefs?.configDir]
  })])
  const authReadings = auth && auth.connection === connection && auth.key === authKey ? auth.readings : undefined
  const presets = targetId ? settings.agentPresets?.[targetId] ?? [] : []
  const warning = pending && sessionAccessOptions(pending.agent).find((option) => option.mode === pending.accessMode)?.warning

  async function detect() {
    if (!targetId || connection?.state !== 'ready' || !loaded || checking) return
    setChecking(true)
    try {
      const entries = await Promise.all(visible.map(async (item) => [item,
        item === 'pi' && !provider ? 'unknown' : await queryAgentAuth(targetId, item, agentPrefs(settings, targetId, item),
          item === 'pi' ? provider : undefined, true),
      ] as const))
      setAuth({ connection, key: authKey, readings: Object.fromEntries(entries) })
    } finally {
      setChecking(false)
    }
  }

  const applyPreset = async (preset: AgentPreset) => {
    if (!targetId || applying.current) return
    const start = useCodex.getState()
    const isCurrent = () => {
      const state = useCodex.getState()
      return state.currentTargetId === targetId && state.currentThreadId === null && !state.sending &&
        state.currentCwd === start.currentCwd && state.access.draftRevision === start.access.draftRevision
    }
    if (!isCurrent()) return
    const key = sessionKey(targetId, preset.agent)
    const report = (error: string) => { if (isCurrent()) useCodex.setState({ error }) }
    const checkTrust = () => {
      if (preset.accessMode === 'default') return true
      const projects = useProjects.getState()
      const project = projects.projects.find((item) => item.id === projects.selectedId && item.targetId === targetId)
      if (project?.trusted !== true || isCwdUntrusted(targetId, start.currentCwd)) {
        report(t('请先信任项目再应用此预设'))
        return false
      }
      return true
    }
    if (!agentPrefs(useSettings.getState().settings, targetId, preset.agent).enabled) return report(t('请先连接当前 Agent'))
    if (!checkTrust()) return
    applying.current = true
    try {
      // 用户主动选择预设时允许连接 Agent 读取目录，但在验证完成前不新建对话。
      if (!(await start.ensureOpen(targetId, preset.agent))) return report(t('请先连接当前 Agent'))
      if (!isCurrent()) return
      const session = useCodex.getState().sessions[key]
      if (!session?.opened) return report(t('请先连接当前 Agent'))
      if (preset.accessMode !== 'default' && session.openedConfig?.accessModes !== true) {
        return report(t('当前目标不支持预设中的访问模式'))
      }
      const models = useModels.getState()
      if (preset.model && !agentPresetModelAvailable(preset, models.lists[key]?.models ?? [])) {
        await models.load(targetId, preset.agent, session.rpc, true)
      }
      if (!isCurrent() || !checkTrust()) return
      const latest = useCodex.getState().sessions[key]
      if (!latest?.opened || latest.rpc !== session.rpc) {
        return report(t('请先连接当前 Agent'))
      }
      if (preset.accessMode !== 'default' && latest.openedConfig?.accessModes !== true) {
        return report(t('当前目标不支持预设中的访问模式'))
      }
      if (!agentPrefs(useSettings.getState().settings, targetId, preset.agent).enabled) return report(t('请先连接当前 Agent'))
      if (!agentPresetModelAvailable(preset, useModels.getState().lists[key]?.models ?? [])) {
        return report(t('此目标没有预设中的模型或推理强度'))
      }
      useCodex.getState().setDraftAgent(preset.agent)
      useModels.getState().applyDraftPreset(preset, targetId)
      const next = useCodex.getState()
      const address = { targetId, agent: preset.agent, threadId: null }
      if (preset.accessMode === 'plan') next.setAccessMode(address, next.access.draftRevision, 'default')
      next.setAccessMode(address, next.access.draftRevision, preset.accessMode)
      useCodex.setState({ error: null, notice: t('已应用预设 {name}', { name: preset.name }) })
    } finally {
      applying.current = false
    }
  }

  return (
    <>
    <Menu>
      <MenuTrigger asChild>
        <button
          ref={trigger}
          type="button"
          className="qn-composer-control inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-ui"
          aria-label={t('选择 Agent')}
        >
          <AgentIcon agent={agent} size={14} />
          {agentLabel(agent)}
          <ChevronDown size={14} />
        </button>
      </MenuTrigger>
      <MenuContent side="top" align="start"
        className="qn-chat-float qn-scroll max-h-(--radix-dropdown-menu-content-available-height) w-72 overflow-y-auto overscroll-contain"
        onCloseAutoFocus={(event) => {
          if (confirmation.current) event.preventDefault()
          confirmation.current = false
        }}>
        <MenuLabel>{t('新对话使用的 Agent')}</MenuLabel>
        {visible.map((item) => {
          const status = statuses?.[item]
          const authentication = authReadings?.[item]
          return (
            <MenuItem
              key={item}
              className="py-1.5"
              disabled={status?.state === 'unavailable'}
              icon={<AgentIcon agent={item} size={16} />}
              hint={item === agent && status?.state !== 'unavailable' ? <Check size={14} className="text-qn-text" /> : undefined}
              // 当前目标仅启用终端时，选择后直接在项目终端里新建会话。
              onSelect={() => agentChatEnabled(item, targetId ? settings.agents[targetId]?.[item] : undefined) ? setDraftAgent(item) : void startConversation({ agent: item })}
            >
              <span className="flex items-center gap-1.5">
                {agentLabel(item)}
                {item === defaultAgent && <Badge>{t('默认')}</Badge>}
                {!agentChatEnabled(item, targetId ? settings.agents[targetId]?.[item] : undefined) && <Badge>{t('在终端中运行')}</Badge>}
              </span>
              <span className="block truncate text-ui-sm text-qn-dim">{translateMessage(availabilityReason(item, status))}</span>
              {authentication && status?.state !== 'unavailable' && (
                <span className="block truncate text-ui-sm text-qn-muted">
                  {item === 'pi' && provider ? `${provider} · ` : ''}{agentAuthStatusLabel(authentication)}
                </span>
              )}
            </MenuItem>
          )
        })}
        {!!presets.length && <>
          <MenuSeparator />
          <MenuLabel>{t('对话预设')}</MenuLabel>
          {presets.map((preset) => <MenuItem key={preset.id} icon={<AgentIcon agent={preset.agent} size={16} />}
            disabled={!targetId || !agentChatEnabled(preset.agent, targetId ? settings.agents[targetId]?.[preset.agent] : undefined) || !agentPrefs(settings, targetId, preset.agent).enabled || statuses?.[preset.agent]?.state === 'unavailable'}
            onSelect={() => {
              const option = sessionAccessOptions(preset.agent).find((item) => item.mode === preset.accessMode)
              if (option?.warning) {
                confirmation.current = true
                setPending(preset)
              } else void applyPreset(preset)
            }}>
            <span className="block truncate">{preset.name}</span>
            <span className="block truncate text-ui-sm text-qn-muted">{[agentLabel(preset.agent), preset.model, preset.effort,
              sessionAccessOptions(preset.agent).find((item) => item.mode === preset.accessMode)?.label].filter(Boolean).join(' · ')}</span>
          </MenuItem>)}
        </>}
        <MenuSeparator />
        <MenuItem
          icon={isDefault ? <PinOff size={14} /> : <Pin size={14} />}
          disabled={!targetId || !loaded || (!isDefault && (!enabled || statuses?.[agent]?.state === 'unavailable'))}
          onSelect={(event) => {
            event.preventDefault()
            if (targetId) void update({ defaultAgents: { [targetId]: isDefault ? null : agent } })
          }}
        >
          {isDefault
            ? t('取消「{target}」的默认 Agent', { target: targetName })
            : t('将 {agent} 设为「{target}」默认', { agent: agentLabel(agent), target: targetName })}
        </MenuItem>
        <MenuItem
          icon={<RotateCw size={14} />}
          disabled={connection?.state !== 'ready' || !loaded || checking}
          onSelect={(event) => {
            event.preventDefault()
            if (targetId) {
              void detect()
              void probeAgents(targetId, true)
            }
          }}
        >
          {t('重新检测')}
        </MenuItem>
      </MenuContent>
    </Menu>
    {pending && warning && <Modal title={t('应用预设 {name}？', { name: pending.name })} description={warning}
      onClose={() => setPending(undefined)} onCloseAutoFocus={(event) => {
        event.preventDefault()
        trigger.current?.focus({ preventScroll: true })
      }} width="max-w-md" footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" autoFocus onClick={() => setPending(undefined)}>{t('取消')}</button>
          <button type="button" className="qn-button bg-qn-danger-button text-qn-danger-button-text" onClick={() => {
            setPending(undefined)
            void applyPreset(pending)
          }}>{t('启用')}</button>
        </div>
      )}>{t('仅应用于当前对话。')}</Modal>}
    </>
  )
}
