import { t, translateMessage } from '@qn/codex-client'
import { FileText } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { suggestFiles, type ProjectFile } from '../projectApi'
import { friendlyError } from '../state'
import type { Project } from '../types'

/** 主聊和终端聊天共享项目搜索，插入格式由各自的输入框决定。 */
export function useFileSuggestions(
  project: Project | undefined, query: string | undefined, select: (path: string) => void, dismiss: () => void,
  desktopId?: string,
) {
  const list = useRef<HTMLDivElement>(null)
  const [files, setFiles] = useState<ProjectFile[]>([])
  const [active, setActive] = useState(0)
  const [status, setStatus] = useState<string | null>(null)

  useEffect(() => {
    if (!project || query === undefined) return
    const request = new AbortController()
    setFiles([])
    setActive(0)
    setStatus(null)
    const timer = setTimeout(() => {
      void suggestFiles(project, query, request.signal, desktopId).then((entries) => {
        if (request.signal.aborted) return
        setFiles(entries)
        setStatus(entries.length === 0 ? t('没有匹配的文件') : '')
      }, (error: unknown) => {
        if (!request.signal.aborted) setStatus(friendlyError(error, t('查找文件失败')))
      })
    }, 180)
    return () => { request.abort(); clearTimeout(timer) }
  }, [project, query, desktopId])

  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  function choose() {
    const file = files[active] ?? files[0]
    if (query === undefined) return false
    // 候选尚未返回时阻止回车误发半截文件名。
    if (!file) return status === null
    select(file.path)
    return true
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (query === undefined) return false
    if (event.key === 'Escape') {
      dismiss()
    } else if (files.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index + delta + files.length) % files.length)
    } else if ((files.length || status === null) && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
      if (!event.repeat) choose()
    } else return false
    event.preventDefault()
    return true
  }

  const menu = query !== undefined && (
    <div ref={list} className="qn-popover mb-2 max-h-[min(12rem,28dvh)] overflow-y-auto">
      {status !== '' && <div className="px-3 py-2 text-xs text-qn-muted" role="status">
        {status === null ? t('正在查找文件…') : translateMessage(status)}
      </div>}
      {files.map((file, index) => (
        <button key={file.path} type="button" aria-current={index === active}
          className={`qn-row qn-popover-row text-sm${index === active ? ' bg-qn-accent/10' : ''}`}
          onPointerDown={(event) => event.preventDefault()} onClick={() => select(file.path)}>
          <FileText size={15} className="shrink-0 text-qn-muted" aria-hidden /><span className="min-w-0 truncate" title={file.path}>{file.path}</span>
        </button>
      ))}
    </div>
  )

  return { menu, onKeyDown, choose }
}
