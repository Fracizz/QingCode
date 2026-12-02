import './i18n'
import { readLocalePreference } from '@qn/codex-client'
import { trackPointerFocus } from '@qn/codex-client/browser/focusOrigin'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { startBrowserCapabilities } from './browserCapabilities'
import { BrowserGateway, browserBuild } from './browserGateway'
import { setGateway } from './client'
import { setNativeLocale } from './native'
import { startSplash } from './startupSplash'

setNativeLocale(readLocalePreference())
trackPointerFocus(document)

if (browserBuild) {
  setGateway(new BrowserGateway(window.location))
  startBrowserCapabilities()
  document.documentElement.dataset.qnBrowser = ''
  const viewport = window.visualViewport
  if (viewport) {
    // Safari 的布局视口可能在键盘弹出时保持原高度，按可见高度放置输入框。
    const resize = () => {
      if (viewport.scale === 1 && viewport.height > 0) {
        document.documentElement.style.setProperty('--qn-viewport-height', `${viewport.height}px`)
      }
    }
    viewport.addEventListener('resize', resize)
    window.addEventListener('pageshow', resize)
    resize()
  }
}

const container = document.getElementById('root')
if (container) {
  startSplash(container)
  createRoot(container).render(<App />)
}
