import { memo, useCallback, useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react'
import { ChevronRight } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../../lib/cn'
import { loadedLabel } from './filesModel'
import { JSON_BATCH, JsonParseError, jsonRows, jsonStringValue, parseJsonLines, parseJsonTree, type JsonNode, type JsonRow } from './jsonTree'
import { inlineText, PartialFileBar, tipWhenClipped } from './PreviewParts'

export type JsonFormat = 'json' | 'lines'

/** 与源码编辑器使用同一组语法色。 */
const valueColor = {
  string: 'text-(--qn-syn-string)',
  number: 'text-(--qn-syn-constant)',
  boolean: 'text-(--qn-syn-keyword)',
  null: 'text-(--qn-syn-keyword)',
  invalid: 'text-qn-muted',
}

function parse(content: string, format: JsonFormat, truncated: boolean): { root: JsonNode } | { message: string } {
  if (!content.trim()) return { message: t('文件是空的') }
  if (truncated && format === 'json') return { message: t('文件尚未完整加载，全部加载后才能显示树形视图') }
  try {
    return { root: format === 'lines' ? parseJsonLines(content, truncated) : parseJsonTree(content) }
  } catch (error) {
    if (!(error instanceof JsonParseError)) throw error
    const { line, column, reason } = error
    if (reason === 'comment') return { message: t('第 {line} 行有注释，树形视图只支持标准 JSON', { line }) }
    if (reason === 'depth') return { message: t('嵌套层数过多，无法显示树形视图') }
    return { message: t('第 {line} 行第 {column} 列不是有效的 JSON，无法显示树形视图', { line, column }) }
  }
}

const TreeRow = memo(function TreeRow({ row, id, active, onActivate }: {
  row: JsonRow
  id: string
  active: boolean
  onActivate: (row: JsonRow) => void
}) {
  let body
  if (row.kind === 'more') {
    body = <span className="text-qn-accent">{t('还有 {count} 项，继续显示', { count: row.remaining })}</span>
  } else {
    const { node, label } = row
    const full = 'entries' in node ? '' : node.kind === 'string' ? jsonStringValue(node.text) : node.text
    body = <>
      {label !== null && (
        <span className={cn('max-w-64 shrink-0 truncate', row.indexed && 'text-qn-muted')}
          onPointerOver={(event) => tipWhenClipped(event.currentTarget, label)}>{inlineText(label)}</span>
      )}
      {'entries' in node ? (
        <span className="shrink-0 text-qn-muted">
          {node.kind === 'object' ? '{ }' : '[ ]'} {t('{count} 项', { count: node.entries.length })}
        </span>
      ) : <>
        {node.kind === 'invalid' && <span className="shrink-0 text-qn-danger">{t('不是有效的 JSON')}</span>}
        <span className={cn('min-w-32 flex-1 truncate', valueColor[node.kind])}
          onPointerOver={(event) => tipWhenClipped(event.currentTarget, full)}>
          {inlineText(node.kind === 'string' && node.text.includes('\\') ? JSON.stringify(full) : node.text)}
        </span>
      </>}
    </>
  }
  return (
    <div id={id} role="treeitem" aria-level={row.depth + 1} aria-selected={active}
      aria-expanded={row.kind === 'node' ? row.expanded : undefined}
      style={{ paddingLeft: 8 + row.depth * 16 }}
      className={cn('flex items-center gap-2 py-px pr-3 hover:bg-qn-hover', active && 'group-focus/tree:bg-qn-active')}
      onClick={() => onActivate(row)}>
      <span className="flex w-3.5 shrink-0 justify-center text-qn-muted" aria-hidden>
        {row.kind === 'node' && row.expanded !== undefined &&
          <ChevronRight size={14} className={cn(row.expanded && 'rotate-90')} />}
      </span>
      {body}
    </div>
  )
})

function JsonTree({ root }: { root: JsonNode }) {
  const treeId = useId()
  const [expanded, setExpanded] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [shown, setShown] = useState<ReadonlyMap<string, number>>(new Map())
  const [activeId, setActiveId] = useState('0')
  const rows = useMemo(() => jsonRows(root, expanded, shown), [root, expanded, shown])
  // 编辑或折叠后原来的行可能已经不在，回到首行。
  const activeIndex = Math.max(0, rows.findIndex((row) => row.id === activeId))
  const rowId = (row: JsonRow) => `${treeId}-${row.id}`
  const activeRowId = rowId(rows[activeIndex]!)

  const toggle = useCallback((row: JsonRow) => {
    if (row.kind === 'more') {
      const parent = row.parent!
      setShown((value) => new Map(value).set(parent, row.shown + JSON_BATCH))
      // 新显示的第一项占据原按钮的位置，键盘可以接着往下走。
      setActiveId(`${parent}/${row.shown}`)
    } else if (row.expanded !== undefined) {
      setExpanded((value) => new Map(value).set(row.id, !row.expanded))
    }
  }, [])
  const activate = useCallback((row: JsonRow) => {
    setActiveId(row.id)
    toggle(row)
  }, [toggle])

  useEffect(() => {
    if (activeId !== '0') document.getElementById(activeRowId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, activeRowId])

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const row = rows[activeIndex]!
    const open = row.kind === 'node' ? row.expanded : undefined
    const go = (index: number) => setActiveId(rows[Math.min(Math.max(index, 0), rows.length - 1)]!.id)
    switch (event.key) {
      case 'ArrowDown': go(activeIndex + 1); break
      case 'ArrowUp': go(activeIndex - 1); break
      case 'Home': go(0); break
      case 'End': go(rows.length - 1); break
      case 'ArrowRight':
        if (open === false) toggle(row)
        else if (open) go(activeIndex + 1)
        break
      case 'ArrowLeft':
        if (open) toggle(row)
        else if (row.parent !== null) setActiveId(row.parent)
        break
      case 'Enter':
      case ' ': toggle(row); break
      default: return
    }
    event.preventDefault()
  }

  return (
    <div role="tree" tabIndex={0} aria-label={t('JSON 树形视图')} aria-activedescendant={activeRowId} onKeyDown={onKeyDown}
      className="group/tree qn-scroll min-h-0 flex-1 overflow-auto bg-qn-code py-2 [font-family:var(--qn-editor-font-family,var(--font-mono))] text-[length:var(--qn-editor-font-size,13px)] leading-[1.6] text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover">
      {rows.map((row, index) =>
        <TreeRow key={row.id} row={row} id={rowId(row)} active={index === activeIndex} onActivate={activate} />)}
    </div>
  )
}

/** JSON 树形视图，内容取编辑器当前文本。无法解析时说明原因并可回到源码。 */
export function JsonPreview({ content, format, truncated, loadedBytes, busy, onLoadMore, onViewSource }: {
  content: string
  format: JsonFormat
  truncated: boolean
  loadedBytes: number
  busy?: boolean
  onLoadMore: () => void
  onViewSource: () => void
}) {
  const result = useMemo(() => parse(content, format, truncated), [content, format, truncated])
  return <>
    {'root' in result ? <JsonTree root={result.root} /> : (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-ui text-qn-muted">
        <span role="status">{result.message}</span>
        <button type="button" className="qn-button-subtle min-h-8 px-3 text-ui" onClick={onViewSource}>{t('查看源码')}</button>
      </div>
    )}
    {truncated && <PartialFileBar busy={busy} onLoadMore={onLoadMore}
      label={format === 'lines' ? t('{label}，树形视图只包含已加载的内容', { label: loadedLabel(loadedBytes) }) : loadedLabel(loadedBytes)} />}
  </>
}
