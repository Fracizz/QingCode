import { useDisplayTargets } from '../devices'
import { t } from '@qn/codex-client'
import { ArrowUp, ChevronRight, Folder, HardDrive, ShieldQuestionMark, Square, SquareCheck } from 'lucide-react'
import { useState } from 'react'
import { joinPath } from '../state'
import { useApp } from '../store'
import { Button, Dialog, Loading, Note } from './ui'

export function CredentialDialog() {
  const prompt = useApp((s) => s.credential)
  const cancel = useApp((s) => s.cancelCredentials)
  const submit = useApp((s) => s.submitCredentials)
  const [password, setPassword] = useState('')
  // 默认记住：输入过一次密码后下次直接连，不必再勾选。
  const [remember, setRemember] = useState(true)

  if (!prompt) return null
  return (
    <Dialog title={t('连接 {name}', { name: prompt.name })} onClose={cancel}>
      <p className="mb-3 text-xs text-qn-muted">
        {t('此目标使用密码认证。留空则使用电脑上已保存的密码；新主机指纹请在电脑端确认。')}
      </p>
      <label className="qn-label" htmlFor="qn-password">
        {t('密码')}
      </label>
      <input
        id="qn-password"
        className="qn-input mb-3"
        type="password"
        value={password}
        autoComplete="off"
        onChange={(event) => setPassword(event.target.value)}
      />
      <label className="mb-3 flex min-h-[44px] items-center gap-2 text-sm">
        <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
        {t('在电脑上记住此密码')}
      </label>
      <div className="flex gap-2">
        <Button className="flex-1" onClick={cancel}>
          {t('取消')}
        </Button>
        <Button
          className="flex-1"
          variant="primary"
          onClick={() => {
            setPassword('')
            void submit(password, remember)
          }}
        >
          {t('连接')}
        </Button>
      </div>
    </Dialog>
  )
}

export function DirectoryDialog() {
  const directory = useApp((s) => s.directory)
  const targetName = useDisplayTargets().find((target) => target.id === directory?.targetId)?.name
  const browse = useApp((s) => s.browseDirectory)
  const close = useApp((s) => s.closeDirectory)
  const toggle = useApp((s) => s.toggleDirectory)
  const confirm = useApp((s) => s.confirmDirectory)
  const choose = useApp((s) => s.chooseDirectory)
  const canTrust = useApp((s) => s.agentSettings?.projectTrustOnAdd === true)
  if (!directory) return null

  if (directory.confirming) {
    const paths = directory.selected.length ? directory.selected : [directory.path]
    return (
      <Dialog key="trust" title={paths.length === 1 ? t('信任此项目？') : t('信任这 {count} 个项目？', { count: paths.length })}
        subtitle={targetName} onClose={() => confirm(false)} dragHandleOnly>
        <div className="mb-3 flex items-start gap-2 text-sm text-qn-muted">
          <ShieldQuestionMark size={18} className="mt-0.5 shrink-0 text-qn-warn" aria-hidden />
          <p>{t('只信任你了解来源的项目。信任后，可在支持的对话中选择访问模式。已有项目沿用原信任状态。')}</p>
        </div>
        <div className="qn-mono qn-scroll qn-surface mb-3 max-h-[35vh] space-y-1 overflow-y-auto overscroll-y-contain break-all p-2 text-xs">
          {paths.map((path) => <div key={path}>{path}</div>)}
        </div>
        {!canTrust && <p className="mb-3 text-sm text-qn-muted">{t('更新所连接的电脑或节点后，即可在手机上信任新项目。')}</p>}
        {directory.error && <Note message={directory.error} tone="error" />}
        <div className="flex gap-2">
          <Button className="flex-1" disabled={directory.saving} onClick={() => confirm(false)}>{t('返回')}</Button>
          <Button className="flex-1" disabled={directory.saving} onClick={() => void choose(false)}>{t('暂不信任')}</Button>
          <Button className="flex-1" variant="primary" disabled={!canTrust || directory.saving} onClick={() => void choose(true)}>{t('信任')}</Button>
        </div>
        {directory.saving && <p role="status" className="mt-2 text-sm text-qn-muted">{t('保存中…')}</p>}
      </Dialog>
    )
  }

  return (
    <Dialog key="directory" title={targetName ? t('在 {name} 添加项目', { name: targetName }) : t('添加项目')} onClose={close} dragHandleOnly>
      <div className="qn-mono mb-2 break-all qn-surface p-2 text-[11px]">
        {directory.path || t('（正在读取主目录…）')}
      </div>
      {directory.drives.length > 1 && (
        <div role="group" aria-label={t('切换磁盘')} className="mb-2 flex flex-wrap gap-2">
          {directory.drives.map((drive) => {
            const active = directory.path.slice(0, 2).toLowerCase() === drive.slice(0, 2).toLowerCase()
            return (
              <button
                key={drive}
                type="button"
                aria-current={active || undefined}
                disabled={directory.loading || directory.saving}
                className={`flex min-h-[44px] items-center gap-1.5 rounded-xl px-3 text-sm ${active ? 'bg-qn-accent/20' : 'bg-qn-fg/5'}`}
                onClick={() => void browse(drive)}
              >
                <HardDrive size={16} aria-hidden />
                {drive.slice(0, 2)}
              </button>
            )
          })}
        </div>
      )}
      {directory.error && <Note message={directory.error} tone="error" />}
      {directory.loading ? (
        <Loading text={t('读取目录…')} />
      ) : (
        <div className="qn-scroll mb-3 max-h-[45vh] overflow-y-auto overscroll-y-contain">
          {directory.parent && (
            <button
              type="button"
              className="qn-row border-b border-qn-divider"
              onClick={() => void browse(directory.parent ?? '')}
            >
              <ArrowUp size={16} className="text-qn-muted" aria-hidden /><span>{t('上一级')}</span>
            </button>
          )}
          {directory.entries.length === 0 && (
            <div className="py-4 text-center text-xs text-qn-muted">{t('此目录下没有子目录')}</div>
          )}
          {directory.entries.map((entry) => {
            const path = joinPath(directory.path, entry.name)
            const checked = directory.selected.includes(path)
            return (
              <div key={entry.name} className="flex items-stretch border-b border-qn-divider">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={t('勾选 {name}', { name: entry.name })}
                  disabled={directory.saving}
                  className="grid min-h-[44px] w-11 shrink-0 place-items-center"
                  onClick={() => toggle(path)}
                >
                  {checked ? <SquareCheck size={18} className="text-qn-accent" aria-hidden />
                    : <Square size={18} className="text-qn-muted" aria-hidden />}
                </button>
                <button
                  type="button"
                  disabled={directory.saving}
                  className="qn-row min-w-0 flex-1"
                  onClick={() => void browse(path)}
                >
                  <Folder size={18} strokeWidth={1.75} className="shrink-0 text-qn-accent" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  <ChevronRight size={16} className="text-qn-dim" aria-hidden />
                </button>
              </div>
            )
          })}
        </div>
      )}
      <div className="flex gap-2">
        <Button className="flex-1" onClick={close}>
          {t('取消')}
        </Button>
        <Button
          className="flex-1"
          variant="primary"
          disabled={!directory.path || directory.loading}
          onClick={() => confirm(true)}
        >
          {directory.selected.length ? t('添加已选 {count} 项', { count: directory.selected.length }) : t('选择此目录')}
        </Button>
      </div>
    </Dialog>
  )
}
