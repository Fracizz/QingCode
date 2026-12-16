/// <reference types="vite/client" />

import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveLocale } from '@qn/protocol'
import mobileTheme from '../../../../mobile/web/src/styles/theme.css?raw'
import english from './gatewayWebPage.en'

const pages = {
  404: {
    title: '无法从此地址打开手机网页版',
    summary: '请在电脑端打开「设置 → 移动端访问」，核对网页版入口。',
    steps: 'HTTP 端口转发需要启用网页 HTTP。用域名做 TCP 转发时，请核对「对外地址」。用反向代理时，请核对「网页版外部地址」和代理传递的 Host。保存后重试。',
  },
  503: {
    title: '手机网页版资源暂不可用',
    summary: '手机网关已响应，网页版所需的页面文件暂时无法读取。',
    steps: '请在电脑上重启 QingCode Next 后重试。如果问题仍然存在，请更新电脑版。',
  },
} as const

// 页面资源缺失时也要显示提示，因此把手机主题和样式随桌面网关打包。
const styles = `${mobileTheme.replace(/\r\n?/g, '\n').replace('@theme {', ':root {')}
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  background: radial-gradient(ellipse at top, var(--color-qn-accent-surface), var(--color-qn-bg) 64%);
  color: var(--color-qn-text);
  font: 1rem/1.65 system-ui, sans-serif;
}
main {
  width: min(100%, 36rem);
  padding: clamp(24px, 6vw, 40px);
  border-radius: var(--radius-xl);
  background: var(--color-qn-panel);
}
header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  margin-bottom: 24px;
}
header strong { color: var(--color-qn-accent); font-weight: 600; }
header span { font: .75rem/1.5 ui-monospace, monospace; }
h1 { margin: 0; font-size: clamp(1.5rem, 5vw, 2.25rem); font-weight: 600; line-height: 1.25; text-wrap: balance; }
p { margin: 12px 0 0; }
header span, .steps { color: var(--color-qn-muted); }
.steps { margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--color-qn-border); font-size: .875rem; }
a {
  display: inline-grid;
  place-items: center;
  min-height: 44px;
  margin-top: 24px;
  padding: 0 16px;
  border-radius: var(--radius-lg);
  background: var(--color-qn-control);
  color: var(--color-qn-text);
  font-size: .875rem;
  text-decoration: none;
  cursor: default;
}
a:hover { text-decoration: underline; }
a:focus-visible { outline: 2px solid var(--color-qn-accent); outline-offset: 2px; }
`
const styleHash = createHash('sha256').update(styles).digest('base64')

export function sendMobileWebPage(req: IncomingMessage, res: ServerResponse, status: keyof typeof pages): void {
  const preferredLanguage = req.headers['accept-language']?.split(/[,;]/, 1)[0]?.trim() || 'zh'
  const lang = resolveLocale('system', [preferredLanguage]) === 'zh' ? 'zh-CN' : 'en'
  const t = (text: keyof typeof english) => lang === 'en' ? english[text] : text
  const { title, summary, steps } = pages[status]
  const html = `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${t(title)} · QingCode Next</title>
  <style>${styles}</style>
</head>
<body>
  <main>
    <header><strong>QingCode Next</strong><span>HTTP ${status}</span></header>
    <h1>${t(title)}</h1>
    <p>${t(summary)}</p>
    <p class="steps">${t(steps)}</p>
    <a href="/web/">${t('重试')}</a>
  </main>
</body>
</html>`

  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    Vary: 'Accept-Language',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  }).end(req.method === 'HEAD' ? undefined : html)
}
