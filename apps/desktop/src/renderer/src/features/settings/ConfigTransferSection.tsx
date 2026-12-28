import { useEffect, useId, useState, type ReactNode } from 'react'
import { ChevronDown, Download, RotateCw, Upload } from 'lucide-react'
import { getLocale, t, translateMessage } from '@qn/codex-client'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import {
  CONFIG_SECTIONS, MIN_CONFIG_PASSWORD_LENGTH,
  type ConfigConflict, type ConfigImportCount, type ConfigImportResult, type ConfigIssue, type ConfigMobileInfo,
  type ConfigOverview, type ConfigSection,
} from '../../../../shared/configTransfer'
import { Collapse } from '../../components/Collapse'
import { FormField } from '../../components/FormField'
import { Select } from '../../components/primitives'
import { Badge, Checkbox, ErrorNote, Spinner } from '../../components/ui'
import { call } from '../../lib/backend'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { applyPreferences, collectPreferences } from './configPreferences'
import { SettingRow, Switch } from './fields'
import { CONNECTIONS_LABEL, settingText } from './settingsModel'
import { useSettings } from './settingsStore'

const SECTION_LABELS: Record<ConfigSection, string> = {
  connections: CONNECTIONS_LABEL,
  projects: t('项目'),
  mobile: t('远程访问'),
  settings: t('应用设置'),
  preferences: t('界面偏好'),
  usage: t('用量报表'),
}

const ISSUE_LABELS: Record<ConfigIssue['kind'], string> = {
  ...SECTION_LABELS,
  hostKey: t('主机指纹'),
  secret: t('密码'),
}

const AUTH_LABELS = { password: t('密码认证'), key: t('私钥认证'), agent: 'ssh-agent' }

const formatTime = (value: number): string =>
  value > 0 ? new Date(value).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN') : '—'

function exportFileName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `qingcode-config-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`
}

/** 导出时逐项挑选的连接与项目 id。 */
type ConfigPicks = { connections: string[]; projects: string[] }
type PickableSection = keyof ConfigPicks

const isPickable = (section: ConfigSection): section is PickableSection => section === 'connections' || section === 'projects'
const itemIds = (section: PickableSection, overview: ConfigOverview): string[] => overview[section].map(({ id }) => id)

/** 没有内容的部分不能勾选。没有连接但留有主机指纹时仍可导出。 */
const isEmptySection = (section: ConfigSection, overview: ConfigOverview): boolean =>
  section === 'connections' ? overview.connections.length + overview.hostKeys === 0
    : section === 'projects' ? overview.projects.length === 0
      : section === 'usage' && overview.usageReports === 0
const filledSections = (overview: ConfigOverview): ConfigSection[] =>
  CONFIG_SECTIONS.filter((section) => overview.sections.includes(section) && !isEmptySection(section, overview))

function sectionSummary(section: ConfigSection, overview: ConfigOverview, picks?: ConfigPicks): string {
  if (picks && isPickable(section) && picks[section].length < overview[section].length) {
    const count = { selected: picks[section].length, total: overview[section].length }
    return section === 'connections' ? t('已选 {selected} / {total} 个连接', count) : t('已选 {selected} / {total} 个项目', count)
  }
  switch (section) {
    case 'connections':
      return t('{count} 个连接，{hostKeys} 条主机指纹', { count: overview.connections.length, hostKeys: overview.hostKeys })
    case 'projects':
      return t('{count} 个项目', { count: overview.projects.length })
    case 'mobile':
      return overview.mobile?.enabled ? t('手机直连已启用，端口 {port}', { port: overview.mobile.port }) : t('手机直连未启用')
    case 'settings':
      return t('通用、外观、终端与默认权限，以及 {count} 个目标的 Agent 偏好', { count: overview.agentTargets })
    case 'preferences':
      return t('语言、输入框快捷标签、侧栏布局与项目排序等 {count} 项', { count: overview.preferences })
    case 'usage':
      return overview.usageReports > 0 ? t('{count} 份已导入的 ccusage 报表', { count: overview.usageReports }) : t('没有已导入的 ccusage 报表')
  }
}

function MobileDetails({ mobile }: { mobile: ConfigMobileInfo }) {
  const state = (enabled: boolean) => enabled ? t('已启用') : t('未启用')
  const rows: Array<[string, string]> = [
    [t('手机直连'), state(mobile.enabled)],
    [t('端口'), String(mobile.port)],
    [t('手机终端'), state(mobile.terminalEnabled)],
    [t('网页 HTTP'), state(mobile.webHttpEnabled)],
    [t('网页版外部地址'), mobile.webOrigin ?? '—'],
    [t('对外地址'), mobile.publicAddresses.join(getLocale() === 'en' ? ', ' : '、') || '—'], // i18n-ignore: 分隔符随界面语言变化
  ]
  const reference: Array<[string, string]> = [
    ...(mobile.fingerprint ? [[t('证书指纹'), mobile.fingerprint] as [string, string]] : []),
    ...(mobile.hub ? [['QingCode Hub', `${mobile.hub.endpoint} · ${state(mobile.hub.enabled)}`] as [string, string]] : []),
    ...mobile.devices.map((device): [string, string] => [
      device.name || t('未命名设备'),
      t('配对于 {paired}，最近使用 {seen}', { paired: formatTime(device.pairedAt), seen: formatTime(device.lastSeenAt) }),
    ]),
  ]
  const list = (items: Array<[string, string]>) => (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1">
      {items.map(([label, value], index) => (
        <div key={index} className="contents">
          <dt className="text-qn-muted">{label}</dt>
          <dd className="wrap-anywhere text-qn-text select-text">{value}</dd>
        </div>
      ))}
    </dl>
  )
  return (
    <div className="space-y-2.5">
      {list(rows)}
      {reference.length > 0 && (
        <div className="space-y-1">
          <p className="text-qn-muted">{t('以下仅供查看，不会导入。手机需在新电脑上重新配对，Hub 需重新登录。')}</p>
          {list(reference)}
        </div>
      )}
    </div>
  )
}

type PickHandler = (section: PickableSection, ids: readonly string[], checked: boolean) => void

/** 明细里的名称；可逐项挑选时带复选框，传入多个 id 时表示一组。 */
function ItemName({ section, ids, name, picks, disabled, onPick }: {
  section: PickableSection
  ids: readonly string[]
  name: string
  picks?: ConfigPicks
  disabled?: boolean
  onPick?: PickHandler
}) {
  if (!picks) return <span className="min-w-0 wrap-anywhere text-qn-text">{name}</span>
  const count = ids.filter((id) => picks[section].includes(id)).length
  return (
    <Checkbox className="min-w-0 text-ui-sm" checked={count === ids.length} indeterminate={count > 0 && count < ids.length}
      disabled={disabled} onChange={(checked) => onPick?.(section, ids, checked)}>
      <span className="wrap-anywhere">{name}</span>
    </Checkbox>
  )
}

/** 名称与地址分两列对齐，窗口较窄时上下排列。 */
const ITEM_GRID = 'grid items-start gap-x-4 py-1 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'

function SectionDetails({ section, overview, picks, disabled, onPick }: {
  section: ConfigSection
  overview: ConfigOverview
  picks?: ConfigPicks
  disabled?: boolean
  onPick?: PickHandler
}): ReactNode {
  const pickProps = { picks, disabled, onPick }
  const indent = picks && 'max-md:pl-6'
  const targets = useTargets((state) => state.targets)
  if (section === 'mobile') return overview.mobile ? <MobileDetails mobile={overview.mobile} /> : null
  if (section === 'connections') {
    return (
      <ul>
        {overview.connections.map((item) => {
          const projects = overview.projects.filter(({ targetId }) => targetId === item.id).length
          return (
            <li key={item.id} className={ITEM_GRID}>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                <ItemName section={section} ids={[item.id]} name={item.name} {...pickProps} />
                {picks && projects > 0 && <Badge>{t('{count} 个项目', { count: projects })}</Badge>}
                {item.exists && <Badge tone="accent">{t('已存在')}</Badge>}
              </div>
              <div className={cn('min-w-0 text-qn-muted', indent)}>
                <div className="flex items-start justify-between gap-4">
                  <span className="min-w-0 wrap-anywhere font-mono select-text">{item.address}</span>
                  <span className="shrink-0">{item.kind === 'direct' ? t('直连') : item.auth ? AUTH_LABELS[item.auth] : 'SSH'}</span>
                </div>
                {item.keyPath && <p className="wrap-anywhere font-mono select-text">{item.keyPath}</p>}
                {item.note && <p className="wrap-anywhere whitespace-pre-wrap select-text">{item.note}</p>}
              </div>
            </li>
          )
        })}
      </ul>
    )
  }
  if (section === 'projects') {
    const targetName = (id: string) => id === LOCAL_TARGET.id ? t('本机')
      : (overview.connections.find((item) => item.id === id) ?? targets.find((item) => item.id === id))?.name ?? id
    return (
      <ul className="space-y-2">
        {[...new Set(overview.projects.map(({ targetId }) => targetId))].map((targetId) => {
          const projects = overview.projects.filter((item) => item.targetId === targetId)
          return (
            <li key={targetId}>
              <div className="flex flex-wrap items-center gap-x-2 py-1 font-medium">
                <ItemName section={section} ids={projects.map(({ id }) => id)} name={targetName(targetId)} {...pickProps} />
                <Badge>{t('{count} 个项目', { count: projects.length })}</Badge>
              </div>
              <ul className="pl-6">
                {projects.map((item) => (
                  <li key={item.path} className={ITEM_GRID}>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                      <ItemName section={section} ids={[item.id]} name={item.name} {...pickProps} />
                      {item.group && <Badge>{t('项目组')}</Badge>}
                      {item.trusted && <Badge tone="ok">{t('已信任')}</Badge>}
                      {item.hidden && <Badge>{t('已隐藏')}</Badge>}
                      {item.extraDirs > 0 && <Badge>{t('{count} 个附加目录', { count: item.extraDirs })}</Badge>}
                      {item.exists && <Badge tone="accent">{t('已存在')}</Badge>}
                    </div>
                    <p className={cn('min-w-0 wrap-anywhere font-mono text-qn-muted select-text', indent)}>{item.path}</p>
                  </li>
                ))}
              </ul>
            </li>
          )
        })}
      </ul>
    )
  }
  return null
}

const hasDetails = (section: ConfigSection, overview: ConfigOverview): boolean =>
  section === 'mobile' ? overview.mobile !== undefined
    : section === 'connections' ? overview.connections.length > 0
      : section === 'projects' && overview.projects.length > 0

/** 复选框在左，标题和说明都可点击切换；明细按钮固定在行尾。 */
function SectionRow({ title, summary, details, detailsLabel, ...checkbox }: {
  title: string
  summary: ReactNode
  checked: boolean
  indeterminate?: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
  details?: ReactNode
  detailsLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <li className="qn-setting-row">
      <div className="flex items-center gap-3 px-3 py-2.5">
        <Checkbox className="min-w-0 flex-1 items-start [&>button]:mt-0.5" {...checkbox}>
          <span className="block leading-5">{title}</span>
          <span className="block text-ui-sm leading-5 text-qn-muted">{summary}</span>
        </Checkbox>
        {details && (
          <button type="button" className="qn-button-subtle qn-button-sm qn-button-quiet flex shrink-0 items-center gap-1"
            aria-label={`${title} ${detailsLabel}`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {detailsLabel}
            <ChevronDown size={14} className={cn('transition-transform', open && 'rotate-180')} aria-hidden />
          </button>
        )}
      </div>
      {details && (
        <Collapse id={id} open={open}>
          <div className="qn-scroll mr-1 ml-9 max-h-80 overflow-y-auto pr-3 pb-2 text-ui-sm leading-5">{details}</div>
        </Collapse>
      )}
    </li>
  )
}

function SectionPicker({ overview, selected, disabled, onChange, picks, onPick }: {
  overview: ConfigOverview
  selected: readonly ConfigSection[]
  disabled: boolean
  onChange: (sections: ConfigSection[]) => void
  /** 传入后可在明细里逐项挑选连接和项目 */
  picks?: ConfigPicks
  onPick?: PickHandler
}) {
  const partial = (section: ConfigSection): boolean =>
    picks !== undefined && isPickable(section) && picks[section].length > 0 && picks[section].length < overview[section].length
  // 这些项目仍可导出，用于恢复到已有该连接的电脑。
  const detached = picks ? overview.projects.filter(({ id, targetId }) => picks.projects.includes(id) &&
    overview.connections.some((item) => item.id === targetId) && !picks.connections.includes(targetId)).length : 0
  return (
    <ul className="rounded-lg bg-qn-inset">
      {CONFIG_SECTIONS.filter((section) => overview.sections.includes(section)).map((section) => (
        <SectionRow key={section} title={SECTION_LABELS[section]}
          summary={(
            <>
              {sectionSummary(section, overview, picks)}
              {section === 'projects' && detached > 0 && (
                <span className="block text-qn-warn">
                  {t('{count} 个已选项目的连接未导出，只能导入到已有该连接的电脑。', { count: detached })}
                </span>
              )}
            </>
          )}
          checked={selected.includes(section)} indeterminate={partial(section)}
          disabled={disabled || isEmptySection(section, overview)}
          onChange={(checked) => onChange(CONFIG_SECTIONS.filter((item) => item === section ? checked : selected.includes(item)))}
          detailsLabel={picks && isPickable(section) ? t('逐项选择') : t('查看明细')}
          details={hasDetails(section, overview) && (
            <>
              {section === 'connections' && picks && (
                <p className="pb-1 text-qn-muted">{t('勾选或取消连接时，它的项目会一起勾选或取消。')}</p>
              )}
              <SectionDetails section={section} overview={overview} picks={picks} disabled={disabled} onPick={onPick} />
            </>
          )} />
      ))}
    </ul>
  )
}

function IssueList({ issues }: { issues: readonly ConfigIssue[] }) {
  if (issues.length === 0) return null
  return (
    <div>
      <p className="text-qn-muted">{t('{count} 项未处理：', { count: issues.length })}</p>
      <ul className="qn-scroll max-h-40 space-y-1 overflow-y-auto">
        {issues.map((issue, index) => (
          <li key={index} className="wrap-anywhere select-text">
            [{ISSUE_LABELS[issue.kind]}] {t('{name}：{reason}', { name: translateMessage(issue.name), reason: translateMessage(issue.reason) })}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Panel({ itemId, action, children }: { itemId: string; action?: ReactNode; children: ReactNode }) {
  const { title, description } = settingText(itemId)
  return (
    <section aria-label={title} className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-ui-md font-medium text-qn-text">{title}</h3>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{description}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** revision 变化时重新读取当前配置，导入后明细与数量随之更新。 */
function ExportPanel({ revision }: { revision: number }) {
  const [overview, setOverview] = useState<ConfigOverview | null>(null)
  const [selected, setSelected] = useState<ConfigSection[]>([...CONFIG_SECTIONS])
  const [picks, setPicks] = useState<ConfigPicks>({ connections: [], projects: [] })
  const [includeSecrets, setIncludeSecrets] = useState(false)
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ skipped: ConfigIssue[] } | null>(null)

  const load = () => {
    setError(null)
    void call('config.describe', { preferences: collectPreferences() }).then((current) => {
      setPicks({ connections: itemIds('connections', current), projects: itemIds('projects', current) })
      setSelected(filledSections(current))
      setOverview(current)
    }, (err: unknown) => setError(friendlyError(err, t('读取当前配置失败'))))
  }
  useEffect(load, [revision])

  /** 勾选或取消若干连接或项目。项目跟随所属连接；反过来单独取消项目不影响连接。 */
  const pickItems = (current: ConfigOverview, section: PickableSection, ids: readonly string[], checked: boolean, sections = selected) => {
    const apply = (kind: PickableSection, changed: readonly string[]) =>
      itemIds(kind, current).filter((id) => changed.includes(id) ? checked : picks[kind].includes(id))
    const projects = section === 'projects' ? ids
      : current.projects.filter(({ targetId }) => ids.includes(targetId)).map(({ id }) => id)
    const next: ConfigPicks = {
      connections: section === 'connections' ? apply('connections', ids) : picks.connections,
      projects: apply('projects', projects),
    }
    setPicks(next)
    // 有明细的部分以逐项勾选为准，全部取消即不导出该部分。
    setSelected(CONFIG_SECTIONS.filter((item) =>
      isPickable(item) && current[item].length > 0 ? next[item].length > 0 : sections.includes(item)))
  }

  const changeSections = (current: ConfigOverview, next: ConfigSection[]) => {
    const toggled = CONFIG_SECTIONS.find((section) => next.includes(section) !== selected.includes(section))
      // 部分选中时点击为全选，所选部分本身没有变化。
      ?? CONFIG_SECTIONS.find((section) => isPickable(section) && next.includes(section) && picks[section].length < current[section].length)
    if (toggled && isPickable(toggled)) pickItems(current, toggled, itemIds(toggled, current), next.includes(toggled), next)
    else setSelected(next)
  }

  // 配对密码随远程访问导出，其余密码随所属连接导出。
  const connectionSecrets = overview?.connections.filter(({ hasSecret }) => hasSecret) ?? []
  const secretCount = connectionSecrets.filter(({ id }) => picks.connections.includes(id)).length +
    (overview && selected.includes('mobile') ? overview.secrets - connectionSecrets.length : 0)
  const withSecrets = includeSecrets && secretCount > 0

  const tooShort = password.length > 0 && password.length < MIN_CONFIG_PASSWORD_LENGTH
  const mismatch = confirmation.length > 0 && confirmation !== password
  const passwordReady = !withSecrets || (password.length >= MIN_CONFIG_PASSWORD_LENGTH && confirmation === password)

  async function run(current: ConfigOverview) {
    // 全选时不传 id，读取明细后新增的连接和项目也会导出。
    const partialIds = (section: PickableSection) =>
      selected.includes(section) && picks[section].length < current[section].length ? picks[section] : undefined
    const connectionIds = partialIds('connections')
    const projectIds = partialIds('projects')
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      const { text, skipped } = await call('config.export', {
        sections: selected,
        preferences: collectPreferences(),
        ...(connectionIds ? { connectionIds } : {}),
        ...(projectIds ? { projectIds } : {}),
        ...(withSecrets ? { password } : {}),
      })
      if (!await window.qn.saveConfigFile?.(exportFileName(), text)) return
      setDone({ skipped })
      setPassword('')
      setConfirmation('')
    } catch (err) {
      setError(friendlyError(err, t('导出配置失败')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel itemId="exportConfig">
      <ErrorNote message={error} onRetry={overview ? undefined : load} onClose={() => setError(null)} />
      {!overview ? !error && <Spinner label={t('正在读取当前配置…')} /> : (
        <>
          <SectionPicker overview={overview} selected={selected} disabled={busy} picks={picks}
            onChange={(next) => changeSections(overview, next)} onPick={(section, ids, checked) => pickItems(overview, section, ids, checked)} />
          {overview.secrets > 0 && (
            <div className="rounded-lg bg-qn-inset px-3 py-2.5">
              <Checkbox className="items-start [&>button]:mt-0.5" checked={withSecrets} disabled={busy || secretCount === 0} onChange={setIncludeSecrets}>
                <span className="block leading-5">{t('包含已保存的密码（{count} 条）', { count: secretCount })}</span>
                <span className="block text-ui-sm leading-5 text-qn-muted">
                  {t('SSH 密码与私钥口令、直连令牌和手机配对密码，随所选的连接和远程访问导出，并用口令加密。')}
                </span>
              </Checkbox>
              <Collapse open={withSecrets}>
                <div className="space-y-2 pt-3 pb-1 pl-6">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <FormField label={t('加密口令')} error={tooShort ? t('加密口令至少 8 个字符') : null}>
                      {(field) => <input {...field} type="password" autoComplete="new-password" className="qn-input" value={password}
                        disabled={busy} onChange={(event) => setPassword(event.target.value)} />}
                    </FormField>
                    <FormField label={t('再次输入口令')} error={mismatch ? t('两次输入的口令不一致') : null}>
                      {(field) => <input {...field} type="password" autoComplete="new-password" className="qn-input" value={confirmation}
                        disabled={busy} onChange={(event) => setConfirmation(event.target.value)} />}
                    </FormField>
                  </div>
                  <p className="text-ui-sm leading-5 text-qn-muted">{t('口令至少 8 个字符，不会保存，忘记后无法恢复。')}</p>
                </div>
              </Collapse>
            </div>
          )}
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
            <div className="min-w-64 flex-1 space-y-1 text-ui-sm leading-5 text-qn-muted">
              <p>{t('文件会列出主机地址、用户名和项目路径，请妥善保管。')}</p>
              <p>{t('不包含 Agent 登录凭据、私钥文件、已配对设备的授权、Hub 登录、浏览器保存的密码，以及目标机上的对话和定时任务。')}</p>
            </div>
            <button type="button" className="qn-button ml-auto flex shrink-0 items-center gap-1.5"
              disabled={busy || selected.length === 0 || !passwordReady} onClick={() => void run(overview)}>
              <Download size={14} aria-hidden /> {busy ? t('正在导出…') : t('导出配置…')}
            </button>
          </div>
        </>
      )}
      {done && (
        <div role="status" className="space-y-1.5 rounded-lg bg-qn-ok/10 p-3 text-ui-sm leading-5">
          <p className="font-medium text-qn-ok">{t('配置已导出')}</p>
          <IssueList issues={done.skipped} />
        </div>
      )}
    </Panel>
  )
}

const CONFLICT_OPTIONS: ReadonlyArray<{ value: ConfigConflict; label: string }> = [
  { value: 'skip', label: t('保留现有') },
  { value: 'replace', label: t('用文件内容覆盖') },
]

type PickedConfig = { name: string; text: string; overview: ConfigOverview }

function ImportResult({ result, onReload }: { result: ConfigImportResult; onReload: () => void }) {
  const counts = ([['connections', result.connections], ['projects', result.projects], ['usage', result.usage]] as Array<[ConfigSection, ConfigImportCount]>)
    .filter(([, count]) => count.added + count.updated + count.kept > 0)
  return (
    <div role="status" className="space-y-2 rounded-lg bg-qn-ok/10 p-3 text-ui-sm leading-5">
      <p className="font-medium text-qn-ok">{t('导入完成')}</p>
      <ul>
        {counts.map(([section, count]) => (
          <li key={section}>
            {t('{name}：新增 {added}，更新 {updated}，保留 {kept}', { name: SECTION_LABELS[section], ...count })}
          </li>
        ))}
        {result.hostKeys > 0 && <li>{t('主机指纹：{count}', { count: result.hostKeys })}</li>}
        {result.secrets > 0 && <li>{t('密码：{count}', { count: result.secrets })}</li>}
        {result.applied.map((section) => <li key={section}>{t('已应用：{name}', { name: SECTION_LABELS[section] })}</li>)}
      </ul>
      <IssueList issues={result.skipped} />
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="qn-button flex items-center gap-1.5" onClick={onReload}>
          <RotateCw size={14} aria-hidden /> {t('重新加载界面')}
        </button>
        <span className="text-qn-muted">{t('重新加载后，语言、侧栏等界面偏好生效，并按设置连接新增的主机。')}</span>
      </div>
    </div>
  )
}

function ImportPanel({ onImported }: { onImported: () => void }) {
  const [picked, setPicked] = useState<PickedConfig | null>(null)
  const [selected, setSelected] = useState<ConfigSection[]>([])
  const [conflict, setConflict] = useState<ConfigConflict>('skip')
  const [keepTrust, setKeepTrust] = useState(false)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState<'reading' | 'importing' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ConfigImportResult | null>(null)

  const writePreferences = (imported: ConfigImportResult) => {
    if (imported.preferences) applyPreferences(imported.preferences, imported.targetIds, imported.projectIds)
  }

  async function pick() {
    setBusy('reading')
    setError(null)
    try {
      const file = await window.qn.openConfigFile?.()
      if (!file) return
      if ('tooLarge' in file) throw new Error(t('配置文件不能超过 32 MB'))
      const overview = await call('config.describe', { text: file.text })
      setPicked({ ...file, overview })
      setSelected(filledSections(overview))
      setConflict('skip')
      setKeepTrust(false)
      setPassword('')
      setResult(null)
    } catch (err) {
      setError(friendlyError(err, t('读取配置文件失败')))
    } finally {
      setBusy(null)
    }
  }

  async function run() {
    if (!picked) return
    setBusy('importing')
    setError(null)
    try {
      const imported = await call('config.import', {
        text: picked.text, sections: selected, conflict, keepTrust,
        ...(password ? { password } : {}),
      })
      setPicked(null)
      setPassword('')
      setResult(imported)
      await useTargets.getState().load()
      await Promise.all([useProjects.getState().reloadAll(), useSettings.getState().load()])
      // 列表刷新会回写排序，等它完成后再写入导入的偏好。
      writePreferences(imported)
      onImported()
    } catch (err) {
      setError(friendlyError(err, t('导入配置失败')))
    } finally {
      setBusy(null)
    }
  }

  const overview = picked?.overview
  return (
    <Panel itemId="importConfig" action={
      <button type="button" className="qn-button-subtle flex shrink-0 items-center gap-1.5" disabled={busy !== null} onClick={() => void pick()}>
        <Upload size={14} aria-hidden /> {picked ? t('另选文件') : t('选择配置文件…')}
      </button>
    }>
      <ErrorNote message={error} onClose={() => setError(null)} />
      {busy === 'reading' && <Spinner label={t('正在读取配置文件…')} />}
      {picked && overview && (
        <>
          <div className="text-ui-sm leading-5 select-text">
            <p className="wrap-anywhere text-qn-text">{picked.name}</p>
            <p className="wrap-anywhere text-qn-muted">
              {t('由 {computer}（{platform}，v{version}）于 {time} 导出', {
                computer: overview.computer || '—', platform: overview.platform || '—',
                version: overview.appVersion || '—', time: formatTime(overview.exportedAt),
              })}
            </p>
          </div>
          <SectionPicker overview={overview} selected={selected} disabled={busy !== null} onChange={setSelected} />
          <div>
            <SettingRow title={t('已存在的连接、项目、密码和用量报表')}
              description={t('应用设置、界面偏好和远程访问选中后以文件为准。已保存的主机指纹不会被覆盖。')}>
              <Select aria-label={t('已存在的连接、项目、密码和用量报表')} className="w-full" value={conflict} disabled={busy !== null}
                options={[...CONFLICT_OPTIONS]} onValueChange={(value) => setConflict(value === 'replace' ? 'replace' : 'skip')} />
            </SettingRow>
            <SettingRow title={t('沿用文件中的信任与权限')}
              description={t('包括项目信任、默认权限、预设的访问模式、Agent 程序路径和 AI 项目管理授权。仅对自己导出的文件开启；不开启时新项目为未信任。')}>
              <Switch label={t('沿用文件中的信任与权限')} checked={keepTrust} disabled={busy !== null} onChange={setKeepTrust} />
            </SettingRow>
            {overview.secrets > 0 && (
              <SettingRow title={t('加密口令（文件含 {count} 条密码）', { count: overview.secrets })}
                description={t('留空则不导入密码，连接时再输入。')}>
                <input type="password" autoComplete="off" className="qn-input" aria-label={t('加密口令')} value={password}
                  disabled={busy !== null} onChange={(event) => setPassword(event.target.value)} />
              </SettingRow>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="qn-button-subtle" disabled={busy !== null} onClick={() => {
              setPicked(null)
              setPassword('')
              setError(null)
            }}>
              {t('取消')}
            </button>
            <button type="button" className="qn-button flex items-center gap-1.5"
              disabled={busy !== null || selected.length === 0} onClick={() => void run()}>
              <Upload size={14} aria-hidden /> {busy === 'importing' ? t('导入中…') : t('开始导入')}
            </button>
          </div>
        </>
      )}
      {result && <ImportResult result={result} onReload={() => {
        writePreferences(result)
        window.location.reload()
      }} />}
    </Panel>
  )
}

/** 备份或迁移配置：导出前和导入前都先列出明细，写入由 backend 按连接与项目合并。 */
export function ConfigTransferSection({ visible }: { visible: (itemId: string) => boolean }) {
  const [revision, setRevision] = useState(0)
  const both = visible('exportConfig') && visible('importConfig')
  return (
    <div className="space-y-5">
      {visible('exportConfig') && <ExportPanel revision={revision} />}
      {both && <hr className="border-qn-card-divider" />}
      {visible('importConfig') && <ImportPanel onImported={() => setRevision((value) => value + 1)} />}
    </div>
  )
}
