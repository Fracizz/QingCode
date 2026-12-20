import { memo, useMemo, useState } from 'react'
import { t } from '@qn/codex-client'
import { EmptyState } from '../../components/ui'
import { parseCsv } from './csv'
import { loadedLabel } from './filesModel'
import { inlineText, PartialFileBar, tipWhenClipped } from './PreviewParts'

const MAX_BATCH_ROWS = 200
const MIN_BATCH_ROWS = 10
/** 列很多时减少每批行数，控制一次挂载的单元格数量。 */
const BATCH_CELLS = 10_000
/** 默认就是表格视图，单行几十万列的文件若全部挂载会卡死窗口。 */
const MAX_COLUMNS = 1000
/** 距底部不到这段距离时接着显示下一批。 */
const LOAD_AHEAD_PX = 600

const cellClass = 'max-w-96 truncate whitespace-nowrap border-b border-r border-qn-border px-2.5 py-1 text-left'
const numberClass = 'sticky left-0 border-b border-r border-qn-border bg-qn-panel px-2 py-1 text-right font-normal tabular-nums text-qn-muted select-none'

const CsvRow = memo(function CsvRow({ row, number, columns }: { row: string[]; number: number; columns: number }) {
  return (
    <tr className="hover:bg-qn-hover">
      <th scope="row" className={numberClass}>{number}</th>
      {Array.from({ length: columns }, (_, index) => {
        const text = row[index] ?? ''
        return <td key={index} className={cellClass}
          onPointerOver={(event) => tipWhenClipped(event.currentTarget, text)}>{inlineText(text)}</td>
      })}
    </tr>
  )
})

/** CSV / TSV 表格：首行作表头，行号与文件中的记录序号一致，按批挂载。 */
export function CsvPreview({ content, delimiter, truncated, loadedBytes, busy, onLoadMore }: {
  content: string
  delimiter: ',' | '\t'
  truncated: boolean
  loadedBytes: number
  busy?: boolean
  onLoadMore: () => void
}) {
  const rows = useMemo(() => parseCsv(content, delimiter), [content, delimiter])
  const total = useMemo(() => rows.reduce((max, row) => Math.max(max, row.length), 0), [rows])
  const columns = Math.min(total, MAX_COLUMNS)
  const batch = Math.min(MAX_BATCH_ROWS, Math.max(MIN_BATCH_ROWS, Math.floor(BATCH_CELLS / Math.max(columns, 1))))
  const [limit, setLimit] = useState(batch)
  const header = rows[0]
  const remaining = rows.length - 1 - limit
  const showMore = () => setLimit(limit + batch)

  return <>
    {header ? (
      <div tabIndex={0} role="region" aria-label={t('表格')}
        className="qn-scroll min-h-0 flex-1 overflow-auto bg-qn-bg text-ui-sm text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover"
        onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
          if (remaining > 0 && scrollHeight - scrollTop - clientHeight < LOAD_AHEAD_PX) showMore()
        }}>
        <table className="border-separate border-spacing-0">
          <thead className="sticky top-0 z-10">
            <tr>
              <th scope="row" className={numberClass}>1</th>
              {Array.from({ length: columns }, (_, index) => {
                const text = header[index] ?? ''
                return <th key={index} scope="col" className={`${cellClass} bg-qn-panel font-semibold`}
                  onPointerOver={(event) => tipWhenClipped(event.currentTarget, text)}>{inlineText(text)}</th>
              })}
            </tr>
          </thead>
          <tbody>
            {rows.slice(1, limit + 1).map((row, index) =>
              <CsvRow key={index} row={row} number={index + 2} columns={columns} />)}
          </tbody>
        </table>
        {remaining > 0 && (
          <button type="button" className="qn-button-subtle sticky left-2 m-2 min-h-6 px-2 text-ui-sm" onClick={showMore}>
            {t('还有 {count} 行，继续显示', { count: remaining })}
          </button>
        )}
      </div>
    ) : <EmptyState className="min-h-0 flex-1">{t('文件是空的')}</EmptyState>}
    {total > columns && (
      <div className="shrink-0 border-t border-qn-border px-3 py-1.5 text-ui-sm text-qn-muted">
        {t('共 {count} 列，仅显示前 {limit} 列，其余请查看源码', { count: total, limit: MAX_COLUMNS })}
      </div>
    )}
    {truncated && <PartialFileBar busy={busy} onLoadMore={onLoadMore}
      label={t('{label}，表格只包含已加载的内容', { label: loadedLabel(loadedBytes) })} />}
  </>
}
