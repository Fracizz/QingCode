// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LegacyImportResult } from '../../../shared/backendApi'

const { call, web } = vi.hoisted(() => ({ call: vi.fn(), web: vi.fn(() => false) }))
vi.mock('../lib/backend', async (original) => ({ ...await original<typeof import('../lib/backend')>(), call }))
vi.mock('../lib/webWorkbench', async (original) => ({ ...await original<typeof import('../lib/webWorkbench')>(), isWebWorkbench: web }))

import { useProjects } from '../store/projects'
import { useLegacy } from '../store/legacy'
import { useTargets } from '../store/targets'
import { LegacyBanner, LegacyDialog } from './LegacyImport'
import { TooltipProvider } from './primitives'

const initial = useLegacy.getState()
const found = { found: true, path: 'C:/old/qingcode.db', counts: { connections: 1, localProjects: 1, sshProjects: 0, secrets: 1 } }
let detected: typeof found
let imported: LegacyImportResult | Error
let root: Root
let host: HTMLElement

/** 模拟重新启动：内存状态清空，只留 localStorage。 */
const restart = async () => {
  await act(async () => {
    useLegacy.setState(initial, true)
    await useLegacy.getState().detectNow()
  })
}
const button = (label: string) => [...document.querySelectorAll('button')]
  .find((item) => item.textContent === label || item.getAttribute('aria-label') === label)
const click = (label: string) => act(async () => { button(label)!.click() })

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  web.mockReturnValue(false)
  detected = found
  imported = { imported: { targets: 1, projects: 1, hostKeys: 0, secrets: 0 }, skipped: [], sourceCleanup: 'removed' }
  call.mockReset().mockImplementation(async (method: string) => {
    if (method === 'legacy.detect') return detected
    if (imported instanceof Error) throw imported
    return imported
  })
  vi.spyOn(useTargets.getState(), 'load').mockResolvedValue(undefined)
  vi.spyOn(useProjects.getState(), 'reloadAll').mockResolvedValue(undefined)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root.render(<TooltipProvider><LegacyBanner /><LegacyDialog /></TooltipProvider>))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useLegacy.setState(initial, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('没有旧版数据或旧版为空时不提示，网页版不检测', async () => {
  detected = { ...found, found: false }
  await restart()
  expect(button('导入到新版本')).toBeUndefined()

  detected = { ...found, counts: { connections: 0, localProjects: 0, sshProjects: 0, secrets: 0 } }
  await restart()
  expect(button('导入到新版本')).toBeUndefined()

  detected = found
  web.mockReturnValue(true)
  call.mockClear()
  await restart()
  expect(call).not.toHaveBeenCalled()
  expect(button('导入到新版本')).toBeUndefined()
})

it.each(['removed', 'failed', undefined] as const)('导入完成后显示结果并不再提示（清理结果 %s）', async (sourceCleanup) => {
  imported = { ...(imported as LegacyImportResult), sourceCleanup }
  await restart()
  await click('导入到新版本')
  await click('开始导入')
  expect(call).toHaveBeenLastCalledWith('legacy.import', { path: found.path, includeSecrets: false })
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('导入完成')
  await click('完成')
  expect(button('导入到新版本')).toBeUndefined()

  call.mockClear()
  await restart()
  expect(call).not.toHaveBeenCalled()
  expect(button('导入到新版本')).toBeUndefined()
})

it('选择不再提示后重启也不出现', async () => {
  await restart()
  await click('不再提示')
  await restart()
  expect(button('导入到新版本')).toBeUndefined()
})

it.each([
  ['取消', async () => { await click('取消') }],
  ['导入失败', async () => { imported = new Error('boom'); await click('开始导入'); await click('取消') }],
  ['密码未能导入', async () => {
    imported = { ...(imported as LegacyImportResult), sourceCleanup: 'retained' }
    await click('开始导入')
    await click('完成')
  }],
] as const)('%s时保留提示，可以再次导入', async (_name, finish) => {
  await restart()
  await click('导入到新版本')
  await finish()
  expect(button('导入到新版本')).toBeDefined()
  await restart()
  expect(button('导入到新版本')).toBeDefined()
})
