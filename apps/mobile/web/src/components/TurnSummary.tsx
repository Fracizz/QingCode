import { basename, isAbsolutePath, t } from '@qn/codex-client'
import { ChevronRight, FileDiff } from 'lucide-react'
import { useMemo } from 'react'
import { turnDelivery, type DeliveryView } from '../../../../desktop/src/renderer/src/features/turnDelivery/turnDeliveryModel'
import type { FileActions } from './MessageMarkdown'
import { CommandItem, diffStat, LazyDetails } from './MessageToolDetails'

function DiffCount({ added, removed }: { added: number; removed: number }) {
  return <span className="shrink-0 font-mono text-xs tabular-nums">
    <span className="text-qn-ok">+{added}</span> <span className="text-qn-danger">−{removed}</span>
  </span>
}

/** 最近一轮结束后的改动与验证结果，平时只占一行。规则与电脑版的对话概览卡片相同，但只统计这一轮。 */
export function TurnSummary({ view, actions }: { view: DeliveryView | undefined; actions: FileActions }) {
  const { files, checks } = useMemo(() => turnDelivery(view, actions.cwd), [view, actions.cwd])
  const finished = checks.filter((check) => check.status !== 'running')
  if (!files.length && !finished.length) return null
  const stats = files.map((file) => diffStat(file.diff))
  // 有文件缺少差异内容时，合计行数会偏小，只显示文件数。
  const total = files.length > 0 && stats.every((stat) => stat !== null)
    ? stats.reduce((sum, stat) => ({ added: sum.added + stat!.added, removed: sum.removed + stat!.removed }), { added: 0, removed: 0 }) : null
  const failed = finished.filter((check) => check.status === 'failed').length
  return (
    <LazyDetails className="qn-turn-summary -mt-2" summary={
      <summary>
        <FileDiff size={16} className="shrink-0 text-qn-muted" aria-hidden />
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate">{files.length === 1 ? t('改了 1 个文件')
            : files.length ? t('改了 {count} 个文件', { count: files.length }) : t('本轮验证')}</span>
          {total && <DiffCount {...total} />}
        </span>
        {finished.length > 0 && <span className={`shrink-0 ${failed ? 'text-qn-danger' : 'text-qn-ok'}`}>
          {failed ? t('{count} 项验证失败', { count: failed }) : t('验证通过')}
        </span>}
        <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
      </summary>
    }>
      <div className="qn-turn-summary-body qn-limit-body qn-scroll">
        {files.map(({ path, diff }, index) => {
          const name = basename(path) || path
          return <button key={path} type="button" className="qn-turn-summary-file" disabled={!isAbsolutePath(path)} title={path}
            aria-label={t('查看 {name} 的差异', { name })} onClick={() => actions.openDiff(path, diff)}>
            <span className="qn-mono min-w-0 flex-1 truncate" dir="auto">{name}</span>
            {stats[index] && <DiffCount {...stats[index]} />}
          </button>
        })}
        {finished.map(({ command, label }) => <CommandItem key={`${command.id}:${label}`} item={command} />)}
      </div>
    </LazyDetails>
  )
}
