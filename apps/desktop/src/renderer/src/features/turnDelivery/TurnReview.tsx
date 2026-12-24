import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ChevronDown, ChevronUp, ChevronRight, Columns2, FileText, Rows3 } from 'lucide-react'
import { countDiffLines, isAbsolutePath, t } from '@qn/codex-client'
import { ChangedPath, ChangeKindBadge, PATCH_ROWS, PatchView, type PatchLayout } from '../../components/PatchView'
import { ErrorNote, IconButton, Spinner } from '../../components/ui'
import { cn } from '../../lib/cn'
import { DiffAnnotator, type BeginAnnotation } from '../files/DiffAnnotator'
import { DIFF_TEXT_CLASS } from '../files/DiffView'
import { errorMessage } from '../files/filesModel'
import { LineStats } from '../git/LineStats'
import { openFile, type ReviewFile } from '../workspace/openers'
import { serverCall } from '../workspace/serverCall'

type HeadDiff = { diff: string; truncated?: boolean } | { error: string }
/** 一个文件最终显示的内容。recorded 为 false 时是与 HEAD 的差异。 */
type Shown = { diff?: string; recorded: boolean; error?: string; truncated?: boolean }

/** 同时读取的文件数，避免一次占满 SSH 通道。 */
const HEAD_REQUESTS = 4
/** 面板达到这个宽度时默认并排。 */
const SIDE_MIN_WIDTH = 900

type Place = { path: string; offset: number }
/** 从审阅里打开文件再切回来会重新挂载，按打开请求记下离开时的位置和布局，只留最近几次。 */
const places = new Map<string, { place: Place; picked?: PatchLayout }>()
const MAX_PLACES = 8

/** 命令直接写入的文件没有逐次记录，读取它们与 HEAD 的差异。 */
function useHeadDiffs(targetId: string, cwd: string, files: readonly ReviewFile[], revision: number): ReadonlyMap<string, HeadDiff> {
  const [diffs, setDiffs] = useState<ReadonlyMap<string, HeadDiff>>(new Map())
  // 记下发起读取时的改动次数，命令再次写入同一文件后要重新读取。
  const requested = useRef({ revision, changes: new Map<string, number>() })
  const key = files.map(({ path, changes }) => `${path}\0${changes}`).join('\0')
  useEffect(() => {
    if (requested.current.revision !== revision) requested.current = { revision, changes: new Map() }
    const current = requested.current
    const queue = files.filter(({ path, changes = 0 }) => current.changes.get(path) !== changes)
    for (const { path, changes = 0 } of queue) current.changes.set(path, changes)
    const next = async (): Promise<void> => {
      const file = queue.shift()
      if (!file || requested.current !== current) return
      const { path, changes = 0 } = file
      const result: HeadDiff = await serverCall(targetId, 'git.diff', { cwd, path, fromHead: true })
        .then(({ diff, truncated }) => ({ diff, truncated }), (error: unknown) => ({ error: errorMessage(error, t('读取差异失败')) }))
      if (requested.current !== current) return
      // 更早发起的读取可能后返回，不能盖掉新的结果。
      if (current.changes.get(path) === changes) setDiffs((previous) => new Map(previous).set(path, result))
      return next()
    }
    for (let index = 0; index < HEAD_REQUESTS; index++) void next()
    // key 覆盖文件列表的变化，数组本身每次渲染都是新的。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId, cwd, key, revision])
  // 卸载后不再继续排队的请求。
  useEffect(() => () => { requested.current = { revision: -1, changes: new Map() } }, [])
  return diffs
}

/**
 * 滚动到附近才渲染正文，文件很多时打开和切换布局都不卡。
 * 差异读到之前各文件只有一行高，几十个文件会同时落在附近，所以等 ready 后再判断。
 */
function useNear(target: RefObject<HTMLElement | null>, root: RefObject<HTMLElement | null>, ready: boolean): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (near || !ready || !target.current) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true)
    }, { root: root.current, rootMargin: '800px 0px' })
    observer.observe(target.current)
    return () => observer.disconnect()
  }, [near, ready, target, root])
  return near
}

function ReviewSection({ file, shown, root, layout, targetId, cwd, referencePath, beginAnnotation }: {
  file: ReviewFile
  shown: Shown
  root: RefObject<HTMLElement | null>
  layout: PatchLayout
  targetId: string
  cwd: string
  referencePath?: string
  beginAnnotation?: BeginAnnotation
}) {
  const section = useRef<HTMLElement>(null)
  const [open, setOpen] = useState(true)
  // 命令又改了有完整记录的文件时，读到新差异之前先留着原来的内容，正在写的批注也不会关掉。
  const [kept, setKept] = useState(shown)
  const loaded = shown.diff !== undefined || !!shown.error
  if (loaded && kept !== shown) setKept(shown)
  const { diff, recorded, error, truncated } = loaded ? shown : kept
  const near = useNear(section, root, diff !== undefined)
  const { added, removed } = useMemo(() => countDiffLines(diff), [diff])
  const numbered = !recorded || !!file.numbered
  const rows = diff ? Math.min(diff.split('\n').length, PATCH_ROWS) : 0
  return (
    <section ref={section} data-review-file={file.path} aria-label={file.path} className="border-b border-qn-border">
      <div className="sticky top-0 z-10 flex h-8 items-center gap-1.5 bg-qn-panel px-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} data-qn-tip={file.path}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-start text-ui-sm">
          <ChevronRight size={13} aria-hidden className={cn('shrink-0 text-qn-muted transition-transform', open && 'rotate-90')} />
          <ChangedPath path={file.path} cwd={cwd} />
        </button>
        <ChangeKindBadge kind={file.kind} />
        {!recorded && <span className="shrink-0 text-ui-xs text-qn-muted"
          data-qn-tip={t('缺少完整改动记录，可能包含本次对话之前未提交的内容')}>{t('与 HEAD 对比')}</span>}
        <LineStats added={added} removed={removed} />
        {file.kind !== 'delete' && isAbsolutePath(file.path) && <IconButton size="sm" label={t('打开文件')} onClick={() => openFile({ targetId, path: file.path })}>
          <FileText size={13} />
        </IconButton>}
      </div>
      {open && <>
        {error && <div className="p-2"><ErrorNote message={error} /></div>}
        {truncated && <div className="px-3 py-1 text-ui-sm text-qn-muted">{t('diff 内容已截断')}</div>}
        {diff === undefined ? !error && <div className="px-3 py-2"><Spinner label={t('读取差异…')} /></div>
          : diff.trim() ? <DiffAnnotator diff={diff} referencePath={referencePath} numbered={numbered} beginAnnotation={beginAnnotation}
            className={DIFF_TEXT_CLASS}>
            {near ? <PatchView diff={diff} path={file.path} layout={layout} wrap numbered={numbered} />
              : <div style={{ height: `${rows * 1.6}em` }} />}
          </DiffAnnotator>
            : !error && <p className="px-3 py-2 text-ui-sm text-qn-muted">{t('与 HEAD 相比没有改动')}</p>}
      </>}
    </section>
  )
}

/** 连续查看对话的全部改动：上一个、下一个文件，可切并排，逐行批注。 */
export function TurnReview({ targetId, cwd, files, revision, focusPath, focusRequest, referencePathOf, beginAnnotation, annotationScopeKey }: {
  targetId: string
  cwd: string
  files: readonly ReviewFile[]
  /** 变化时重新读取与 HEAD 的差异。 */
  revision: number
  focusPath?: string
  /** 每次从外部打开都不同，重复打开同一文件也会重新定位。 */
  focusRequest?: string
  referencePathOf?: (path: string) => string | undefined
  beginAnnotation?: BeginAnnotation
  annotationScopeKey?: string
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // 跳转到的位置。读完差异、渲染正文或换布局都会改变高度，用户自己滚动之前让它停住不动。
  const pinned = useRef<Place>(undefined)
  const [picked, setPicked] = useState(() => places.get(focusRequest ?? '')?.picked)
  const [wide, setWide] = useState(false)
  const [current, setCurrent] = useState(0)
  const layout = picked ?? (wide ? 'side' : 'unified')
  const heads = useHeadDiffs(targetId, cwd, files.filter((file) => file.diff === undefined), revision)
  const shown = useMemo(() => files.map((file): Shown => {
    if (file.diff !== undefined) return { diff: file.diff, recorded: true }
    const head = heads.get(file.path)
    if (!head) return { recorded: false }
    if ('diff' in head) return { diff: head.diff, recorded: false, truncated: head.truncated }
    return file.partialDiff
      ? { diff: file.partialDiff, recorded: true, error: t('{reason}，只显示记录到的部分改动', { reason: head.error }) }
      : { recorded: false, error: head.error }
  }), [files, heads])
  const total = useMemo(() => shown.reduce((sum, { diff }) => {
    const { added, removed } = countDiffLines(diff)
    return { added: sum.added + added, removed: sum.removed + removed }
  }, { added: 0, removed: 0 }), [shown])
  const pending = shown.filter(({ diff }) => diff === undefined).length

  const sections = () => [...scroller.current?.querySelectorAll<HTMLElement>('[data-review-file]') ?? []]
  const align = () => {
    const place = pinned.current
    const all = sections()
    const index = all.findIndex(({ dataset }) => dataset.reviewFile === place?.path)
    if (!place || index < 0 || !scroller.current) return
    scroller.current.scrollTop = all[index]!.offsetTop + place.offset
    setCurrent(index)
  }
  const go = (index: number) => {
    const path = files[index]?.path
    pinned.current = path === undefined ? undefined : { path, offset: 0 }
    align()
  }
  const unpin = () => { pinned.current = undefined }
  // 文件可能在查看期间减少。
  const position = Math.min(current, files.length - 1)
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    const measure = () => setWide(element.clientWidth >= SIDE_MIN_WIDTH)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      measure()
      align()
    })
    observer.observe(element)
    if (content.current) observer.observe(content.current)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const left = places.get(focusRequest ?? '')?.place
    if (left && files.some(({ path }) => path === left.path)) {
      pinned.current = left
      align()
    } else go(Math.max(0, files.findIndex(({ path }) => path === focusPath)))
    // 只在打开请求变化时定位，文件列表更新不打断阅读。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest])
  const leave = useEffectEvent(() => {
    const { scrollTop = 0 } = scroller.current ?? {}
    const section = sections().findLast(({ offsetTop }) => offsetTop <= scrollTop)
    const path = section?.dataset.reviewFile
    const place = pinned.current ?? (section && path !== undefined ? { path, offset: scrollTop - section.offsetTop } : undefined)
    if (!focusRequest || !place) return
    places.delete(focusRequest)
    places.set(focusRequest, { place, picked })
    if (places.size > MAX_PLACES) places.delete(places.keys().next().value!)
  })
  useLayoutEffect(() => () => leave(), [])

  const layoutButton = (value: PatchLayout, label: string, Icon: typeof Columns2) => (
    <button type="button" aria-pressed={layout === value} onClick={() => setPicked(value)}
      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs text-qn-muted hover:bg-qn-hover aria-pressed:bg-qn-active aria-pressed:text-qn-text">
      <Icon size={12} aria-hidden />{label}
    </button>
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-qn-border px-2">
        <IconButton size="sm" label={t('上一个文件')} disabled={position <= 0} onClick={() => go(position - 1)}><ChevronUp size={14} /></IconButton>
        <span className="text-ui-xs text-qn-muted tabular-nums">{position + 1}/{files.length}</span>
        <IconButton size="sm" label={t('下一个文件')} disabled={position >= files.length - 1} onClick={() => go(position + 1)}><ChevronDown size={14} /></IconButton>
        <LineStats added={total.added} removed={total.removed} className="ml-1"
          tip={pending ? t('还有 {count} 个文件没有统计', { count: pending }) : undefined} />
        <span className="flex-1" />
        {layoutButton('side', t('并排'), Columns2)}
        {layoutButton('unified', t('统一'), Rows3)}
      </div>
      <div ref={scroller} className="qn-scroll relative min-h-0 flex-1 overflow-y-auto" onWheel={unpin} onPointerDown={unpin} onKeyDown={unpin} onScroll={({ currentTarget }) => {
        const { scrollTop, clientHeight, scrollHeight } = currentTarget
        const index = sections().findLastIndex((section) => section.offsetTop <= scrollTop + 8)
        // 最后几个文件可能滚不到顶部，停在底部时保留点击选中的位置。
        const bottom = scrollTop + clientHeight >= scrollHeight - 1
        if (index >= 0) setCurrent((value) => bottom ? Math.max(value, index) : index)
      }}>
        <div ref={content}>
          {files.map((file, index) => (
            <ReviewSection key={`${file.path}\0${annotationScopeKey ?? ''}`} file={file} shown={shown[index]!} root={scroller} layout={layout}
              targetId={targetId} cwd={cwd} referencePath={referencePathOf?.(file.path)} beginAnnotation={beginAnnotation} />
          ))}
        </div>
      </div>
    </div>
  )
}
