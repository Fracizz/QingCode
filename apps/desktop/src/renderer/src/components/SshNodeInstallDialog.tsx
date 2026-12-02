import { useRef, useState, type FormEvent } from 'react'
import { create } from 'zustand'
import { t } from '@qn/codex-client'
import type { SshNodeInstallPhase, SshTarget, SshTargetInput, TargetProbe } from '../../../shared/backendApi'
import { BackendCallError, call, on } from '../lib/backend'
import { friendlyError } from '../lib/errors'
import { useTargets, type ConnectCredentials } from '../store/targets'
import { FeedbackRow } from './FeedbackRow'
import { FormField } from './FormField'
import { LoadingIcon } from './LoadingIcon'
import { PasswordInput } from './PasswordInput'
import { ErrorNote, Modal } from './ui'

type InstallRequest = { trigger: HTMLElement } & (
  | { target: SshTarget }
  | { input: SshTargetInput; credentials: ConnectCredentials; onInstalled(probe: TargetProbe): void }
)

const useNodeInstall = create<{ request: InstallRequest | null }>(() => ({ request: null }))

export function openSshNodeInstall(request: InstallRequest): void {
  useNodeInstall.setState({ request })
}

export function SshNodeInstallDialog({ onConnect }: {
  onConnect(id: string, credentials: ConnectCredentials): void
}) {
  const request = useNodeInstall((state) => state.request)
  return request && <InstallDialog request={request} onConnect={onConnect} />
}

function phaseLabel(phase: SshNodeInstallPhase) {
  switch (phase) {
    case 'connecting': return t('正在连接远端主机…')
    case 'downloading': return t('正在从 Node.js 官网下载…')
    case 'uploading': return t('正在通过 SSH 上传…')
    case 'verifying': return t('正在校验远端运行时…')
    case 'finishing': return t('正在完成安装…')
  }
}

function InstallDialog({ request, onConnect }: { request: InstallRequest; onConnect: (id: string, credentials: ConnectCredentials) => void }) {
  const target = 'target' in request ? request.target : undefined
  const host = 'target' in request ? request.target : request.input
  const [secret, setSecret] = useState('')
  const [phase, setPhase] = useState<SshNodeInstallPhase | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const operation = useRef<string | null>(null)
  const passwordRequired = target?.auth.kind === 'password' && !target.hasSavedSecret
  const close = () => useNodeInstall.setState({ request: null })

  const install = async (event: FormEvent) => {
    event.preventDefault()
    if (operation.current || (passwordRequired && !secret)) return
    const operationId = crypto.randomUUID()
    const source = 'target' in request ? { id: request.target.id } : { input: request.input }
    const { password, passphrase } = 'credentials' in request ? request.credentials
      : host.auth.kind === 'password' ? { password: secret || undefined }
      : { passphrase: secret || undefined }
    const credentials = { ...(password ? { password } : {}), ...(passphrase ? { passphrase } : {}) }
    operation.current = operationId
    setPhase('connecting')
    setError(null)
    setCancelled(false)
    const unsubscribe = on('target.nodeInstallProgress', (progress) => {
      if (progress.operationId === operationId) setPhase(progress.phase)
    })
    try {
      const result = await call('target.installNode', { ...source, ...credentials, operationId })
      close()
      if ('onInstalled' in request) request.onInstalled(result)
      else {
        useTargets.setState({ notice: t('Node.js {version} 已就绪，正在重新连接…', { version: result.nodeVersion }) })
        onConnect(request.target.id, credentials)
      }
    } catch (err) {
      if (err instanceof BackendCallError && err.code === 'install_cancelled') setCancelled(true)
      else setError(friendlyError(err, t('安装 Node.js 失败')))
    } finally {
      unsubscribe()
      operation.current = null
      setPhase(null)
      setCancelling(false)
    }
  }

  const cancel = async () => {
    const operationId = operation.current
    if (!operationId || cancelling) return
    setCancelling(true)
    try {
      if (!await call('target.cancelNodeInstall', { operationId }) && operation.current === operationId) {
        setPhase('finishing')
        setCancelling(false)
      }
    } catch (err) {
      if (operation.current !== operationId) return
      setError(friendlyError(err, t('取消安装失败')))
      setCancelling(false)
    }
  }

  const secretLabel = target?.auth.kind === 'password'
    ? passwordRequired ? t('SSH 密码') : t('密码（留空则使用已保存的密码）')
    : t('私钥口令（可选）')

  return (
    <Modal
      title={t('通过 SSH 安装 Node.js')}
      description={t('从 Node.js 官网下载 LTS 版本，上传到 {user}@{host} 的 QingCode 用户目录。', {
        user: host.username, host: `${host.host}:${host.port}`,
      })}
      onClose={phase ? undefined : close}
      onCloseAutoFocus={(event) => {
        if (!request.trigger.isConnected) return
        event.preventDefault()
        request.trigger.focus()
      }}
      width="max-w-md"
      footer={(
        <div className="flex justify-end gap-2">
          {phase ? (
            <button type="button" className="qn-button-subtle" autoFocus disabled={cancelling || phase === 'finishing'}
              onClick={() => void cancel()}>
              {t('取消安装')}
            </button>
          ) : (
            <>
              <button type="button" className="qn-button-subtle" onClick={close}>
                {cancelled || error ? t('关闭') : t('取消')}
              </button>
              <button type="submit" form="ssh-node-install" className="qn-button" disabled={passwordRequired && !secret}
                autoFocus={cancelled || Boolean(error)}>
                {cancelled || error ? t('重试安装') : t('安装 Node.js')}
              </button>
            </>
          )}
        </div>
      )}
    >
      <form id="ssh-node-install" className="space-y-3" onSubmit={(event) => void install(event)}>
        {target && target.auth.kind !== 'agent' && !phase && (
          <FormField label={secretLabel}>
            {(field) => <PasswordInput {...field} value={secret} required={passwordRequired}
              autoComplete="off" onChange={(event) => setSecret(event.target.value)} />}
          </FormField>
        )}
        {phase && (
          <FeedbackRow
            message={cancelling ? t('正在取消安装…') : phaseLabel(phase)}
            icon={<LoadingIcon size={15} />}
            className="rounded-lg bg-qn-inset px-2.5 py-2 text-ui leading-5 text-qn-muted"
          />
        )}
        {cancelled && <p role="status" className="text-ui text-qn-muted">{t('已取消安装 Node.js')}</p>}
        <ErrorNote message={error} />
      </form>
    </Modal>
  )
}
