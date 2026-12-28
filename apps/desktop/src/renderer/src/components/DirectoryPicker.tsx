import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronLeft, ChevronRight, Folder, FolderPlus, HardDrive, Pencil } from 'lucide-react'
import { defaultBrowsePath, t, translateMessage } from '@qn/codex-client'
import { describeWorkspaceError, detectPathStyle, joinPath, validateEntryName } from '../features/explorer/treeModel'
import { serverCall } from '../features/workspace/serverCall'
import { BackendCallError, call } from '../lib/backend'
import {
  canGoBack,
  canGoForward,
  currentPath,
  goBack,
  goForward,
  goUp,
  initHistory,
  navigateTo,
  normalizePath,
  parseFsList,
  type FsEntry,
  type PathHistory,
} from '../lib/directory'
import { friendlyError } from '../lib/errors'
import { SearchField } from './SearchField'
import { Checkbox, EmptyState, ErrorNote, IconButton, Modal, Spinner } from './ui'

type DirectoryDraft = { name: string; original?: string }

// 文件写入接口要求已加载的路径含盘符、UNC 根或 POSIX 根。
const absolutePath = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/
const driveRelativePath = /^([A-Za-z]):(?![\\/])/

async function readHome(targetId: string): Promise<{ path: string; drives: string[] }> {
  const home = await call('server.req', { targetId, method: 'fs.home', params: {} }) as
    { path?: unknown; drives?: unknown } | null
  return {
    path: typeof home?.path === 'string' ? home.path : '',
    drives: Array.isArray(home?.drives) ? home.drives.filter((drive) => typeof drive === 'string') : [],
  }
}

function describeDirectoryReadError(error: unknown): string {
  // 目标服务会把部分文件系统错误包装成 internal，原始错误码保留在消息开头。
  const code = error instanceof BackendCallError && error.code !== 'internal'
    ? error.code
    : error instanceof Error ? /^([A-Z]+):/.exec(error.message)?.[1] : undefined
  switch (code) {
    case 'ENOENT':
    case 'not_found':
      return t('找不到该目录，请检查路径是否正确。')
    case 'ENOTDIR':
      return t('路径中包含文件，请检查各级目录。')
    case 'EACCES':
    case 'EPERM':
    case 'permission':
      return t('无法读取该目录，请检查访问权限。')
    default:
      return friendlyError(error, t('读取目录失败'))
  }
}

export function DirectoryPicker({
  targetId,
  title,
  initialPath,
  onClose,
  onCloseAutoFocus,
  onConfirm,
  onConfirmMany,
}: {
  targetId: string
  title?: string
  /** 从这个目录开始浏览。省略时使用 defaultBrowsePath 的起点。 */
  initialPath?: string
  onClose: () => void
  onCloseAutoFocus?: (event: Event) => void
  onConfirm: (path: string) => void
  /** 提供时目录行显示复选框，可跨目录勾选多个；只勾选一个时仍走 onConfirm。 */
  onConfirmMany?: (paths: string[]) => void
}) {
  const [history, setHistory] = useState<PathHistory>({ entries: [], index: -1 })
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [listedPath, setListedPath] = useState('')
  const [drives, setDrives] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState<DirectoryDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<readonly string[]>([])
  const searchInput = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  const loadDir = useCallback(
    async (path: string) => {
      setLoading(true)
      setListedPath('')
      setError(null)
      setSearch('')
      try {
        const result = await call('server.req', {
          targetId,
          method: 'fs.list',
          params: { path, dirsOnly: true },
        })
        const parsed = parseFsList(result)
        const actual = parsed.path || path
        setEntries(parsed.entries)
        setListedPath(actual)
        setHistory((value) => navigateTo(value, actual))
        setInput(actual)
        return true
      } catch (err) {
        setEntries([])
        setError(describeDirectoryReadError(err))
        return false
      } finally {
        setLoading(false)
      }
    },
    [targetId],
  )

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        let path = initialPath
        let homePath = ''
        if (path) {
          // 已有起点时盘符只用于切换，读取失败不影响浏览。
          void readHome(targetId).then((home) => {
            if (!cancelled) setDrives(home.drives)
          }, () => {})
        } else {
          const home = await readHome(targetId)
          if (cancelled) return
          setDrives(home.drives)
          homePath = home.path
          path = defaultBrowsePath(home)
        }
        setHistory(initHistory(path))
        setInput(path)
        if (path) {
          const loaded = await loadDir(path)
          // 默认起点不可读时退回主目录。
          if (!loaded && !cancelled && homePath && homePath !== path) {
            setHistory(initHistory(homePath))
            setInput(homePath)
            await loadDir(homePath)
          }
        } else {
          setLoading(false)
          setError(t('未取得主目录，请直接输入完整路径'))
        }
      } catch (err) {
        if (!cancelled) {
          setLoading(false)
          setError(t('{error}；可直接输入完整路径', { error: translateMessage(friendlyError(err, t('获取主目录失败'))) }))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [targetId, initialPath, loadDir])

  const validateInputPath = (path: string) => {
    if (!path) {
      setError(t('请输入目录路径'))
      return null
    }
    const drive = driveRelativePath.exec(path)?.[1]
    if (drive) {
      setError(t('请在盘符后加斜杠，例如 {example}。', { example: `${drive.toUpperCase()}:\\code` }))
      return null
    }
    return path
  }

  const goTo = (raw: string) => {
    const path = validateInputPath(normalizePath(raw))
    if (!path) return
    setHistory((value) => navigateTo(value, path))
    setInput(path)
    void loadDir(path)
  }

  const confirmDirectory = () => {
    if (selected.length > 1 && onConfirmMany) {
      onConfirmMany([...selected])
      return
    }
    if (selected[0]) {
      onConfirm(selected[0])
      return
    }
    const path = validateInputPath(input.trim() || currentPath(history))
    if (path) onConfirm(path)
  }

  const move = (next: PathHistory) => {
    const path = currentPath(next)
    setHistory(next)
    setInput(path)
    if (path) void loadDir(path)
  }

  const enter = (name: string) => goTo(joinPath(listedPath, name))

  const startEdit = (original?: string) => {
    setError(null)
    setDraft({ name: original ?? '', original })
  }

  const saveDirectory = async () => {
    if (!draft || saving || !absolutePath.test(listedPath)) return
    const name = draft.name.trim()
    const { original } = draft
    if (original === draft.name || original === name) {
      setDraft(null)
      setError(null)
      return
    }

    // 名称只允许一个路径段；操作使用已加载的目录，避免误用地址栏尚未提交的路径。
    const problem = validateEntryName(name, detectPathStyle(listedPath))
    if (problem) {
      setError(problem)
      return
    }
    if (entries.some((entry) => entry.name === name)) {
      setError(t('同名文件或目录已存在'))
      return
    }

    const to = joinPath(listedPath, name)
    setSaving(true)
    setError(null)
    try {
      if (original !== undefined) {
        await serverCall(targetId, 'fs.rename', { from: joinPath(listedPath, original), to })
        // 改名后原路径（含其下已勾选的目录）失效，不再保留勾选。
        const from = joinPath(listedPath, original)
        setSelected((paths) => paths.filter((path) => path !== from && !(path.startsWith(from) && /[\\/]/.test(path.charAt(from.length)))))
        setDraft(null)
        await loadDir(listedPath)
      } else {
        await serverCall(targetId, 'fs.mkdir', { path: to, recursive: false })
        setDraft(null)
        await loadDir(to)
      }
    } catch (err) {
      setError(describeWorkspaceError(err, original === undefined ? t('新建目录失败') : t('重命名失败')))
    } finally {
      setSaving(false)
    }
  }

  const onPathKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      goTo(input)
    }
  }

  const updateSearch = (value: string) => {
    setSearch(value)
    if (list.current) list.current.scrollTop = 0
  }

  const searchTerm = search.trim().toLowerCase()
  const directories = entries.filter((entry) => {
    if (!searchTerm) return entry.kind === 'dir' || entry.kind === 'symlink'
    // 列表中的链接未区分目标类型，搜索只匹配已确认的子目录。
    return entry.kind === 'dir' && entry.name.toLowerCase().includes(searchTerm)
  })
  const navigationDisabled = loading || saving || draft !== null
  const canEdit = !navigationDisabled && absolutePath.test(listedPath)
  const renaming = draft?.original !== undefined

  return (
    <Modal
      title={title ?? t('选择项目目录')}
      width="max-w-2xl"
      onClose={saving ? undefined : onClose}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <div className="flex items-center justify-between gap-3">
          {selected.length > 0 ? (
            <div className="flex min-w-0 items-center gap-2 text-ui-sm text-qn-muted">
              <span role="status" className="truncate tabular-nums" data-qn-tip={selected.join('\n')}>
                {t('已选 {count} 项', { count: selected.length })}
              </span>
              <button className="qn-button-subtle shrink-0" type="button" disabled={saving} onClick={() => setSelected([])}>
                {t('清空勾选')}
              </button>
            </div>
          ) : (
            <span className="min-w-0 truncate font-mono text-ui-sm text-qn-muted">
              {currentPath(history) || input || t('（未选择）')}
            </span>
          )}
          <div className="flex shrink-0 gap-2">
            <button className="qn-button-subtle" type="button" disabled={saving} onClick={onClose}>
              {t('取消')}
            </button>
            <button
              className="qn-button"
              type="button"
              disabled={draft !== null || saving || (!selected.length && !input.trim() && !currentPath(history))}
              onClick={confirmDirectory}
            >
              {selected.length ? t('选择勾选的目录') : t('选择当前目录')}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex gap-2">
          <input
            className="qn-input min-w-0 flex-1 font-mono"
            value={input}
            disabled={navigationDisabled}
            placeholder={t('目录绝对路径，例如 /home/user/repo')}
            onChange={(event) => {
              setInput(event.target.value)
              setError(null)
            }}
            onKeyDown={onPathKeyDown}
          />
          <button
            className="qn-button-subtle shrink-0"
            type="button"
            disabled={navigationDisabled}
            onClick={() => goTo(input)}
          >
            {t('转到')}
          </button>
        </div>
        {drives.length > 1 && (
          <div role="group" aria-label={t('切换磁盘')} className="flex flex-wrap gap-1">
            {drives.map((drive) => {
              const active = currentPath(history).slice(0, 2).toLowerCase() === drive.slice(0, 2).toLowerCase()
              return (
                <button
                  key={drive}
                  type="button"
                  aria-current={active || undefined}
                  disabled={navigationDisabled}
                  className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-ui-sm ${
                    active ? 'bg-qn-accent/20' : 'hover:bg-qn-fg/5'
                  }`}
                  onClick={() => goTo(drive)}
                >
                  <HardDrive size={13} aria-hidden />
                  {drive.slice(0, 2)}
                </button>
              )
            })}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              label={t('后退')}
              disabled={navigationDisabled || !canGoBack(history)}
              onClick={() => move(goBack(history))}
            >
              <ChevronLeft size={15} />
            </IconButton>
            <IconButton
              label={t('前进')}
              disabled={navigationDisabled || !canGoForward(history)}
              onClick={() => move(goForward(history))}
            >
              <ChevronRight size={15} />
            </IconButton>
            <IconButton
              label={t('上级目录')}
              disabled={navigationDisabled || !currentPath(history)}
              onClick={() => move(goUp(history))}
            >
              <ArrowUp size={15} />
            </IconButton>
            {loading && <Spinner label={t('读取目录…')} />}
          </div>
          <SearchField
            boxed
            ref={searchInput}
            className="ml-auto grow basis-44 sm:max-w-64"
            role="searchbox"
            label={t('搜索当前目录的子目录')}
            placeholder={t('搜索子目录')}
            value={search}
            disabled={navigationDisabled || !listedPath}
            onChange={(event) => updateSearch(event.target.value)}
            onClear={search && !navigationDisabled ? () => {
              updateSearch('')
              searchInput.current?.focus()
            } : undefined}
          />
          <div className="ml-auto flex flex-wrap gap-2">
            <button
              className="qn-button-subtle inline-flex items-center gap-1.5"
              type="button"
              disabled={!canEdit}
              onClick={() => startEdit()}
            >
              <FolderPlus size={15} aria-hidden />
              {t('新建目录')}
            </button>
          </div>
        </div>
        {draft && (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void saveDirectory()
            }}
          >
            <input
              autoFocus
              aria-label={renaming ? t('新目录名称') : t('目录名称')}
              className="qn-input min-w-0 flex-1"
              value={draft.name}
              placeholder={t('输入目录名称')}
              disabled={saving}
              onFocus={(event) => event.target.select()}
              onChange={(event) => {
                setDraft({ ...draft, name: event.target.value })
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
              }}
            />
            <button className="qn-button-subtle shrink-0" type="submit" disabled={saving}>
              {saving ? t('保存中…') : renaming ? t('保存') : t('创建')}
            </button>
            <button
              className="qn-button-subtle shrink-0"
              type="button"
              disabled={saving}
              onClick={() => {
                setDraft(null)
                setError(null)
              }}
            >
              {renaming ? t('取消重命名') : t('取消新建')}
            </button>
          </form>
        )}
        <ErrorNote message={error} onClose={() => setError(null)} />
        <div ref={list} className="qn-scroll h-64 space-y-0.5 overflow-y-auto rounded-lg bg-qn-inset p-1">
          {directories.length === 0 && !loading && listedPath && (
            <EmptyState>{searchTerm ? t('没有匹配的子目录') : t('没有子目录，可返回上级或输入完整路径。')}</EmptyState>
          )}
          {directories.map((entry) => (
            <div key={entry.name} className="group flex items-center rounded-lg pr-1 hover:bg-qn-fg/5">
              {onConfirmMany && (
                <Checkbox
                  className="self-stretch pl-2 pr-1"
                  checked={selected.includes(joinPath(listedPath, entry.name))}
                  disabled={navigationDisabled}
                  onChange={(checked) => {
                    const path = joinPath(listedPath, entry.name)
                    setSelected((paths) => checked ? [...paths, path] : paths.filter((item) => item !== path))
                  }}
                >
                  <span className="sr-only">{t('勾选 {name}', { name: entry.name })}</span>
                </Checkbox>
              )}
              <button
                type="button"
                data-directory
                disabled={navigationDisabled}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-ui-sm"
                onClick={(event) => {
                  // 习惯双击时，第二下可能落在刚加载出的子目录上，忽略以免连进两级。
                  if (event.detail <= 1) enter(entry.name)
                }}
              >
                <Folder size={13} className="shrink-0 text-qn-warn" />
                <span className="truncate">{entry.name}</span>
                {entry.kind === 'symlink' && <span className="text-ui-xs text-qn-muted">{t('链接')}</span>}
              </button>
              <IconButton
                label={t('重命名 {name}', { name: entry.name })}
                size="sm"
                className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                disabled={!canEdit}
                onClick={() => startEdit(entry.name)}
              >
                <Pencil size={13} aria-hidden />
              </IconButton>
            </div>
          ))}
        </div>
        <p className="text-ui-sm text-qn-muted">
          {onConfirmMany
            ? t('单击名称进入目录，勾选可一次添加多个项目。也可直接在上方输入路径。')
            : t('单击进入目录，也可直接在上方输入路径。')}
        </p>
      </div>
    </Modal>
  )
}
