import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Download } from 'lucide-react'
import { agentAuthStatusLabel, t, translateMessage } from '@qn/codex-client'
import type { AgentInstallResult, AgentInstallSource } from '@qn/protocol'
import type { AgentKind, AgentPrefs } from '../../../../shared/backendApi'
import { AGENTS, agentLabel } from '../../lib/agents'
import { queryAgentAuth } from '../../lib/agentAuth'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'
import { AgentInstallDialog } from '../../features/settings/AgentInstallDialog'
import { SETTINGS_AGENT_INFO, agentPrefs } from '../../features/settings/settingsModel'
import { useSettings } from '../../features/settings/settingsStore'
import { serverCall } from '../../features/workspace/serverCall'
import { AgentIcon } from '../AgentIcon'
import { RefreshIcon } from '../LoadingIcon'
import { targetDisplayName } from '../targetName'
import { Badge } from '../ui'
import { FirstRunSteps } from './FirstRunPane'
import {
  firstRunAgentAuthUnknown,
  firstRunAgentNeedsLogin,
  firstRunAgentUsable,
  firstRunDefaultAgent,
  type FirstRunAgentCheck,
} from './firstRunAgents'

/** 一句话说明各 Agent 是谁家的、用什么账号，帮没用过的人挑一个。 */
const AGENT_INTROS: Record<AgentKind, string> = {
  codex: t('OpenAI 出品，用 ChatGPT 账号登录'),
  claude: t('Anthropic 出品，用 Claude 账号登录'),
  pi: t('开源，可接入多家模型，需要自己配置'),
}

/** 登录由用户本人在官方程序里完成，这里只说明在终端里输入什么。 */
const LOGIN_STEPS: Record<AgentKind, string> = {
  codex: t('按回车，再按提示登录。'),
  claude: t('按回车，再输入 /login，按提示登录。'),
  pi: t('按回车，再按官方说明选择模型服务并填好账号。'),
}

type Checks = Partial<Record<AgentKind, FirstRunAgentCheck>>

/**
 * 首次使用第二步：检查项目所在电脑上的 Agent。
 * 只运行 --version 和官方认证状态查询；安装复用设置页的安装弹窗，登录只展示官方命令，由用户本人完成。
 */
export function FirstRunAgentsPane({ targetId, onDone }: {
  targetId: string
  /** agent 为选中的默认 Agent；跳过时为 undefined */
  onDone: (agent?: AgentKind) => void
}) {
  const target = useTargets((s) => s.targets.find((item) => item.id === targetId))
  const ready = useTargets((s) => s.states[targetId]?.state === 'ready')
  const settings = useSettings((s) => s.settings)
  const settingsLoaded = useSettings((s) => s.loaded)
  const update = useSettings((s) => s.update)
  const [checks, setChecks] = useState<Checks>({})
  const [checking, setChecking] = useState(false)
  const [chosen, setChosen] = useState<AgentKind>()
  const [installing, setInstalling] = useState<AgentKind>()
  const installTrigger = useRef<HTMLButtonElement>(null)
  const targetName = target ? targetDisplayName(target) : t('本机')
  const installSource: AgentInstallSource = settings.general.agentInstallSource ?? 'official'
  const visible = AGENTS.filter((agent) => agentPrefs(settings, targetId, agent).enabled)

  const checkOne = useCallback(async (agent: AgentKind): Promise<FirstRunAgentCheck> => {
    const prefs = agentPrefs(useSettings.getState().settings, targetId, agent)
    try {
      const path = prefs.path?.trim()
      const probe = await serverCall(targetId, 'agent.probe', { agent, ...(path ? { path } : {}) })
      if (!probe.found) return { found: false }
      // pi 的认证取决于提供方，首次使用时还不知道，交给官方程序提示。
      const auth = agent === 'pi' ? undefined : await queryAgentAuth(targetId, agent, prefs, undefined, true)
      return { found: true, ...(probe.version ? { version: probe.version } : {}), ...(auth ? { auth } : {}) }
    } catch (err) {
      return { error: translateMessage(friendlyError(err, t('检测失败'))) }
    }
  }, [targetId])

  const checkAll = useCallback(async () => {
    setChecking(true)
    try {
      const agents = AGENTS.filter((agent) => agentPrefs(useSettings.getState().settings, targetId, agent).enabled)
      const entries = await Promise.all(agents.map(async (agent) => [agent, await checkOne(agent)] as const))
      setChecks(Object.fromEntries(entries))
    } finally {
      setChecking(false)
    }
  }, [checkOne, targetId])

  useEffect(() => {
    if (ready && settingsLoaded) void checkAll()
  }, [ready, settingsLoaded, checkAll])

  const handleInstalled = (agent: AgentKind, result: AgentInstallResult) => {
    setInstalling(undefined)
    // 自动解析不到时保存刚装好的可执行文件路径，与设置页行为一致。
    if (!result.autoResolved) {
      const entry = { [agent]: { path: result.path } } as Partial<Record<AgentKind, Partial<AgentPrefs>>>
      void update({ agents: { [targetId]: entry } })
    }
    setChecks((current) => ({ ...current, [agent]: { found: true, ...(result.version ? { version: result.version } : {}) } }))
    void checkOne(agent).then((check) => setChecks((current) => ({ ...current, [agent]: check })))
  }

  const selected = firstRunDefaultAgent(visible, checks, chosen)
  const installInfo = SETTINGS_AGENT_INFO.find((info) => info.id === installing)

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-2 pb-6 pt-5 text-center">
      <FirstRunSteps current={2} />
      <h1 className="mt-5 text-3xl font-semibold tracking-tight text-qn-text">{t('准备 AI 助手')}</h1>
      <p className="mt-2 max-w-lg text-ui-lg text-qn-muted">
        <span className="block">{t('挑一个 AI 助手（Agent）帮你干活，装好并登录一个就够。')}</span>
        <span className="block">{t('它要装在项目所在的「{target}」上。', { target: targetName })}</span>
      </p>

      <ul aria-label={t('AI 助手检查结果')} className="mt-6 grid w-full max-w-lg gap-2 text-left">
        {visible.map((agent) => {
          const check = checks[agent]
          const info = SETTINGS_AGENT_INFO.find((item) => item.id === agent)
          const usable = firstRunAgentUsable(agent, check)
          const needsLogin = firstRunAgentNeedsLogin(agent, check)
          const note = 'mt-2 border-t border-qn-card-divider pt-2 text-ui-sm leading-5 text-qn-muted'
          return (
            <li key={agent} className="rounded-xl bg-qn-card px-4 py-3 forced-colors:border shadow-(--qn-card-shadow)">
              <div className="flex items-center gap-3">
                <AgentIcon agent={agent} size={20} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 font-medium text-qn-text">
                    {agentLabel(agent)}
                    {selected === agent && <Badge tone="accent">{t('默认')}</Badge>}
                    <span className="min-w-0 truncate text-ui-sm font-normal text-qn-muted">{statusText(agent, check, ready, checking)}</span>
                  </div>
                  <div className="mt-0.5 text-ui-sm text-qn-muted">{AGENT_INTROS[agent]}</div>
                </div>
                {check?.found === false && ready && (
                  <button
                    type="button"
                    className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1.5"
                    disabled={checking || !settingsLoaded}
                    onClick={(event) => {
                      installTrigger.current = event.currentTarget
                      setInstalling(agent)
                    }}
                  >
                    <Download size={14} aria-hidden />{t('安装')}
                  </button>
                )}
                {usable && selected !== agent && (
                  <button
                    type="button"
                    className="qn-button-subtle qn-button-sm shrink-0"
                    onClick={() => setChosen(agent)}
                  >
                    {t('设为默认')}
                  </button>
                )}
                {usable && selected === agent && <Check size={16} className="shrink-0 text-qn-ok" aria-hidden />}
              </div>
              {(needsLogin || (agent === 'pi' && check?.found === true)) && info && (
                <div className={note}>
                  <p>{needsLogin ? t('还差登录，需要你自己来：') : t('第一次用需要先配置，已经配置过可以跳过：')}</p>
                  <ol className="mt-1 list-decimal space-y-1 pl-5">
                    <li>{t('点窗口顶部的「终端」，下方会打开一个命令窗口。')}</li>
                    <li>
                      {t('输入')}{' '}
                      <code className="rounded-md bg-qn-fg/[0.06] px-1 py-0.5 font-mono text-ui-sm text-qn-text">{info.loginCommand}</code>{' '}
                      <CopyCommand command={info.loginCommand} />{' '}
                      {LOGIN_STEPS[agent]}
                    </li>
                    {needsLogin && <li>{t('登录成功后，回来点下面的「重新检测」。')}</li>}
                  </ol>
                </div>
              )}
              {check?.found === false && info?.missingHint && !agentPrefs(settings, targetId, agent).path?.trim() && (
                <p className={note}>{info.missingHint}</p>
              )}
              {firstRunAgentAuthUnknown(agent, check) && (
                <p className={note}>{t('没能确认是否已登录。如果你平时能正常使用它，可以点「先进去看看」直接开始。')}</p>
              )}
            </li>
          )
        })}
      </ul>

      <p className="mt-4 max-w-lg text-ui-sm text-qn-muted">
        {t('这里只检查有没有安装、是否登录，不会读取你的账号和密码。')}
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <button
          type="button"
          className="qn-button-subtle flex items-center gap-1.5"
          disabled={!ready || checking || !settingsLoaded}
          onClick={() => void checkAll()}
        >
          <RefreshIcon size={14} loading={checking} />{t('重新检测')}
        </button>
        {selected ? (
          <button type="button" className="qn-button" onClick={() => onDone(selected)}>{t('开始对话')}</button>
        ) : (
          <button type="button" className="qn-button-subtle" onClick={() => onDone()}>{t('先进去看看')}</button>
        )}
      </div>

      {installing && installInfo && (
        <AgentInstallDialog
          targetId={targetId}
          targetName={targetName}
          info={installInfo}
          source={installSource}
          onSourceChange={(source) => void update({ general: { agentInstallSource: source } })}
          onInstalled={(result) => handleInstalled(installing, result)}
          onClose={() => setInstalling(undefined)}
          returnFocus={installTrigger}
        />
      )}
    </div>
  )
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState<boolean>()
  return (
    <button type="button" className="text-qn-accent hover:underline"
      onClick={async (event) => setCopied(await copyText(command, event.currentTarget))}>
      {copied === undefined ? t('复制命令') : copied ? t('已复制') : t('复制失败')}
    </button>
  )
}

function statusText(agent: AgentKind, check: FirstRunAgentCheck | undefined, ready: boolean, checking: boolean): string {
  if (!ready) return t('等待连接后检测')
  if (!check) return checking ? t('检测中…') : t('等待连接后检测')
  if (check.error) return check.error
  if (!check.found) return t('未安装')
  const installed = check.version ? t('已安装 · {version}', { version: check.version }) : t('已安装')
  if (agent === 'pi') return installed
  return check.auth ? `${installed} · ${agentAuthStatusLabel(check.auth)}` : installed
}
