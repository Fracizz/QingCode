import { t } from '@qn/codex-client'
import { lazy, Suspense } from 'react'
import { useApp } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { Dialog } from './ui'
import './terminal.css'

const TerminalPanel = lazy(async () => ({ default: (await import('./TerminalPanel')).TerminalPanel }))

/** 根部的全屏终端页：只响应当前电脑的请求，切换电脑后自动关闭。 */
export function TerminalLauncher() {
  const request = useTerminalLaunch((s) => s.request)
  const activeId = useApp((s) => s.activeId)
  if (!request || request.desktopId !== activeId) return null
  const { project } = request
  return (
    <Dialog title={t('终端 · {name}', { name: project.name })} placement="full" className="qn-terminal-page" hideHeader onClose={closeTerminalLaunch}>
      <Suspense fallback={<p className="py-4 text-center text-sm text-qn-muted" role="status">{t('正在加载终端…')}</p>}>
        <TerminalPanel key={`${request.desktopId}:${project.id}:${request.id}`} project={project} launch={request.launch} focus={request.focus} onClose={closeTerminalLaunch} />
      </Suspense>
    </Dialog>
  )
}
