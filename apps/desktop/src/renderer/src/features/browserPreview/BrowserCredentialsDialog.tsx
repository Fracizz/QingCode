import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, FileUp, KeyRound, Pencil, Plus, Trash2, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { BrowserCredential, BrowserCredentialImport, BrowserCredentialInput, BrowserCredentialsApi } from '../../../../shared/browserPreview'
import { Checkbox, ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { parsePreviewAddress } from './previewModel'

const PAGE_SIZE = 50
const FIELD_CLASS = 'qn-input h-8 w-full px-2'

type Mode =
  | { kind: 'manage' }
  | { kind: 'edit'; draft: BrowserCredentialInput }
  | { kind: 'import'; preview: BrowserCredentialImport; selected: Set<string>; replace: boolean }
  | { kind: 'delete'; ids: string[] }

function withSelection(before: Set<string>, ids: string[], checked: boolean): Set<string> {
  const selection = new Set(before)
  for (const id of ids) {
    if (checked) selection.add(id)
    else selection.delete(id)
  }
  return selection
}

function accountLabel(account: BrowserCredential): string {
  return account.username || t('仅密码')
}

export function BrowserCredentialSuggestions({ api, target, origin, owner, onClose, onError }: {
  api: Pick<BrowserCredentialsApi, 'list' | 'fill'>
  target: string
  origin: string
  owner: string
  onClose: () => void
  onError: (message: string) => void
}) {
  const [accounts, setAccounts] = useState<BrowserCredential[]>([])
  useEffect(() => {
    let active = true
    void api.list(target).then((items) => {
      if (active) setAccounts(items.filter((item) => item.origin === origin))
    }).catch(() => {})
    return () => { active = false }
  }, [api, target, origin])

  if (!accounts.length) return null
  const fill = async (id: string) => {
    onClose()
    if (!await api.fill(owner, id).catch(() => false)) {
      onError(t('无法填充账号。请打开该网站的登录表单后重试。'))
    }
  }
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-qn-border px-3 py-1 text-ui-sm text-qn-text">
      <KeyRound size={14} className="shrink-0" />
      <div className="flex min-w-0 flex-1 gap-2 overflow-x-auto">
        {accounts.map((account) => (
          <button key={account.id} type="button" className="qn-button-subtle shrink-0" onClick={() => void fill(account.id)}>
            {t('填充账号 {account}', { account: accountLabel(account) })}
          </button>
        ))}
      </div>
      <IconButton size="sm" label={t('关闭')} onClick={onClose}><X size={14} /></IconButton>
    </div>
  )
}

function AccountList({ accounts, selected, disabled, onSelect, actions }: {
  accounts: BrowserCredential[]
  selected: Set<string>
  disabled: boolean
  onSelect: (ids: string[], checked: boolean) => void
  actions?: (account: BrowserCredential) => ReactNode
}) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const term = query.trim().toLowerCase()
  const filtered = accounts.filter((account) => account.origin.toLowerCase().includes(term) || account.username.toLowerCase().includes(term))
  const lastPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1)
  const currentPage = Math.min(page, lastPage)
  const visible = filtered.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)

  return <>
    <input className={FIELD_CLASS} type="search" aria-label={t('搜索网站或账号')} placeholder={t('搜索网站或账号')}
      value={query} disabled={disabled} onChange={(event) => { setQuery(event.target.value); setPage(0) }} />
    <div className="flex flex-wrap items-center justify-between gap-2 py-3">
      <Checkbox checked={filtered.length > 0 && filtered.every(({ id }) => selected.has(id))}
        disabled={disabled || !filtered.length} onChange={(checked) => onSelect(filtered.map(({ id }) => id), checked)}>
        {t('全选筛选结果')}
      </Checkbox>
      <span className="text-qn-muted">{t('已选择 {count} 个账号', { count: selected.size })}</span>
    </div>
    {visible.length === 0 ? <p className="text-qn-muted">{t('暂无匹配的网站账号。')}</p> :
      <ul className="divide-y divide-qn-border">
        {visible.map((account) => <li key={account.id} className="flex items-center gap-2 py-2">
          <div className="min-w-0 flex-1">
            <Checkbox checked={selected.has(account.id)} disabled={disabled} onChange={(checked) => onSelect([account.id], checked)}>
              <span className="block break-all text-qn-text">{accountLabel(account)}</span>
              <span className="block break-all text-ui-sm text-qn-muted">{account.origin}</span>
            </Checkbox>
          </div>
          {actions?.(account)}
        </li>)}
      </ul>}
    {lastPage > 0 && <div className="flex items-center justify-end gap-2 pt-2">
      <IconButton size="sm" label={t('上一页账号')} disabled={disabled || currentPage === 0}
        onClick={() => setPage(currentPage - 1)}><ChevronLeft size={14} /></IconButton>
      <span className="text-qn-muted">{t('第 {page} 页，共 {total} 页', { page: currentPage + 1, total: lastPage + 1 })}</span>
      <IconButton size="sm" label={t('下一页账号')} disabled={disabled || currentPage === lastPage}
        onClick={() => setPage(currentPage + 1)}><ChevronRight size={14} /></IconButton>
    </div>}
  </>
}

export function BrowserCredentialsDialog({ api, target, currentOrigin, owner, trigger, onClose }: {
  api: BrowserCredentialsApi
  target: string
  currentOrigin?: string
  owner: string | null
  trigger: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  const [accounts, setAccounts] = useState<BrowserCredential[]>([])
  const [mode, setMode] = useState<Mode>({ kind: 'manage' })
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const lifetime = useRef<{ active: boolean; importId?: string } | null>(null)

  useEffect(() => {
    const current: NonNullable<typeof lifetime.current> = { active: true }
    lifetime.current = current
    void api.list(target).then((value) => { if (current.active) setAccounts(value) })
      .catch(() => { if (current.active) setError(t('无法读取网站账号。')) })
      .finally(() => { if (current.active) setBusy(false) })
    return () => {
      current.active = false
      if (current.importId) void api.discardCsv(target, current.importId).catch(() => {})
    }
  }, [api, target])

  const run = async (operation: () => Promise<void>, message: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await operation()
    } catch {
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  const cancel = () => {
    if (mode.kind === 'import') {
      if (lifetime.current) delete lifetime.current.importId
      void api.discardCsv(target, mode.preview.id).catch(() => {})
    }
    setMode({ kind: 'manage' })
    setError(null)
  }

  const save = (event: FormEvent, draft: BrowserCredentialInput) => {
    event.preventDefault()
    if (busy) return
    const url = parsePreviewAddress(draft.origin)
    if (!url) {
      setError(t('请输入有效的 HTTP(S) 地址或端口。'))
      return
    }
    void run(async () => {
      setAccounts(await api.save(target, { ...draft, origin: url.origin }))
      setMode({ kind: 'manage' })
    }, t('无法保存网站账号。请检查账号是否重复及系统密码存储是否可用。'))
  }

  const fill = (id: string) => {
    if (!owner || busy) return
    void run(async () => {
      if (!await api.fill(owner, id)) throw new Error()
      onClose()
    }, t('无法填充账号。请打开该网站的登录表单后重试。'))
  }

  const previewCsv = () => {
    const current = lifetime.current
    if (!current) return
    void run(async () => {
      const preview = await api.previewCsv(target)
      if (!preview) return
      if (!current.active) {
        await api.discardCsv(target, preview.id).catch(() => {})
        return
      }
      current.importId = preview.id
      setMode({ kind: 'import', preview, selected: new Set(), replace: false })
    }, t('无法读取密码 CSV。请检查文件格式、大小及系统密码存储。'))
  }

  const commitCsv = (selection: Extract<Mode, { kind: 'import' }>) => {
    void run(async () => {
      const { accounts, added, updated, skipped } = await api.importCsv(target, selection.preview.id, [...selection.selected], selection.replace)
      if (lifetime.current) delete lifetime.current.importId
      setAccounts(accounts)
      setMode({ kind: 'manage' })
      setNotice(t('已添加 {added} 个，更新 {updated} 个，跳过 {skipped} 个。', { added, updated, skipped }))
    }, t('无法导入网站账号。请重试或重新选择 CSV 文件。'))
  }

  const remove = (ids: string[]) => {
    void run(async () => {
      setAccounts(await api.remove(target, ids))
      setSelected((selection) => withSelection(selection, ids, false))
      setMode({ kind: 'manage' })
      setNotice(t('已删除 {count} 个网站账号。', { count: ids.length }))
    }, t('无法删除网站账号。'))
  }

  const edit = (draft: BrowserCredentialInput) => {
    setError(null)
    setNotice(null)
    setMode({ kind: 'edit', draft })
  }
  const confirmRemove = (ids: string[]) => {
    setError(null)
    setNotice(null)
    setMode({ kind: 'delete', ids })
  }
  const back = <button type="button" className="qn-button-subtle" disabled={busy} onClick={cancel}>{t('取消')}</button>

  let title = t('网站账号与密码')
  let body: ReactNode
  let footer: ReactNode
  if (mode.kind === 'edit') {
    const { draft } = mode
    const patch = (changes: Partial<BrowserCredentialInput>) => setMode({ kind: 'edit', draft: { ...draft, ...changes } })
    body = <form id="qn-browser-account-editor" className="space-y-3" onSubmit={(event) => save(event, draft)}>
      <label className="block space-y-1 text-qn-text">
        <span>{t('网站地址')}</span>
        <input autoFocus className={FIELD_CLASS} value={draft.origin} required maxLength={4096} disabled={busy}
          onChange={(event) => patch({ origin: event.target.value })} />
      </label>
      <label className="block space-y-1 text-qn-text">
        <span>{t('账号')}</span>
        <input className={FIELD_CLASS} value={draft.username} maxLength={512} disabled={busy} autoComplete="off"
          onChange={(event) => patch({ username: event.target.value })} />
      </label>
      <label className="block space-y-1 text-qn-text">
        <span>{t('密码')}</span>
        <input type="password" className={FIELD_CLASS} value={draft.password} maxLength={4096} disabled={busy}
          required={!draft.id} autoComplete="new-password" placeholder={draft.id ? t('留空保留原密码') : undefined}
          onChange={(event) => patch({ password: event.target.value })} />
      </label>
    </form>
    footer = <>{back}<button type="submit" className="qn-button" form="qn-browser-account-editor" disabled={busy}>{t('保存')}</button></>
  } else if (mode.kind === 'import') {
    title = t('导入密码 CSV')
    body = <>
      {mode.preview.entries.length ? <AccountList key="import" accounts={mode.preview.entries} selected={mode.selected} disabled={busy}
        onSelect={(ids, checked) => setMode({ ...mode, selected: withSelection(mode.selected, ids, checked) })} /> :
        <p className="text-qn-muted">{t('CSV 中没有可导入的网站账号。')}</p>}
      {!!mode.preview.ignored && <p className="mt-2 text-qn-muted">{t('CSV 中有 {count} 条无效或重复记录。', { count: mode.preview.ignored })}</p>}
      {!!mode.preview.entries.length && <div className="mt-3">
        <Checkbox checked={mode.replace} disabled={busy}
          onChange={(replace) => setMode({ ...mode, replace })}>{t('更新已存在账号的密码')}</Checkbox>
      </div>}
    </>
    footer = <>{back}<button type="button" className="qn-button" disabled={busy || !mode.selected.size}
      onClick={() => commitCsv(mode)}>{t('导入所选账号')}</button></>
  } else if (mode.kind === 'delete') {
    title = t('删除网站账号')
    body = <p>{t('确定删除 {count} 个已保存的网站账号？', { count: mode.ids.length })}</p>
    footer = <>{back}<button type="button"
      className="qn-button qn-button-danger"
      disabled={busy} onClick={() => remove(mode.ids)}>{t('确认删除')}</button></>
  } else {
    body = accounts.length ? <AccountList key="manage" accounts={accounts} selected={selected} disabled={busy}
      onSelect={(ids, checked) => setSelected((before) => withSelection(before, ids, checked))}
      actions={(account) => <>
        {owner && account.origin === currentOrigin && <IconButton size="sm" label={t('填充账号 {account}', { account: accountLabel(account) })}
          disabled={busy} onClick={() => fill(account.id)}><KeyRound size={14} /></IconButton>}
        <IconButton size="sm" label={t('编辑账号 {account}', { account: accountLabel(account) })} disabled={busy}
          onClick={() => edit({ ...account, password: '' })}><Pencil size={14} /></IconButton>
        <IconButton size="sm" label={t('删除账号 {account}', { account: accountLabel(account) })} danger disabled={busy}
          onClick={() => confirmRemove([account.id])}><Trash2 size={14} /></IconButton>
      </>} /> : busy ? <Spinner label={t('正在加载…')} /> : <p className="py-2 text-qn-muted">{t('暂无已保存的网站账号。')}</p>
    footer = <>
      <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5 text-start text-qn-danger" disabled={busy || !selected.size}
        onClick={() => confirmRemove([...selected])}>
        <Trash2 size={14} className="shrink-0" aria-hidden />{t('删除所选账号')}
      </button>
      <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5 text-start" disabled={busy}
        onClick={() => edit({ origin: currentOrigin ?? '', username: '', password: '' })}>
        <Plus size={14} className="shrink-0" aria-hidden />{t('添加网站账号')}
      </button>
      <button type="button" className="qn-button inline-flex items-center gap-1.5 text-start" disabled={busy} onClick={previewCsv}>
        <FileUp size={14} className="shrink-0" aria-hidden />{t('导入密码 CSV')}
      </button>
    </>
  }

  return <Modal title={title} width="max-w-xl" onClose={busy ? undefined : onClose}
    onCloseAutoFocus={(event) => { event.preventDefault(); trigger.current?.focus() }}
    footer={<div className="flex flex-wrap justify-end gap-2">{footer}</div>}>
    {error && <ErrorNote message={error} variant="inline" onClose={() => setError(null)} />}
    {notice && <p role="status" className="mb-2 text-qn-text">{notice}</p>}
    {body}
  </Modal>
}
