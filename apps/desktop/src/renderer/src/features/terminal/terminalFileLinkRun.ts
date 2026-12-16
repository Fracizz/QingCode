// 执行终端文件链接的操作；手势与可用操作的判断在 terminalFileLinkActions.ts。
import { basename, dirname, MAX_HTML_PREVIEW_BYTES, t, translateMessage, type FileLocation } from '@qn/codex-client'
import { friendlyError } from '../../lib/errors'
import { openBrowserPreview } from '../../store/browserPreview'
import { useTargets } from '../../store/targets'
import { downloadProjectFile } from '../workspace/download'
import { openLocalPath } from '../workspace/openLocal'
import { serverCall } from '../workspace/serverCall'
import type { TerminalFileLinkAction } from './terminalFileLinkActions'

export type TerminalFileLinkRunContext = {
  targetId: string
  /** 终端启动目录，作为网页预览记忆地址的作用域 */
  cwd: string
  /** 在文件查看面板打开（含目录检查），open 与 preview 都走这里 */
  openInPane: (location: FileLocation) => void
}

const notice = (message: string) => useTargets.setState({ notice: message })

/** 读取目标机上的 HTML 交给网页预览运行；与文件面板「在网页预览中运行」同一上限。 */
async function runInWebPreview(context: TerminalFileLinkRunContext, path: string): Promise<void> {
  try {
    const file = await serverCall(context.targetId, 'fs.read', { path, length: MAX_HTML_PREVIEW_BYTES })
    if (file.binary || file.truncated || file.size > MAX_HTML_PREVIEW_BYTES) {
      notice(t('文件超过 1 MiB 或不是文本，无法在网页预览中运行'))
      return
    }
    openBrowserPreview(context.targetId, context.cwd, undefined, null, { name: basename(path), html: file.content })
  } catch (error) {
    notice(translateMessage(friendlyError(error, t('无法打开 {path}', { path }))))
  }
}

export function runTerminalFileLinkAction(
  action: TerminalFileLinkAction,
  location: FileLocation,
  context: TerminalFileLinkRunContext,
): void {
  const { path } = location
  switch (action) {
    case 'open':
    case 'preview':
      context.openInPane(location)
      return
    case 'run':
      void runInWebPreview(context, path)
      return
    case 'system':
      void openLocalPath(path, 'open')
      return
    case 'reveal':
      void openLocalPath(path, 'reveal')
      return
    case 'download':
      // 项目外的文件也可下载：以所在目录为根，只传文件名。
      void downloadProjectFile(context.targetId, dirname(path), path, true)
  }
}
