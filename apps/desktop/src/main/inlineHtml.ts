import { protocol } from 'electron'
import { HTML_FRAME_PAGE, MOBILE_HTML_CSP } from '../../../../packages/codex-client/src/htmlRead'
import { INLINE_HTML_SCHEME } from '../../../../packages/codex-client/src/inlineHtml'

/**
 * 对话内联页面的空白承载页。页面内容由界面通过一次性端口写入，这里不读取任何文件。
 * 响应自带的 CSP 让脚本只在不透明源中运行，并禁止联网。
 */
export function registerInlineHtml(): void {
  protocol.handle(INLINE_HTML_SCHEME, () => new Response(HTML_FRAME_PAGE, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `sandbox allow-scripts; ${MOBILE_HTML_CSP}`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  }))
}
