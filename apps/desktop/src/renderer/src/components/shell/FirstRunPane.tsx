import { useEffect } from 'react'
import { ArrowRight, Check, FolderInput, FolderOpen, Server } from 'lucide-react'
import { t } from '@qn/codex-client'
import { cn } from '../../lib/cn'
import { useLegacy } from '../../store/legacy'
import { useProjectSources } from '../../store/projectSources'
import { Logo } from './Logo'

/** 首次使用三步：选择项目位置 → 检查 Agent → 开始对话。 */
export function FirstRunSteps({ current }: { current: 1 | 2 | 3 }) {
  const steps = [t('选择位置'), t('检查 Agent'), t('开始对话')]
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
      <div className="mt-6"><Logo size={52} /></div>
      <h1 className="mt-5 text-3xl font-semibold tracking-tight text-qn-text">{t('欢迎使用 QingCode Next')}</h1>
      <p className="mt-2 text-ui-lg text-qn-muted">{t('你的项目在哪里？')}</p>
      <div className="mt-6 grid w-full max-w-lg gap-2 text-left">
        <button
          type="button"
          className="group flex w-full items-center gap-3 rounded-xl border border-qn-outline bg-qn-inset px-4 py-3 text-left outline-none hover:border-qn-outline-hover hover:bg-qn-hover focus-visible:ring-2 focus-visible:ring-qn-accent"
          onClick={onLocal}
        >
          <FolderOpen size={20} className="shrink-0 text-qn-accent" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-qn-text">{t('打开本机文件夹')}</span>
            <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('选择此电脑上的项目目录。')}</span>
          </span>
          <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
        </button>
        <button
          type="button"
          className="group flex w-full items-center gap-3 rounded-xl border border-qn-outline bg-qn-inset px-4 py-3 text-left outline-none hover:border-qn-outline-hover hover:bg-qn-hover focus-visible:ring-2 focus-visible:ring-qn-accent"
          onClick={onRemote}
        >
          <Server size={20} className="shrink-0 text-qn-accent" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-qn-text">{t('连接远程主机')}</span>
            <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('填写 SSH 连接信息，再选择远程项目目录。')}</span>
          </span>
          <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
        </button>
        {importable > 0 && (
          <button
            type="button"
            className="group flex w-full items-center gap-3 rounded-xl border border-qn-outline bg-qn-inset px-4 py-3 text-left outline-none hover:border-qn-outline-hover hover:bg-qn-hover focus-visible:ring-2 focus-visible:ring-qn-accent"
            onClick={onImport}
          >
            <FolderInput size={20} className="shrink-0 text-qn-accent" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-qn-text">{t('导入 Codex 和 Cursor 项目')}</span>
              <span className="mt-0.5 block text-ui-sm text-qn-muted">{t('在此电脑上找到 {count} 个可导入的项目目录。', { count: importable })}</span>
            </span>
            <ArrowRight size={16} className="shrink-0 text-qn-muted group-hover:text-qn-text" aria-hidden />
          </button>
        )}
      </div>
      <p className="mt-4 max-w-lg text-ui-sm text-qn-muted">{t('对话需要项目所在电脑上至少有一种 Agent（Codex、Claude 或 Pi）已安装并登录，下一步会帮你检查。')}</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        {foundLegacy && <button type="button" className="qn-button-subtle" onClick={openLegacy}>{t('导入旧版数据')}</button>}
        <button type="button" className="qn-button-subtle" onClick={onDismiss}>{t('稍后设置')}</button>
      </div>
      <p className="mt-2 text-ui-sm text-qn-muted">{t('之后可在「设置 → Agent」中检查安装和登录，或在命令面板运行「检查 Agent 环境」。')}</p>
    </div>
  )
}
