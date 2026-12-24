import { useEffect, useRef, useState, type FormEvent } from 'react'
import { DIRECT_CODE_PREFIX, decodeDirectCode, type DirectInfo } from '@qn/protocol'
import type {
  DirectTarget,
  DirectTargetInput,
  EnableDirectParams,
  LocalSshHosts,
  SshAuth,
  SshDirect,
  SshTarget,
  SshTargetInput,
  TargetProbe,
  TargetProxy,
} from '../../../shared/backendApi'
import { sshNodeInstallCommand } from '../../../shared/sshNodeInstall'
import { isTargetNote, TARGET_NOTE_LIMIT } from '../../../shared/targetNote'
import { FeedbackRow } from './FeedbackRow'
import { FormField } from './FormField'
import { PasswordInput } from './PasswordInput'
import { openSshNodeInstall } from './SshNodeInstallDialog'
import { SshNodeInstallNotice } from './SshNodeInstallNotice'
import type { ConnectCredentials } from '../store/targets'
import { useTargets } from '../store/targets'
import { call } from '../lib/backend'
import { proxyRouteLabel } from '../lib/targetStatus'
import { friendlyError } from '../lib/errors'
import { isWebWorkbench } from '../lib/webWorkbench'
import { Select } from './primitives'
import { Checkbox, ErrorNote, IconButton, Modal } from './ui'
import { CircleCheck, Folder } from 'lucide-react'
import { isTargetDisabled, t, translateMessage } from '@qn/codex-client'

type Draft = {
  name: string
  host: string
  port: string
  username: string
  authKind: 'password' | 'key' | 'agent'
  keyPath: string
  password: string
  passphrase: string
  remember: boolean
  agentProjects: boolean
  projectTrustRoot: string
}

const emptyDraft: Draft = {
  name: '',
  host: '',
  port: '22',
  username: 'root',
  authKind: 'password',
  keyPath: '',
  password: '',
  passphrase: '',
  // 默认记住：多数用户期望下次连接不再输入；可取消勾选。
  remember: true,
  agentProjects: false,
  projectTrustRoot: '',
}

function draftFrom(target: SshTarget): Draft {
  return {
    ...emptyDraft,
    name: target.name,
    host: target.host,
    port: String(target.port),
    username: target.username,
    authKind: target.auth.kind,
    keyPath: target.auth.kind === 'key' ? target.auth.keyPath : '',
    agentProjects: target.agentProjects?.enabled === true,
    projectTrustRoot: target.agentProjects?.trustRoot ?? '',
  }
}

type DirectDraft = {
  name: string
  host: string
  port: string
}

const emptyDirectDraft: DirectDraft = { name: '', host: '', port: '' }

type DirectConfirmation = {
  params: EnableDirectParams
  host: string
}

function directDraftFrom(info: DirectInfo): DirectDraft {
  const host = info.hosts[0] ?? ''
  return { name: info.name ?? `${t('直连')} ${host}`.trim(), host, port: String(info.port) }
}

/** 编辑时没有连接码，用目标本身拼出同形状的数据；token 留空表示沿用已保存的授权。 */
function directInfoFromTarget(target: DirectTarget): DirectInfo {
  return {
    v: 1,
    hosts: [target.host],
    port: target.port,
    token: '',
    fingerprint: target.fingerprint,
    name: target.name,
  }
}

/**
 * 从粘贴文本里挑出连接码：终端输出常夹带说明文字、折行与标点。
 * 取前缀后连续的码字符，再逐字回退到能解出合法码的最长前缀。
 */
export function extractDirectInfo(text: string): DirectInfo | null {
  for (let from = 0; ; ) {
    const start = text.indexOf(DIRECT_CODE_PREFIX, from)
    if (start < 0) return null
    from = start + DIRECT_CODE_PREFIX.length
    const match = /^[A-Za-z0-9_=\-\s]+/.exec(text.slice(from))
    if (!match) continue
    const body = (match[0] ?? '').replace(/\s+/g, '').replace(/=+$/, '')
    const limit = Math.max(1, body.length - 512)
    for (let end = body.length; end >= limit; end--) {
      const info = decodeDirectCode(DIRECT_CODE_PREFIX + body.slice(0, end))
      if (info) return info
    }
  }
}

export function TargetForm({
  initial,
  returnFocusTo,
  onClose,
  onSaved,
}: {
  initial?: SshTarget | DirectTarget
  returnFocusTo?: HTMLElement
  onClose: () => void
  onSaved: (target: SshTarget | DirectTarget, credentials: ConnectCredentials, autoDirect?: boolean) => void
}) {
  const save = useTargets((s) => s.save)
  const test = useTargets((s) => s.test)
  const enableDirect = useTargets((s) => s.enableDirect)
  const disableDirect = useTargets((s) => s.disableDirect)
  const [mode, setMode] = useState<'ssh' | 'direct'>(initial?.kind === 'direct' ? 'direct' : 'ssh')
  const [localSsh, setLocalSsh] = useState<LocalSshHosts>({ hosts: [] })
  const [proxyDraft, setProxyDraft] = useState({
    enabled: !!initial?.proxy,
    type: initial?.proxy?.type ?? 'socks5',
    host: initial?.proxy?.host ?? '',
    port: String(initial?.proxy?.port ?? 10808),
    fallbackDirect: initial?.proxy?.fallbackDirect ?? true,
  })
  const [note, setNote] = useState(initial?.note ?? '')
  const [draft, setDraft] = useState<Draft>(() => (initial?.kind === 'ssh' ? draftFrom(initial) : emptyDraft))
  const [directDraft, setDirectDraft] = useState<DirectDraft>(() =>
    initial?.kind === 'direct' ? directDraftFrom(directInfoFromTarget(initial)) : emptyDirectDraft,
  )
  const [codeInfo, setCodeInfo] = useState<DirectInfo | null>(() =>
    initial?.kind === 'direct' ? directInfoFromTarget(initial) : null,
  )
  const [codeText, setCodeText] = useState('')
  const [codeError, setCodeError] = useState<string | null>(null)
  const [directConfig, setDirectConfig] = useState({
    listen: '47390',
    host: initial?.kind === 'ssh' ? initial.host : '',
    allowPublic: false,
  })
  const [sshDirect, setSshDirect] = useState<SshDirect | undefined>(initial?.kind === 'ssh' ? initial.direct : undefined)
  const [autoDirect, setAutoDirect] = useState(true)
  const [directConfirmation, setDirectConfirmation] = useState<DirectConfirmation | null>(null)
  const [directSavedId, setDirectSavedId] = useState(initial?.kind === 'direct' ? initial.id : undefined)
  const [busy, setBusy] = useState<'test' | 'save' | 'enable' | 'disable' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [passed, setPassed] = useState<string | null>(null)
  const noteInvalid = !isTargetNote(note)
  const noteChanged = note.trim() !== (initial?.note ?? '')
  const alive = useRef(true)
  const lastCode = useRef<string | null>(null)
  const hostInput = useRef<HTMLInputElement>(null)
  const sshId = initial?.kind === 'ssh' ? initial.id : undefined
  const savedTarget = useTargets((state) => state.targets.find((target) => target.id === initial?.id))
  const disabled = isTargetDisabled(savedTarget ?? initial)
  const patch = (part: Partial<Draft>) => {
    setDraft((value) => ({ ...value, ...part }))
    setPassed(null)
    if (part.host !== undefined || part.port !== undefined || part.username !== undefined ||
        part.authKind !== undefined || part.keyPath !== undefined) {
      setError((message) => sshNodeInstallCommand(message) ? null : message)
    }
  }
  const patchDirect = (part: Partial<DirectDraft>) => {
    setPassed(null)
    setDirectDraft((value) => ({ ...value, ...part }))
  }
  const patchProxy = (part: Partial<typeof proxyDraft>) => {
    setProxyDraft((value) => ({ ...value, ...part }))
    setPassed(null)
    setError(null)
  }
  const proxy: TargetProxy | undefined = proxyDraft.enabled ? {
    type: proxyDraft.type,
    host: proxyDraft.host.trim(),
    port: Number(proxyDraft.port),
    fallbackDirect: proxyDraft.fallbackDirect,
  } : undefined
  const proxyChanged = proxy?.type !== initial?.proxy?.type || proxy?.host !== initial?.proxy?.host ||
    proxy?.port !== initial?.proxy?.port || proxy?.fallbackDirect !== initial?.proxy?.fallbackDirect
  const validProxy = () => {
    if (!proxy) return true
    if (proxy.host && !/[\s/@?#]/.test(proxy.host) && Number.isInteger(proxy.port) && proxy.port >= 1 && proxy.port <= 65535) return true
    setError(t('代理设置无效，请检查类型、主机和端口'))
    return false
  }

  // 测试途中关掉对话框后，迟到的结果不能再触发连接。
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 读取失败时不打扰用户，手动填写仍然可用。
  useEffect(() => {
    let current = true
    call('ssh.localHosts').then((found) => {
      if (current && found?.hosts) setLocalSsh(found)
    }, () => undefined)
    return () => {
      current = false
    }
  }, [])

  const pickLocalHost = (index: string) => {
    const picked = localSsh.hosts[Number(index)]
    if (!picked) return
    setError(null)
    patch({
      name: picked.source === 'config' ? picked.name : '',
      host: picked.host,
      port: String(picked.port),
      ...(picked.username ? { username: picked.username } : {}),
      ...(picked.keyPath ? { authKind: 'key', keyPath: picked.keyPath } : { authKind: 'agent' }),
      password: '',
      passphrase: '',
    })
  }
  const localHostOptions = (source: 'config' | 'known') => localSsh.hosts.flatMap((item, index) => {
    if (item.source !== source) return []
    const address = `${item.username ? `${item.username}@` : ''}${item.host}${item.port === 22 ? '' : `:${item.port}`}`
    return [{
      value: String(index),
      label: source === 'config' ? item.name : address,
      description: item.proxied ? t('需要跳板机或代理命令，暂不支持') : source === 'config' ? address : undefined,
      disabled: item.proxied,
    }]
  })
  const localHostGroups = [
    { label: t('SSH 配置（~/.ssh/config）'), options: localHostOptions('config') },
    { label: t('连接过的主机（known_hosts）'), options: localHostOptions('known') },
  ].filter((group) => group.options.length > 0)
  // 选中后又改了地址或密钥，就不再显示为该主机。
  const pickedLocalHost = localSsh.hosts.findIndex((item) => item.host === draft.host && String(item.port) === draft.port &&
    (!item.username || item.username === draft.username) &&
    (item.keyPath ? draft.authKind === 'key' && draft.keyPath === item.keyPath : draft.authKind === 'agent'))

  /** 校验表单；不通过时写入错误并返回 null。 */
  const buildInput = (): SshTargetInput | null => {
    if (!validProxy()) return null
    const port = Number(draft.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(t('端口需为 1–65535 的整数'))
      return null
    }
    const host = draft.host.trim()
    if (!host) {
      setError(t('主机不能为空'))
      return null
    }
    let auth: SshAuth
    if (draft.authKind === 'key') {
      if (!draft.keyPath.trim()) {
        setError(t('请选择私钥文件'))
        return null
      }
      auth = { kind: 'key', keyPath: draft.keyPath.trim() }
    } else if (draft.authKind === 'password') {
      auth = { kind: 'password' }
    } else {
      auth = { kind: 'agent' }
    }
    return {
      ...(sshId ? { id: sshId } : {}),
      name: draft.name.trim() || `${draft.username.trim() || 'root'}@${host}`,
      host,
      port,
      ...(proxy ? { proxy } : {}),
      username: draft.username.trim() || 'root',
      auth,
      agentProjects: {
        enabled: draft.agentProjects,
        ...(draft.projectTrustRoot.trim() ? { trustRoot: draft.projectTrustRoot.trim() } : {}),
      },
    }
  }

  const typedCredentials = (): ConnectCredentials => {
    const credentials: ConnectCredentials = { remember: draft.remember }
    if (draft.authKind === 'password' && draft.password) credentials.password = draft.password
    if (draft.authKind === 'key' && draft.passphrase) credentials.passphrase = draft.passphrase
    return credentials
  }

  const switchMode = (next: 'ssh' | 'direct') => {
    setMode(next)
    setError(null)
    setPassed(null)
    setCodeError(null)
  }

  const applyCode = (text: string) => {
    setCodeText(text)
    setPassed(null)
    if (!text.trim()) {
      setCodeInfo(null)
      setCodeError(null)
      lastCode.current = null
      return
    }
    const info = extractDirectInfo(text)
    if (!info) {
      setCodeInfo(null)
      setCodeError(t('连接码无效'))
      lastCode.current = null
      return
    }
    setCodeInfo(info)
    setCodeError(null)
    setError(null)
    // 同一段码被微调时不要覆盖用户已经改过的名称/主机。
    const key = `${info.fingerprint}:${info.port}:${info.token}`
    if (lastCode.current !== key) {
      lastCode.current = key
      setDirectDraft(directDraftFrom(info))
      setDirectSavedId(undefined)
    }
  }

  const buildDirectInput = (): DirectTargetInput | null => {
    setError(null)
    setPassed(null)
    if (!codeInfo) {
      setError(t('连接码无效'))
      return null
    }
    if (!validProxy()) return null
    const port = Number(directDraft.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError(t('端口需为 1–65535 的整数'))
      return null
    }
    const host = directDraft.host.trim()
    if (!host) {
      setError(t('主机不能为空'))
      return null
    }
    return {
      ...(directSavedId ? { id: directSavedId } : {}),
      kind: 'direct',
      name: directDraft.name.trim() || `${t('直连')} ${host}`,
      host,
      port,
      ...(proxy ? { proxy } : {}),
      fingerprint: codeInfo.fingerprint,
      ...(codeInfo.token ? { token: codeInfo.token } : {}),
    }
  }

  const directCredentials = (): { password?: string; passphrase?: string } => ({
    ...(draft.authKind === 'password' && draft.password ? { password: draft.password } : {}),
    ...(draft.authKind === 'key' && draft.passphrase ? { passphrase: draft.passphrase } : {}),
  })

  const requestEnableDirect = () => {
    if (initial?.kind !== 'ssh') return
    const listen = Number(directConfig.listen.trim() || '47390')
    if (!Number.isInteger(listen) || listen < 1 || listen > 65535) {
      setError(t('远端监听端口需为 1–65535 的整数'))
      return
    }
    setError(null)
    setDirectConfirmation({
      host: initial.host,
      params: {
        id: initial.id,
        listen: String(listen),
        ...(directConfig.host.trim() ? { host: directConfig.host.trim() } : {}),
        allowPublic: directConfig.allowPublic,
        ...directCredentials(),
      },
    })
  }

  const finishSave = (target: SshTarget | DirectTarget, credentials: ConnectCredentials, { configureDirect = false, noteOnly = false } = {}) => {
    if (!alive.current) return
    if (!noteOnly && !isTargetDisabled(target)) onSaved(target, credentials, configureDirect)
    onClose()
  }

  const runEnableDirect = async ({ params }: DirectConfirmation) => {
    setDirectConfirmation(null)
    setBusy('enable')
    try {
      setSshDirect((await enableDirect(params)).direct)
    } catch (err) {
      setError(friendlyError(err, t('开启直连加速失败')))
    } finally {
      setBusy(null)
    }
  }

  const runDisableDirect = async () => {
    if (!sshId) return
    setError(null)
    setBusy('disable')
    try {
      setSshDirect((await disableDirect(sshId, directCredentials())).direct)
    } catch (err) {
      setError(friendlyError(err, t('关闭直连加速失败')))
    } finally {
      setBusy(null)
    }
  }

  const describeProbe = ({ os, nodeVersion, proxyRoute }: TargetProbe) => [
    t('连接成功：{os} · Node {version}', { os, version: translateMessage(nodeVersion) }),
    proxyRouteLabel(proxyRoute),
  ].filter(Boolean).join(' · ')

  const runTest = async () => {
    setError(null)
    setPassed(null)
    try {
      setBusy('test')
      if (directMode) {
        const input = buildDirectInput()
        if (!input) return
        const { token: _token, ...endpoint } = input
        const { proxyRoute } = await call('target.testDirect', endpoint)
        setPassed([t('TLS 证书指纹验证通过'), proxyRouteLabel(proxyRoute)].filter(Boolean).join(' · '))
      } else {
        const input = buildInput()
        if (!input) return
        setPassed(describeProbe(await test(input, typedCredentials())))
      }
    } catch (err) {
      setError(friendlyError(err, t('连接测试失败')))
    } finally {
      setBusy(null)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setPassed(null)
    const input = buildInput()
    if (!input) return
    const credentials = typedCredentials()
    // 只改备注时，无需测试或重连正在使用的主机，也可离线保存。
    const noteOnly = noteChanged && !proxyChanged && initial?.kind === 'ssh' && Object.entries(draftFrom(initial))
      .every(([key, value]) => draft[key as keyof Draft] === value)
    setBusy('save')
    let saved: SshTarget | DirectTarget | undefined
    let testing = !initial
    try {
      // 新建先验证凭据与指纹，失败或取消时不留下不可用的主机。
      if (testing) await test(input, credentials)
      if (!alive.current) return
      testing = false
      saved = await save({ ...input, ...(noteChanged ? { note } : {}) })
      if (initial && alive.current && !noteOnly && !isTargetDisabled(saved)) {
        testing = true
        await test({ ...input, id: saved.id }, credentials)
      }
      finishSave(saved, credentials, { noteOnly, configureDirect: !initial && autoDirect && saved.kind === 'ssh' && !saved.direct })
    } catch (err) {
      const reason = friendlyError(err, testing ? t('连接测试失败') : t('保存连接失败'))
      setError(testing && saved
        ? t('配置已保存，但连接测试失败：{reason}', { reason: translateMessage(reason) })
        : reason)
    } finally {
      setBusy(null)
    }
  }

  const submitDirect = async (event: FormEvent) => {
    event.preventDefault()
    const input = buildDirectInput()
    if (!input) return
    const noteOnly = noteChanged && !proxyChanged && initial?.kind === 'direct' && input.name === initial.name &&
      input.host === initial.host && input.port === initial.port
    setBusy('save')
    try {
      const target = await save({ ...input, ...(noteChanged ? { note } : {}) })
      if (target.kind === 'direct') setDirectSavedId(target.id)
      finishSave(target, {}, { noteOnly })
    } catch (err) {
      setError(friendlyError(err, t('保存直连目标失败')))
    } finally {
      setBusy(null)
    }
  }

  const pickKey = async () => {
    if (typeof window === 'undefined') return
    try {
      const path = await window.qn.openFile()
      if (path) patch({ keyPath: path })
    } catch (err) {
      setError(friendlyError(err, t('选择私钥文件失败')))
    }
  }

  const secretLabel = draft.authKind === 'key'
    ? t('私钥口令（可选）')
    : initial ? t('密码（留空则使用已保存的密码）') : t('密码（连接时使用）')
  const directMode = mode === 'direct'
  const modalTitle = initial
    ? (directMode ? t('编辑直连目标') : t('编辑 SSH 连接'))
    : (directMode ? t('添加直连目标') : t('添加 SSH 连接'))
  const proxyField = (
    <div className="space-y-2 rounded-lg bg-qn-inset px-3 py-2">
      <Checkbox checked={proxyDraft.enabled} disabled={busy !== null} onChange={(enabled) => patchProxy({ enabled })}>
        {t('使用代理')}
      </Checkbox>
      {proxyDraft.enabled && (
        <>
          <Select aria-label={t('代理类型')} value={proxyDraft.type} disabled={busy !== null}
            onValueChange={(value) => patchProxy({ type: value === 'http' ? 'http' : 'socks5' })}
            options={[{ value: 'socks5', label: 'SOCKS5' }, { value: 'http', label: 'HTTP CONNECT' }]} />
          <div className="flex gap-2">
            <FormField label={t('代理主机')} className="flex-1">
              {(control) => (
                <input {...control} className="qn-input" placeholder="127.0.0.1" value={proxyDraft.host}
                  disabled={busy !== null} onChange={(event) => patchProxy({ host: event.target.value })} />
              )}
            </FormField>
            <FormField label={t('代理端口')} className="w-24">
              {(control) => (
                <input {...control} className="qn-input" inputMode="numeric" value={proxyDraft.port}
                  disabled={busy !== null} onChange={(event) => patchProxy({ port: event.target.value })} />
              )}
            </FormField>
          </div>
          <Checkbox checked={proxyDraft.fallbackDirect} disabled={busy !== null}
            onChange={(fallbackDirect) => patchProxy({ fallbackDirect })}>
            {t('代理连接失败时允许直连')}
          </Checkbox>
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('仅支持免认证代理。代理需能访问目标地址，SSH 和 TLS 直连共用此设置。')}
          </p>
        </>
      )}
    </div>
  )

  const noteField = (
    <FormField label={t('备注（可选）')}
      hint={noteInvalid ? undefined : t('最多 {count} 字', { count: TARGET_NOTE_LIMIT })}
      error={noteInvalid ? t('备注不能超过 {count} 字', { count: TARGET_NOTE_LIMIT }) : undefined}>
      {(control) => (
        <textarea {...control} className="qn-input resize-y" rows={2} value={note} disabled={busy === 'save'}
          onChange={(event) => setNote(event.target.value)} />
      )}
    </FormField>
  )

  if (directConfirmation && !disabled) {
    const { host, params } = directConfirmation
    return (
      <Modal
        title={t('确认开启直连加速')}
        description={t('将通过 SSH 在 {host} 上配置 TLS 直连。直连失败时会自动通过 SSH 连接。', { host })}
        onClose={() => setDirectConfirmation(null)}
        footer={
          <div className="flex justify-end gap-2">
            <button className="qn-button-subtle" type="button" autoFocus onClick={() => setDirectConfirmation(null)}>
              {t('取消')}
            </button>
            <button className="qn-button" type="button" onClick={() => void runEnableDirect(directConfirmation)}>
              {t('确认并开启')}
            </button>
          </div>
        }
      >
        <p className="text-ui leading-5 text-qn-muted">
          {params.allowPublic
            ? t('远端监听端口为 {port}，允许公网来源。', { port: params.listen ?? '' })
            : t('远端监听端口为 {port}，仅接受本机和私网来源。', { port: params.listen ?? '' })}
        </p>
      </Modal>
    )
  }

  // 结果固定在操作按钮上方：表单较长时，放在滚动区末尾会被底栏挡住。
  const feedback = (passed || error) && (
    <div className="qn-scroll mb-3 max-h-40 overflow-y-auto empty:hidden">
      <FeedbackRow
        message={passed}
        icon={<CircleCheck size={15} />}
        className="rounded-lg bg-qn-ok/10 px-3 py-2 text-ui leading-5 text-qn-ok"
      />
      {!directMode && !disabled && error && sshNodeInstallCommand(error) ? (
        <SshNodeInstallNotice message={error} onInstall={(event) => {
          const input = buildInput()
          if (!input) return
          openSshNodeInstall({
            input,
            credentials: typedCredentials(),
            trigger: event.currentTarget,
            onInstalled: (probe) => {
              if (!alive.current) return
              setError(null)
              setPassed(describeProbe(probe))
            },
          })
        }} />
      ) : <ErrorNote message={error} onClose={() => setError(null)} className="select-text" />}
    </div>
  )

  return (
    <Modal
      title={modalTitle}
      onClose={onClose}
      onOpenAutoFocus={!initial && !directMode ? (event) => {
        event.preventDefault()
        hostInput.current?.focus()
      } : undefined}
      onCloseAutoFocus={(event) => {
        if (!returnFocusTo?.isConnected) return
        event.preventDefault()
        returnFocusTo.focus()
      }}
      footer={
        <>
          {feedback}
          <div className="flex justify-end gap-2">
            {(!directMode || codeInfo) && (
              <button className="qn-button-subtle mr-auto" type="button" disabled={busy !== null || disabled}
                onClick={() => void runTest()}>
                {busy === 'test' ? t('测试中…') : t('测试连接')}
              </button>
            )}
            <button className="qn-button-subtle" type="button" onClick={onClose}>
              {t('取消')}
            </button>
            <button className="qn-button" type="submit" form="target-form" disabled={busy !== null || noteInvalid}>
              {busy === 'save'
                ? (directMode || disabled ? t('保存中…') : t('保存并测试中…'))
                : initial ? t('保存') : t('保存并连接')}
            </button>
          </div>
        </>
      }
    >
      <form id="target-form" className="space-y-2" onSubmit={(event) => {
        if (noteInvalid || busy !== null) {
          event.preventDefault()
          return
        }
        void (directMode ? submitDirect(event) : submit(event))
      }}>
        {disabled && <p className="text-ui-sm text-qn-muted">{t('目标已禁用，请在电脑的连接设置中启用。')}</p>}
        {!initial && (
          <div className="qn-segment flex gap-1" role="group" aria-label={t('连接方式')}>
            <button type="button" aria-pressed={mode === 'ssh'} disabled={busy !== null} onClick={() => switchMode('ssh')}
              className="h-8 flex-1 px-3 text-ui">
              {t('SSH 连接')}
            </button>
            <button type="button" aria-pressed={mode === 'direct'} disabled={busy !== null} onClick={() => switchMode('direct')}
              className="h-8 flex-1 px-3 text-ui">
              {t('直连（连接码）')}
            </button>
          </div>
        )}
        {directMode ? (
          <div className="space-y-2">
            {!initial && (
              <>
                <textarea
                  className="qn-input min-h-20 resize-y font-mono text-ui-sm leading-5"
                  rows={3}
                  placeholder={t('粘贴 qn-direct: 开头的连接码（可连同前后其它文字一起复制）')}
                  disabled={busy !== null} value={codeText}
                  onChange={(event) => applyCode(event.target.value)}
                />
                <ErrorNote message={codeError} onClose={() => setCodeError(null)} />
              </>
            )}
            {codeInfo && (
              <>
                <input className="qn-input" placeholder={t('名称')} value={directDraft.name}
                  onChange={(event) => patchDirect({ name: event.target.value })} />
                {noteField}
                {codeInfo.hosts.length > 1 && (
                  <Select
                    aria-label={t('候选拨号地址')} disabled={busy !== null}
                    value={codeInfo.hosts.includes(directDraft.host) ? directDraft.host : ''}
                    onValueChange={(value) => patchDirect({ host: value })}
                    options={codeInfo.hosts.map((host) => ({ value: host, label: host }))}
                    placeholder={t('选择候选地址，也可在下方手动输入')}
                  />
                )}
                <div className="flex gap-2">
                  <input className="qn-input min-w-0 flex-1" placeholder={t('主机')} value={directDraft.host} disabled={busy !== null}
                    onChange={(event) => patchDirect({ host: event.target.value })} />
                  <input className="qn-input w-20" placeholder={t('端口')} inputMode="numeric" value={directDraft.port} disabled={busy !== null}
                    onChange={(event) => patchDirect({ port: event.target.value })} />
                </div>
                {proxyField}
                <div className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm leading-5 text-qn-muted">
                  {t('证书指纹')} <span className="font-mono text-qn-text">{codeInfo.fingerprint.slice(0, 16)}…</span>{t('（只读）')}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
          {!initial && localHostGroups.length > 0 && (
            <div className="space-y-1">
              <Select
                aria-label={t('使用本机已有的免密主机')}
                value={pickedLocalHost < 0 ? '' : String(pickedLocalHost)}
                onValueChange={pickLocalHost}
                groups={localHostGroups}
                placeholder={t('使用本机已有的免密主机')}
                disabled={busy !== null}
              />
              <p className="text-ui-sm leading-5 text-qn-muted">
                {t('选择后自动填写地址和本机密钥。请核对用户名，目标机需已添加对应公钥。')}
              </p>
            </div>
          )}
          <input className="qn-input" placeholder={t('名称')} value={draft.name}
            onChange={(e) => patch({ name: e.target.value })} />
          {noteField}
          <div className="flex gap-2">
            <input ref={hostInput} className="qn-input min-w-0 flex-1" placeholder={t('主机')} value={draft.host}
              onChange={(e) => patch({ host: e.target.value })} />
            <input className="qn-input w-20" placeholder={t('端口')} inputMode="numeric" value={draft.port}
              onChange={(e) => patch({ port: e.target.value })} />
          </div>
          {proxyField}
          <input className="qn-input" placeholder={t('用户名')} value={draft.username}
            onChange={(e) => patch({ username: e.target.value })} />
          <Select
            aria-label={t('认证方式')}
            value={draft.authKind}
            onValueChange={(value) => patch({
              authKind: value as Draft['authKind'],
              // 切到私钥时带出本机默认密钥，已填写的路径不覆盖。
              ...(value === 'key' && !draft.keyPath && localSsh.defaultKeyPath ? { keyPath: localSsh.defaultKeyPath } : {}),
            })}
            options={[
              { value: 'password', label: t('密码') },
              { value: 'key', label: t('私钥文件') },
              { value: 'agent', label: 'ssh-agent' },
            ]}
          />
          {draft.authKind === 'key' && (
            <div className="flex gap-2">
              <input className="qn-input min-w-0 flex-1" placeholder={t('私钥路径')} value={draft.keyPath}
                onChange={(e) => patch({ keyPath: e.target.value })} />
              {/* 私钥在运行 QingCode 的电脑上，浏览器无法选取，只能填写路径。 */}
              {!isWebWorkbench() && <IconButton label={t('选择私钥文件')} onClick={() => void pickKey()}>
                <Folder size={14} />
              </IconButton>}
            </div>
          )}
          {!disabled && (draft.authKind === 'password' || draft.authKind === 'key') && (
            <>
              <PasswordInput placeholder={initial?.kind === 'ssh' && initial.hasSavedSecret ? t('{label}（已保存，留空沿用）', { label: secretLabel }) : secretLabel}
                value={draft.authKind === 'key' ? draft.passphrase : draft.password}
                onChange={(e) => patch(draft.authKind === 'key' ? { passphrase: e.target.value } : { password: e.target.value })} />
              <Checkbox checked={draft.remember} onChange={(value) => patch({ remember: value })}>
                {t('记住密码 / 口令（用本机系统加密保存）')}
              </Checkbox>
              <p className="text-ui-sm leading-5 text-qn-muted">
                {t('凭据只在连接时传给 backend，不写入连接配置。')}
              </p>
            </>
          )}
          <div className="space-y-1 rounded-lg bg-qn-inset px-3 py-2.5">
            <Checkbox checked={draft.agentProjects} onChange={(value) => patch({ agentProjects: value })} disabled={busy !== null}>
              {t('允许此连接中的 AI 管理项目列表')}
            </Checkbox>
            {draft.agentProjects && (
              <FormField label={t('自动信任目录（可选）')}>
                {(control) => (
                  <input {...control} className="qn-input" value={draft.projectTrustRoot}
                    onChange={(event) => patch({ projectTrustRoot: event.target.value })} />
                )}
              </FormField>
            )}
            <p className="text-ui-sm leading-5 text-qn-muted">
              {t('开启后，AI 可以查询、添加和移除这台电脑上的项目记录。填写远端目录的绝对路径，可自动信任该范围内的新项目。')}
            </p>
          </div>
          {!initial && (
            <div className="space-y-1 rounded-lg bg-qn-inset px-3 py-2.5">
              <Checkbox checked={autoDirect} onChange={setAutoDirect} disabled={busy !== null}>
                {t('开启直连加速')}
              </Checkbox>
              <p className="text-ui-sm leading-5 text-qn-muted">
                {t('SSH 连通后配置 TLS 直连。新监听使用 47390 端口，仅接受本机和私网来源。直连不可用时自动改用 SSH。')}
              </p>
            </div>
          )}
          {initial?.kind === 'ssh' && (
            <div className="mt-3 space-y-2 rounded-lg bg-qn-inset px-3 py-2.5">
              <div className="text-ui font-medium text-qn-text">{t('直连加速')}</div>
              {proxyChanged && <p className="text-ui-sm text-qn-muted">{t('请先保存代理设置，再更改直连加速。')}</p>}
              {sshDirect ? (
                <>
                  <div className="text-ui-sm leading-5 text-qn-muted">
                    {t('已开启：')}<span className="font-mono text-qn-text">{sshDirect.host}:{sshDirect.port}</span>
                    {' · '}{t('指纹')} <span className="font-mono text-qn-text">{sshDirect.fingerprint.slice(0, 16)}…</span>
                  </div>
                  <button className="qn-button-subtle" type="button" disabled={busy !== null || disabled || proxyChanged}
                    onClick={() => void runDisableDirect()}>
                    {busy === 'disable' ? t('正在关闭直连加速…') : t('关闭直连加速')}
                  </button>
                </>
              ) : (
                <>
                  <p className="text-ui-sm leading-5 text-qn-muted">
                    {t('经 SSH 在远端开启 TLS 直连，之后连接优先直连、失败自动回退 SSH')}
                  </p>
                  <div className="flex gap-2">
                    <FormField label={t('远端监听端口')} className="flex-1">
                      {(control) => (
                        <input {...control} className="qn-input" placeholder="47390" inputMode="numeric" value={directConfig.listen}
                          onChange={(event) => setDirectConfig((value) => ({ ...value, listen: event.target.value }))} />
                      )}
                    </FormField>
                    <FormField label={t('拨号地址')} className="flex-1">
                      {(control) => (
                        <input {...control} className="qn-input" placeholder={t('可填 frp / Tailscale 地址')} value={directConfig.host}
                          onChange={(event) => setDirectConfig((value) => ({ ...value, host: event.target.value }))} />
                      )}
                    </FormField>
                  </div>
                  <Checkbox checked={directConfig.allowPublic}
                    onChange={(checked) => setDirectConfig((value) => ({ ...value, allowPublic: checked }))}>
                    {t('允许公网来源（不推荐）')}
                  </Checkbox>
                  <button className="qn-button-subtle" type="button" disabled={busy !== null || disabled || proxyChanged}
                    onClick={requestEnableDirect}>
                    {busy === 'enable' ? t('正在开启…') : t('开启直连加速')}
                  </button>
                </>
              )}
            </div>
          )}
        </>
      )}
      </form>
    </Modal>
  )
}
