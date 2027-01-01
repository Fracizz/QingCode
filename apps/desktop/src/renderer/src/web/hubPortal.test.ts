// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { beforeEach, expect, it, vi } from 'vitest'

const root = resolve(import.meta.dirname, '../../../../../hub')
const html = readFileSync(resolve(root, 'portal.html'), 'utf8')
const script = readFileSync(resolve(root, 'portal.js'), 'utf8')
const devices = [
  { id: 'b', name: 'Office', online: true },
  { id: 'a', name: 'Home', online: true },
  { id: 'c', name: 'Away', online: false },
]

beforeEach(() => localStorage.clear())

async function visit(path: string, width: number, list = devices, status = 200, touch = false) {
  document.body.innerHTML = html.split('<body>')[1]!.split('</body>')[0]!
  const replace = vi.fn()
  const select = vi.fn()
  const fetch = async (url: string, options: RequestInit) => {
    if (url === '/web/hub/devices') return Response.json({ account: 'user', suffix: '', devices: list })
    if (url === '/web/hub/logout') return Response.json({})
    if (url === '/web/hub/select') {
      select(JSON.parse(String(options.body)))
      return Response.json(status === 200, { status })
    }
    throw new Error(url)
  }
  let show!: (event: { persisted: boolean }) => Promise<void>
  runInNewContext(script, {
    document, localStorage, location: Object.assign(new URL(path, 'https://hub'), { replace }),
    window: { addEventListener: (_: string, listener: typeof show) => { show = listener } },
    matchMedia: (query: string) => ({ matches: query === '(pointer: coarse)' ? touch : width >= Number(query.match(/\d+/)?.[0]) }),
    URLSearchParams, fetch,
  })
  await show({ persisted: false })
  return { replace, select, chooser: document.getElementById('chooser')! }
}

it('auto selects the first online computer and remembers a successful switch per account', async () => {
  expect((await visit('/web/', 390)).replace).toHaveBeenCalledWith('/web/?open=a')
  expect((await visit('/web/?device=b', 1200)).replace).toHaveBeenCalledWith('/web/workbench/')
  expect((await visit('/web/', 1024)).select).toHaveBeenCalledWith({ id: 'b', desktop: true })
  expect((await visit('/web/', 390, devices.slice(1))).select).toHaveBeenCalledWith({ id: 'a', desktop: false })
  localStorage.setItem('qn-hub-device:other', 'b')
  expect((await visit('/web/', 390)).select).toHaveBeenCalledWith({ id: 'a', desktop: false })
})

it('honors the saved layout and explicit entry links', async () => {
  localStorage.setItem('qn-hub-view', 'mobile')
  expect((await visit('/web/', 1920)).replace).toHaveBeenCalledWith('/web/?open=a')
  expect((await visit('/web/?view=desktop', 390)).replace).toHaveBeenCalledWith('/web/workbench/')
  expect((await visit('/web/workbench/', 390)).replace).toHaveBeenCalledWith('/web/workbench/')
  expect((await visit('/web/?view=auto', 1920)).replace).toHaveBeenCalledWith('/web/workbench/')
})

it('opens the mobile layout on wide touch tablets unless the desktop view was chosen', async () => {
  expect((await visit('/web/', 1696, devices, 200, true)).replace).toHaveBeenCalledWith('/web/?open=a')
  expect((await visit('/web/?view=desktop', 1696, devices, 200, true)).replace).toHaveBeenCalledWith('/web/workbench/')
})

it('leaves management, offline and failed selections actionable without a redirect loop', async () => {
  for (const path of ['/web/hub/', '/web/?device=c', '/web/?device=missing']) {
    const { chooser, select } = await visit(path, 1024)
    expect(chooser.hidden).toBe(false)
    expect(select).not.toHaveBeenCalled()
  }
  expect((await visit('/web/', 390, devices.slice(2))).chooser.hidden).toBe(false)
  expect(document.querySelector<HTMLButtonElement>('#devices button')?.disabled).toBe(true)
  const failed = await visit('/web/?device=b', 1920, devices, 410)
  expect(failed.replace).not.toHaveBeenCalled()
  expect(failed.chooser.hidden).toBe(false)
  expect(document.getElementById('message')!.dataset.kind).toBe('error')
  expect(localStorage.getItem('qn-hub-device:user')).toBeNull()
  await visit('/web/hub/?change=1', 390)
  expect(document.getElementById('changeForm')!.hidden).toBe(false)
})

it('returns to the sign-in form after signing out and clears the progress state', async () => {
  const { chooser } = await visit('/web/hub/', 1024)
  const message = document.getElementById('message')!
  document.getElementById('logout')!.click()
  expect(document.getElementById('logout')!.getAttribute('aria-busy')).toBe('true')
  await vi.waitFor(() => expect(message.textContent).toBe('已退出登录。'))
  expect(message.dataset.kind).toBe('ok')
  expect(chooser.hidden).toBe(true)
  expect(document.getElementById('login')!.hidden).toBe(false)
  expect(document.querySelector('[aria-busy]')).toBeNull()
})
