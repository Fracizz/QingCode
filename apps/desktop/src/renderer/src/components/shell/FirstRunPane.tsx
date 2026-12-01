import { ArrowRight, FolderOpen, Server } from 'lucide-react'
import { t } from '@qn/codex-client'
import { useLegacy } from '../../store/legacy'
import { Logo } from './Logo'

export function FirstRunPane({ onLocal, onRemote, onDismiss }: {
  onLocal: () => void
  onRemote: () => void
  onDismiss: () => void
}) {
  const foundLegacy = useLegacy((s) => s.defaultDetect?.found === true && !s.dismissed)
  const openLegacy = useLegacy((s) => s.open)

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-2 pb-6 pt-5 text-center">
      <Logo size={52} />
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
      </div>
      <p className="mt-4 max-w-lg text-ui-sm text-qn-muted">{t('对话使用项目所在电脑上已安装并配置好的 Agent。')}</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        {foundLegacy && <button type="button" className="qn-button-subtle" onClick={openLegacy}>{t('导入旧版数据')}</button>}
        <button type="button" className="qn-button-subtle" onClick={onDismiss}>{t('稍后设置')}</button>
      </div>
    </div>
  )
}
