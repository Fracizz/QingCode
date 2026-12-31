import { useState, type ReactNode } from 'react'
import { ACCOUNT_MAX_NAME_LENGTH, hubSignIn, t } from '@qn/codex-client'
import { ChevronDown, MoreHorizontal, type LucideIcon } from 'lucide-react'
import { FormField } from './FormField'
import { Menu, MenuContent, MenuTrigger } from './primitives'
import { IconButton } from './ui'

/** 名称的就地编辑，回车保存，Esc 取消。 */
export function RenameForm({ name, busy, onSave, onCancel }: { name: string; busy: boolean; onSave: (name: string) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(name)
  const next = draft.trim()
  return (
    <form className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" onSubmit={(event) => {
      event.preventDefault()
      if (busy || !next) return
      if (next === name) onCancel()
      else onSave(next)
    }}>
      <input className="qn-input min-w-32 flex-1" aria-label={t('设备名称')} autoFocus maxLength={ACCOUNT_MAX_NAME_LENGTH} value={draft} disabled={busy}
        onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          // 只收起输入框，不关闭设置页。
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }} />
      <button className="qn-button-subtle qn-button-sm shrink-0" type="button" disabled={busy} onClick={onCancel}>{t('取消')}</button>
      <button className="qn-button qn-button-sm shrink-0" type="submit" disabled={busy || !next}>{t('保存')}</button>
    </form>
  )
}

/** 设备列表的一行：状态跟随名称，右侧只留操作。confirm 显示在行内下方，说明后果并确认。 */
export function DeviceRow({ icon: Icon, name, badge, detail, editor, menu, footer, confirm, children }: {
  icon: LucideIcon
  name: string
  badge?: ReactNode
  detail?: ReactNode
  /** 正在改名时替换整行内容 */
  editor?: ReactNode
  /** 收进「更多操作」的菜单项 */
  menu?: ReactNode
  /** 显示在这一行下方的附加内容 */
  footer?: ReactNode
  confirm?: ReactNode
  children?: ReactNode
}) {
  if (editor) return (
    <li className="flex items-center gap-3 rounded-lg bg-qn-inset px-3 py-2">
      <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
      {editor}
    </li>
  )
  return (
    <li className="rounded-lg bg-qn-inset px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Icon size={16} className="shrink-0 text-qn-muted" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words text-ui">{name}</span>
            {badge}
          </div>
          {detail && <div className="break-words text-ui-sm text-qn-muted">{detail}</div>}
        </div>
        {children}
        {menu && (
          <Menu>
            <MenuTrigger asChild>
              <IconButton label={t('{name} 的更多操作', { name })} size="sm"><MoreHorizontal size={14} /></IconButton>
            </MenuTrigger>
            <MenuContent align="end">{menu}</MenuContent>
          </Menu>
        )}
      </div>
      {footer}
      {confirm}
    </li>
  )
}

export function ConfirmBar({ text, label, danger, busy, onCancel, onConfirm }: {
  text: string; label: string; danger?: boolean; busy: boolean; onCancel: () => void; onConfirm: () => void
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 border-t border-qn-border pt-2">
      <p className="min-w-48 flex-1 text-ui-sm text-qn-muted">{text}</p>
      <button className="qn-button-subtle qn-button-sm shrink-0" type="button" onClick={onCancel}>{t('取消')}</button>
      <button className={`qn-button-subtle qn-button-sm shrink-0 ${danger ? 'text-qn-danger' : ''}`} type="button" disabled={busy} onClick={onConfirm}>{label}</button>
    </div>
  )
}

/** 粘贴登录码、加入链接或恢复码。内容等同于凭据，按密码显示。 */
export function CodeForm({ label, hint, hubLogin, placeholder, submit, busy, onSubmit }: {
  hubLogin?: boolean; label: string; hint: string; placeholder: string; submit: string; busy: boolean; onSubmit: (code: string, fingerprint?: string) => void
}) {
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const login = hubLogin ? hubSignIn(code, password) : null
  const value = login?.code ?? code.trim()
  const username = login && !login.legacy
  return (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault()
      if (!busy && value) onSubmit(value, login?.offerPin ? fingerprint : '')
    }}>
      <FormField label={label} hint={hint}>
        {(control) => <input {...control} type={username ? 'text' : 'password'} autoComplete={username ? 'username' : 'off'}
          autoCapitalize="none" spellCheck={false} className="qn-input" placeholder={placeholder}
          maxLength={4096} value={code} disabled={busy} onChange={(event) => { setCode(event.target.value); setPassword(''); setFingerprint('') }} />}
      </FormField>
      {login?.invalidRoute && <p className="text-ui-sm text-qn-muted">{t('Hub 短账号校验失败，请检查账号。')}</p>}
      {login?.needsServer && <p className="text-ui-sm text-qn-muted">{t('请使用管理员提供的短账号或旧登录码。')}</p>}
      {username && <FormField label={t('Hub 密码')}>
        {(control) => <input {...control} className="qn-input" type="password" autoComplete="current-password"
          value={password} disabled={busy} onChange={(event) => setPassword(event.target.value)} />}
      </FormField>}
      {login?.offerPin && <Disclosure title={t('自签名证书 · 首次连接')}>
        <FormField label={t('管理员提供的 SHA-256 证书指纹')}>
          {(control) => <input {...control} className="qn-input" autoComplete="off" spellCheck={false}
            maxLength={128} value={fingerprint} disabled={busy} onChange={event => setFingerprint(event.target.value)} />}
        </FormField>
      </Disclosure>}
      <button className="qn-button" type="submit" disabled={busy || !value}>{submit}</button>
    </form>
  )
}

/** 不常用的设置收在标题下，点标题展开。 */
export function Disclosure({ title, open, onToggle, children }: {
  title: string; open?: boolean; onToggle?: (open: boolean) => void; children: ReactNode
}) {
  return (
    <details className="qn-details group" {...(open === undefined ? {} : { open })} onToggle={(event) => onToggle?.(event.currentTarget.open)}>
      <summary className="flex min-h-8 list-none items-center gap-1.5 rounded text-ui font-medium text-qn-text focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
        <ChevronDown size={14} className="shrink-0 -rotate-90 text-qn-muted transition-transform group-open:rotate-0" aria-hidden />
        {title}
      </summary>
      <div className="space-y-4 pb-1 pt-2">{children}</div>
    </details>
  )
}
