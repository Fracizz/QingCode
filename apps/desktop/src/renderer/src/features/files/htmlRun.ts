// HTML 文件的可预览判断与脚本运行入口：文件面板按钮和对话、终端里的预览链接共用。
import { isHtmlPath, MAX_HTML_PREVIEW_BYTES, MAX_HTML_RUN_BYTES, sandboxRelativePath, t } from '@qn/codex-client'
import { prepareHtmlPreview } from '@qn/codex-client/browser/htmlPreview'
import { basename } from '../../lib/attachments'
import { openBrowserPreview } from '../../store/browserPreview'
import { useTargets } from '../../store/targets'
import { openLocalPath } from '../workspace/openLocal'
import type { Tab } from './filesModel'

export function canPreviewHtml(tab: Tab): boolean {
  return tab.kind === 'file' && isHtmlPath(tab.path) && tab.status === 'ready' && !tab.binary && !tab.truncated &&
    tab.size <= MAX_HTML_PREVIEW_BYTES && tab.content.length <= MAX_HTML_PREVIEW_BYTES
}

/** 网页预览运行通过 data URL 传输，继续使用较小的上限。 */
export function fitsHtmlRunLimit(tab: Tab): boolean {
  return tab.size <= MAX_HTML_RUN_BYTES && tab.content.length <= MAX_HTML_RUN_BYTES &&
    new TextEncoder().encode(tab.content).byteLength <= MAX_HTML_RUN_BYTES
}

/** 本机目标的 HTML 可直接交给默认浏览器；浏览器读磁盘文件，未保存的编辑不会带过去。 */
export function canOpenInBrowser(tab: Tab): boolean {
  return tab.targetId === 'local' && sandboxRelativePath(tab.path) === null && Boolean(window.qn?.openLocalPath)
}

export async function openInBrowser(tab: Tab): Promise<void> {
  if (await openLocalPath(tab.path, 'open') && tab.dirty) {
    useTargets.setState({ notice: t('浏览器打开的是已保存的版本，未保存的修改不会显示') })
  }
}

/** 在隔离的网页预览里运行编辑器当前内容。 */
export function runInWebPreview(tab: Tab, cwd: string | null): void {
  openBrowserPreview(tab.targetId, cwd, undefined, null, { name: basename(tab.path), html: tab.content })
}

/**
 * 含脚本的 HTML 静态预览不完整，直接打开能运行脚本的页面：本机文件用默认浏览器（相对路径资源可用），
 * 其他目标用网页预览。返回 false 表示静态预览即可，或当前环境没有运行入口。
 */
export function runScriptedHtml(tab: Tab): boolean {
  if (!canPreviewHtml(tab) || !fitsHtmlRunLimit(tab)) return false
  const local = canOpenInBrowser(tab)
  if (!local && !window.qn?.browserPreview) return false
  if (!prepareHtmlPreview(tab.content).scriptsRemoved) return false
  if (local) void openInBrowser(tab)
  else runInWebPreview(tab, null)
  return true
}
