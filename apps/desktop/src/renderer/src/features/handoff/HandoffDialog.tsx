import { useEffect, useRef, useState } from 'react'
import { RadioGroup } from 'radix-ui'
import { t } from '@qn/codex-client'
import type { Project } from '../../../../shared/backendApi'
import { Checkbox, ErrorNote, Modal, Spinner } from '../../components/ui'
import { targetDisplayName } from '../../components/targetName'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'
import { useHandoff, type HandoffRequest } from './handoffStore'
import { findRelatedProjects, type RelatedProjects } from './relatedProjects'
import { runHandoff, type HandoffStep } from './runHandoff'

const stepLabel: Record<HandoffStep, () => string> = {
  read: () => t('正在读取对话记录…'),
  pack: () => t('正在打包代码…'),
  copy: () => t('正在传输代码…'),
  restore: () => t('正在创建独立工作区…'),
  upload: () => t('正在准备新对话…'),
}

export function HandoffHost() {
  const request = useHandoff((state) => state.request)
  return request && <HandoffDialog key={`${request.project.id}\n${request.threadId}`} request={request}
    onClose={() => useHandoff.setState({ request: null })} />
}

export function HandoffDialog({ request, onClose }: { request: HandoffRequest; onClose: () => void }) {
  const { project, title } = request
  const targets = useTargets((state) => state.targets)
  const [found, setFound] = useState<RelatedProjects | null>(null)
  const [selected, setSelected] = useState<Project | null>(null)
  const [withCode, setWithCode] = useState(true)
  const [progress, setProgress] = useState<{ step: HandoffStep; percent?: number } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const running = useRef<AbortController | null>(null)
  // 目标创建工作区后回包丢失时，同一目标重试沿用标识，不会多出一个工作区。
  const attempt = useRef<{ projectId: string; id: string } | null>(null)

  useEffect(() => {
    const lookup = new AbortController()
    void findRelatedProjects(project, lookup.signal).then((value) => {
      if (lookup.signal.aborted) return
      setFound(value)
      setSelected(value.related.find(({ ready }) => ready)?.project ?? null)
    }).catch((error: unknown) => {
      if (!lookup.signal.aborted) setProblem(friendlyError(error, t('读取其他主机的项目失败')))
    })
    return () => lookup.abort()
  }, [project])
  useEffect(() => () => running.current?.abort(), [])

  const related = found?.related.some((item) => item.project.id === selected?.id) ?? false
  const trusted = project.trusted && selected?.trusted === true
  const codeReason = !selected ? null : !related ? t('不是同一仓库，只迁移对话')
    : !trusted ? t('两边的项目都信任后才能迁移代码') : null
  const moveCode = withCode && !!selected && codeReason === null
  const cancellable = !progress || !['restore', 'upload'].includes(progress.step)

  const start = async () => {
    if (!selected || running.current) return
    const controller = running.current = new AbortController()
    if (attempt.current?.projectId !== selected.id) attempt.current = { projectId: selected.id, id: crypto.randomUUID() }
    setProblem(null)
    try {
      await runHandoff({
        id: attempt.current.id, request, dest: selected, withCode: moveCode, signal: controller.signal,
        onProgress: (step, percent) => setProgress({ step, percent }),
      })
      onClose()
    } catch (error) {
      if (controller.signal.aborted) return
      setProblem((error as { code?: unknown })?.code === 'method'
        ? t('目标服务版本过旧，请升级两边的主机后迁移代码') : friendlyError(error, t('迁移对话失败')))
    } finally {
      running.current = null
      setProgress(null)
    }
  }
  const close = () => {
    if (!cancellable) return
    running.current?.abort()
    onClose()
  }

  const row = (item: Project, disabled = false) => {
    const target = targets.find(({ id }) => id === item.targetId)
    const checked = selected?.id === item.id
    return (
      <RadioGroup.Item key={item.id} value={item.id} disabled={disabled || !!progress}
        className={cn('flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover disabled:opacity-55',
          checked && 'bg-qn-nav-selected')}>
        <span className={cn('flex size-4 shrink-0 items-center justify-center rounded-full border border-qn-outline', checked && 'border-qn-outline-hover')} aria-hidden>
          {checked && <span className="size-2 rounded-full bg-qn-accent" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui">{target ? targetDisplayName(target) : item.targetId} · {item.name}</span>
          <span className="block truncate font-mono text-ui-sm text-qn-muted">{item.path}</span>
        </span>
        {disabled && <span className="shrink-0 text-ui-sm text-qn-muted">{t('未连接')}</span>}
      </RadioGroup.Item>
    )
  }

  return (
    <Modal title={t('迁移到其他主机')} description={title} onClose={close} width="max-w-xl"
      footer={(
        <div className="flex items-center justify-end gap-2">
          {progress && (
            <span className="mr-auto" role="status">
              <Spinner label={`${stepLabel[progress.step]()}${progress.percent === undefined ? '' : ` ${progress.percent}%`}`} />
            </span>
          )}
          <button type="button" className="qn-button-subtle" disabled={!cancellable} onClick={close}>{t('取消')}</button>
          <button type="button" className="qn-button" disabled={!selected || !!progress} onClick={() => void start()}>{t('迁移')}</button>
        </div>
      )}>
      <div className="space-y-3">
        <p className="text-ui-sm text-qn-muted">{t('在目标主机新建对话，并附上完整记录供 Agent 接着做。原对话和原代码保持不变。')}</p>
        {!found && !problem && <Spinner label={t('正在查找其他主机上的项目…')} />}
        {found && (
          <RadioGroup.Root value={selected?.id ?? ''} aria-label={t('目标项目')} onValueChange={(id) => setSelected(
            [...found.related.map((item) => item.project), ...found.others].find((item) => item.id === id) ?? null)}
            className="qn-scroll max-h-72 space-y-1 overflow-y-auto">
            <p className="px-3 text-ui-sm text-qn-muted">{t('同一仓库')}</p>
            {found.related.map(({ project: item, ready }) => row(item, !ready))}
            {found.related.length === 0 && (
              <p className="px-3 py-1 text-ui-sm">{found.hasIdentity
                ? t('已连接的其他主机上没有这个仓库。先在目标主机克隆并添加为项目，就能连代码一起迁移。')
                : t('当前项目没有可识别的 Git 远端地址，只能迁移对话。')}</p>
            )}
            {found.others.length > 0 && <p className="px-3 pt-2 text-ui-sm text-qn-muted">{t('其他项目（只迁移对话）')}</p>}
            {found.others.map((item) => row(item))}
          </RadioGroup.Root>
        )}
        {selected && (
          <div className="space-y-1">
            <Checkbox checked={moveCode} disabled={codeReason !== null || !!progress} onChange={setWithCode}>{t('同时迁移代码')}</Checkbox>
            <p className="text-ui-sm text-qn-muted">{codeReason
              ?? t('未推送的提交和未提交的改动会放进目标主机新的独立工作区。被 Git 忽略的文件（如 .env）和子模块内的改动不会带走。')}</p>
          </div>
        )}
        {problem && <ErrorNote message={problem} />}
      </div>
    </Modal>
  )
}
