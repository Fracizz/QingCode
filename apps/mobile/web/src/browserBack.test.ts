// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it } from 'vitest'
import { closeTopSheet, registerBackHandler } from './backStack'
import { startBrowserBack } from './browserBack'
import { useApp } from './store'

let stop: () => void
let removeHandlers: Array<() => void>
const app = useApp.getState

function nextPop(): Promise<void> {
  return new Promise((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
}

async function back() {
  const popped = nextPop()
  window.history.back()
  await popped
}

function openSheet() {
  const remove = registerBackHandler(() => remove())
  removeHandlers.push(remove)
  return remove
}

beforeEach(() => {
  window.history.pushState(null, '', '/previous')
  window.history.pushState(null, '', '/web/')
  useApp.setState({
    booting: false,
    activeId: 'desktop',
    connections: [{
      id: 'desktop', name: 'desktop', desktopName: 'desktop', host: 'localhost', port: 38500, fp: 'a'.repeat(64), createdAt: 0,
    }],
    page: 'workspace',
  })
  removeHandlers = []
  stop = startBrowserBack(() => closeTopSheet() || app().goBack())
})

afterEach(() => {
  stop()
  for (const remove of removeHandlers) remove()
  useApp.setState(useApp.getInitialState(), true)
})

it('浏览器返回先关闭弹层和文件，再按对话来源返回，根页能离开站点', async () => {
  useApp.setState({ page: 'chat', chatReturnPage: 'workspace', selectedTargetId: 'local' })
  await app().openDiff({ path: 'readme.md' })
  openSheet()
  openSheet()
  await Promise.resolve()

  await back()
  await back()
  expect(app().viewer?.path).toBe('readme.md')

  await back()
  expect(app().viewer).toBeNull()
  expect(app().page).toBe('chat')

  await back()
  expect(app().page).toBe('workspace')
  expect(location.pathname).toBe('/web/')

  await back()
  expect(location.pathname).toBe('/previous')
})

it('应用内返回或关闭弹层后，浏览器返回继续走上一级', async () => {
  useApp.setState({ page: 'chat', chatReturnPage: 'threads', threadsReturnPage: 'projects', projectsReturnPage: 'workspace' })
  const remove = openSheet()
  await Promise.resolve()

  let popped = nextPop()
  remove()
  await popped
  expect(app().page).toBe('chat')

  popped = nextPop()
  app().goBack()
  await popped
  expect(app().page).toBe('threads')

  await back()
  expect(app().page).toBe('projects')
  await back()
  expect(app().page).toBe('workspace')
})
