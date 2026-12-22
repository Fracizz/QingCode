import { useEffect } from 'react'
import { ArrowRight, Check, FolderInput, FolderOpen, Server } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../../lib/cn'
import { useLegacy } from '../../store/legacy'
import { useProjectSources } from '../../store/projectSources'

/** 首次使用三步：选项目文件夹 → 准备 AI 助手 → 开始对话。文案面向没用过 Agent 的人，不用命令行和 SSH 术语开头。 */
export function FirstRunSteps({ current }: { current: 1 | 2 | 3 }) {
  const steps = [t('选项目文件夹'), t('准备 AI 助手'), t('开始对话')]
  return (
    <ol aria-label={t('首次使用步骤')} className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-ui-sm">
      {steps.map((label, index) => {
        const step = index + 1
        const done = step < current
        return (
          <li
            key={label}
            aria-current={step === current ? 'step' : undefined}
            className={cn('flex items-center gap-1.5', step === current ? 'font-medium text-qn-text' : 'text-qn-muted')}
          >
            {index > 0 && <span aria-hidden className="mr-0.5 h-px w-5 bg-qn-border" />}
            <span
              aria-hidden
              className={cn(
                'flex size-5 items-center justify-center rounded-full text-ui-xs',
                step === current ? 'bg-qn-brand text-qn-bg' : 'bg-qn-fg/[0.06] text-qn-muted',
              )}
            >
              {done ? <Check size={12} /> : step}
            </span>
            {label}
          </li>
        )
      })}
    </ol>
  )
}

export function FirstRunPane({ onLocal, onRemote, onImport, onDismiss }: {
  onLocal: () => void
  onRemote: () => void
  onImport: () => void
  onDismiss: () => void
}) {
  const foundLegacy = useLegacy((s) => s.defaultDetect?.found === true && !s.dismissed)
  const openLegacy = useLegacy((s) => s.open)
  const importable = useProjectSources((s) => s.scan?.projects.filter(({ added }) => !added).length ?? 0)
  useEffect(() => { void useProjectSources.getState().load() }, [])

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-2 pb-6 pt-5 text-center">
      <FirstRunSteps current={1} />
      <h1 className="mt-5 text-3xl font-semibold tracking-tight text-qn-text">{t('欢迎使用 QingCode Next')}</h1>
      <p className="mt-2 max-w-lg text-balance text-ui-lg text-qn-muted">{t('用平常说话的方式告诉 AI 想做什么，它会帮你看代码、改文件、运行命令。')}</p>
      <h2 className="mt-6 text-ui-lg font-medium text-qn-text">{t('先选一个项目文件夹，它在哪里？')}</h2>
      <div className="mt-3 grid w-full max-w-lg gap-2 text-left">
        <button
          type="button"
          className="group flex w-full items-center gap-3 rounded-xl bg-qn-card px-4 py-3 text-left forced-colors:border shadow-(--qn-card-shadow) outline-none hover:bg-qn-active focus-visible:ring-2 focus-visible:ring-qn-accent"
          onClick={onLocal}
        >
          <FolderOpen size={20} className="shrink-0 text-qn-accent" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-qn-text">{window.qn?.web ? t('在「{name}」上', { name: window.qn.web.desktopName }) : t('在这台电脑上')}</span>
            <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('直接选一个文件夹。不确定选哪个，就选这个。')}</span>
          </span>
          <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
        </button>
        <button
          type="button"
          className="group flex w-full items-center gap-3 rounded-xl bg-qn-card px-4 py-3 text-left forced-colors:border shadow-(--qn-card-shadow) outline-none hover:bg-qn-active focus-visible:ring-2 focus-visible:ring-qn-accent"
          onClick={onRemote}
        >
          <Server size={20} className="shrink-0 text-qn-accent" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-qn-text">{t('在另一台电脑或服务器上')}</span>
            <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('先填它的地址、用户名和密码（SSH），连上后再选文件夹。')}</span>
          </span>
          <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
        </button>
        {importable > 0 && (
          <button
            type="button"
            className="group flex w-full items-center gap-3 rounded-xl bg-qn-card px-4 py-3 text-left forced-colors:border shadow-(--qn-card-shadow) outline-none hover:bg-qn-active focus-visible:ring-2 focus-visible:ring-qn-accent"
            onClick={onImport}
          >
            <FolderInput size={20} className="shrink-0 text-qn-accent" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-qn-text">{t('导入 Codex 和 Cursor 项目')}</span>
              <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('找到 {count} 个你用过的项目，可以一次加进来。', { count: importable })}</span>
            </span>
            <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
          </button>
        )}
      </div>
      <p className="mt-4 max-w-lg text-ui-sm text-qn-muted">{t('下一步会检查 AI 助手（Codex、Claude 或 Pi）装好没有，没装也能在这里装。')}</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        {foundLegacy && <button type="button" className="qn-button-subtle" onClick={openLegacy}>{t('导入旧版数据')}</button>}
        <button type="button" className="qn-button-subtle" onClick={onDismiss}>{t('稍后设置')}</button>
      </div>
    </div>
  )
}
