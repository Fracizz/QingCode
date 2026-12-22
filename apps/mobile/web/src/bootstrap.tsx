import { readLocalePreference } from '@qn/codex-client'
import { trackPointerFocus } from '@qn/codex-client/browser/focusOrigin'
import { preventFileNavigation } from '@qn/codex-client/browser/fileNavigation'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { startBrowserCapabilities } from './browserCapabilities'
import { BrowserGateway, browserBuild } from './browserGateway'
import { startBrowserViewport } from './browserViewport'
import { setGateway } from './client'
import { setNativeLocale } from './native'
import { startSplash } from './startupSplash'

setNativeLocale(readLocalePreference())
trackPointerFocus(document)

if (browserBuild) {
  setGateway(new BrowserGateway(window.location))
  startBrowserCapabilities()
  document.documentElement.dataset.qnBrowser = ''
  startBrowserViewport()
  preventFileNavigation(window)
}

const container = document.getElementById('root')
if (container) {
  startSplash(container)
  createRoot(container).render(<App />)
}
