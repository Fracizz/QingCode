// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIG_SECTIONS, type ConfigImportResult, type ConfigOverview } from '../../../../shared/configTransfer'
import { call } from '../../lib/backend'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { applyPreferences, collectPreferences } from './configPreferences'
import { ConfigTransferSection } from './ConfigTransferSection'
import { useSettings } from './settingsStore'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

const overview: ConfigOverview = {
  exportedAt: 1, appVersion: '1.2.3', platform: 'win32', computer: 'OFFICE', sections: [...CONFIG_SECTIONS],
  connections: [{ id: 'ssh-a', kind: 'ssh', name: '生产', address: 'dev@a.example.com:22', auth: 'password', exists: true }],
  hostKeys: 1,
  projects: [{ id: 'p1', name: '网站', path: '/srv/web', targetId: 'ssh-a', trusted: true, hidden: false, group: false, extraDirs: 0, exists: false }],
  mobile: { enabled: true, terminalEnabled: false, webHttpEnabled: false, port: 39000, publicAddresses: ['frp.example.com:7001'], devices: [{ name: 'Pixel', pairedAt: 1, lastSeenAt: 2 }] },
  agentTargets: 1, preferences: 2, usageReports: 1, secrets: 2,
}
const imported: ConfigImportResult = {
  connections: { added: 1, updated: 0, kept: 0 }, projects: { added: 1, updated: 0, kept: 0 }, usage: { added: 0, updated: 0, kept: 0 },
  hostKeys: 1, secrets: 0, applied: ['settings'], skipped: [{ kind: 'projects', name: 'D:\\gone', reason: '这台电脑上没有此目录' }],
  preferences: { 'qn.projects.pinned': '["p1"]' }, targetIds: { 'ssh-a': 'ssh-a' }, projectIds: { p1: 'p2' },
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  localStorage.clear()
})
afterEach(() => {
  vi.mocked(call).mockReset()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('界面偏好', () => {
  it('只收集配置类的键', () => {
    localStorage.setItem('qn.locale', 'en')
    localStorage.setItem('qn.projects.order.ssh-a', '["p1"]')
    localStorage.setItem('qn-quota-readings', '{}')
    expect(collectPreferences()).toEqual({ 'qn.locale': 'en', 'qn.projects.order.ssh-a': '["p1"]' })
  })

  it('换算连接与项目 id，保留现有条目并忽略未知键', () => {
    localStorage.setItem('qn.projects.pinned', '["mine"]')
    applyPreferences({
      'qn.locale': 'en',
      'qn.projects.pinned': '["p1","missing"]',
      'qn.projects.order.ssh-a': '["p1"]',
      'qn.projects.order.unknown': '["p1"]',
      'qn-sidebar-targets': '["ssh-a"]',
      'qn-first-run-complete': '1',
    }, { 'ssh-a': 'ssh-b' }, { p1: 'p2' })
    expect(Object.fromEntries(Object.entries(localStorage))).toEqual({
      'qn.locale': 'en',
      'qn.projects.pinned': '["p2","mine"]',
      'qn.projects.order.ssh-b': '["p2"]',
      'qn-sidebar-targets': '["ssh-b"]',
    })
  })
})

describe('ConfigTransferSection', () => {
  async function render(visible: string) {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => root.render(<ConfigTransferSection visible={(id) => id === visible} />))
    const button = (text: string) => Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.trim() === text)!
    return {
      host, button,
      click: (text: string) => act(async () => button(text).click()),
      toggle: (text: string) => act(async () => Array.from(host.querySelectorAll('label'))
        .find((item) => item.textContent?.includes(text))!.querySelector('button')!.click()),
      type: (input: HTMLInputElement, value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }),
      expand: () => act(async () => host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"][aria-controls]')
        .forEach((item) => item.click())),
      close: async () => {
        await act(async () => root.unmount())
        host.remove()
      },
    }
  }

  it('导出前列出明细，勾选密码后两次口令一致才能导出', async () => {
    const saveConfigFile = vi.fn(async () => true)
    vi.stubGlobal('qn', { saveConfigFile })
    vi.mocked(call).mockImplementation((async (method: string) =>
      method === 'config.describe' ? overview : { text: '{}', overview, skipped: [] }) as typeof call)
    const view = await render('exportConfig')
    expect(view.host.textContent).not.toContain('/srv/web')
    await view.expand()
    for (const text of ['dev@a.example.com:22', '/srv/web', 'frp.example.com:7001', 'Pixel']) expect(view.host.textContent).toContain(text)

    await view.toggle('包含已保存的密码')
    expect(view.button('导出配置…').disabled).toBe(true)
    const [first, second] = view.host.querySelectorAll<HTMLInputElement>('input[type="password"]')
    await view.type(first!, 'correct horse')
    await view.type(second!, 'correct')
    expect(view.host.textContent).toContain('两次输入的口令不一致')
    expect(view.button('导出配置…').disabled).toBe(true)
    await view.type(second!, 'correct horse')
    await view.toggle('用量报表')
    await view.click('导出配置…')
    expect(call).toHaveBeenLastCalledWith('config.export', {
      sections: CONFIG_SECTIONS.filter((section) => section !== 'usage'), preferences: {}, password: 'correct horse',
    })
    expect(saveConfigFile).toHaveBeenCalledWith(expect.stringMatching(/^qingcode-config-\d{8}-\d{4}\.json$/), '{}')
    expect(view.host.textContent).toContain('配置已导出')
    await view.close()
  })

  it('逐个挑选连接时项目跟随，也可单独取消项目', async () => {
    vi.stubGlobal('qn', { saveConfigFile: async () => true })
    const [connection] = overview.connections
    const [project] = overview.projects
    const current: ConfigOverview = {
      ...overview,
      connections: [{ ...connection!, hasSecret: true }, { ...connection!, id: 'ssh-b', name: '测试机', hasSecret: false }],
      projects: [
        project!,
        { ...project!, id: 'p2', name: '接口', targetId: 'ssh-b' },
        { ...project!, id: 'p3', name: '脚本', targetId: 'ssh-b' },
        { ...project!, id: 'p4', name: '本地', targetId: 'local' },
      ],
    }
    vi.mocked(call).mockImplementation((async (method: string) =>
      method === 'config.describe' ? current : { text: '{}', overview: current, skipped: [] }) as typeof call)
    const view = await render('exportConfig')
    await view.expand()
    const exported = async () => {
      await view.click('导出配置…')
      return vi.mocked(call).mock.lastCall![1]
    }
    const all = { sections: [...CONFIG_SECTIONS], preferences: {} }
    expect(view.host.textContent).toContain('包含已保存的密码（2 条）')

    await view.toggle('生产')
    expect(view.host.textContent).toContain('已选 1 / 2 个连接')
    expect(view.host.textContent).toContain('包含已保存的密码（1 条）')
    await view.toggle('接口')
    expect(await exported()).toEqual({ ...all, connectionIds: ['ssh-b'], projectIds: ['p3', 'p4'] })

    // 部分选中时点击为全选，项目一并恢复。
    await view.toggle('远程连接')
    expect(await exported()).toEqual(all)

    await view.toggle('远程连接')
    expect(await exported()).toEqual({ ...all, sections: CONFIG_SECTIONS.filter((item) => item !== 'connections'), projectIds: ['p4'] })
    await view.toggle('网站')
    expect(view.host.textContent).toContain('1 个已选项目的连接未导出')
    await view.close()
  })

  it('项目按连接分组，勾选分组只改变组内项目', async () => {
    vi.stubGlobal('qn', { saveConfigFile: async () => true })
    const [project] = overview.projects
    const current: ConfigOverview = {
      ...overview,
      projects: [project!, { ...project!, id: 'p2', name: '接口', path: '/srv/api' }, { ...project!, id: 'p3', name: '脚本', targetId: 'local' }],
    }
    vi.mocked(call).mockImplementation((async (method: string) =>
      method === 'config.describe' ? current : { text: '{}', overview: current, skipped: [] }) as typeof call)
    const view = await render('exportConfig')
    await act(async () => view.host.querySelector<HTMLButtonElement>('button[aria-label="项目 逐项选择"]')!.click())
    await view.toggle('生产')
    expect(view.host.textContent).toContain('已选 1 / 3 个项目')
    await view.click('导出配置…')
    expect(call).toHaveBeenLastCalledWith('config.export', { sections: [...CONFIG_SECTIONS], preferences: {}, projectIds: ['p3'] })
    await view.close()
  })

  it('没有内容的部分不可勾选，也不导出', async () => {
    vi.stubGlobal('qn', { saveConfigFile: async () => true })
    const current: ConfigOverview = { ...overview, projects: [], usageReports: 0 }
    vi.mocked(call).mockImplementation((async (method: string) =>
      method === 'config.describe' ? current : { text: '{}', overview: current, skipped: [] }) as typeof call)
    const view = await render('exportConfig')
    expect(view.host.textContent).toContain('没有已导入的 ccusage 报表')
    await view.toggle('用量报表')
    await view.click('导出配置…')
    expect(call).toHaveBeenLastCalledWith('config.export', {
      sections: ['connections', 'mobile', 'settings', 'preferences'], preferences: {},
    })
    await view.close()
  })

  it('选择文件后先预览，默认保留现有且不沿用信任，导入后显示结果并写回偏好', async () => {
    const stores = [useTargets.getState(), useProjects.getState(), useSettings.getState()] as const
    const load = vi.fn(async () => {})
    useTargets.setState({ load })
    useProjects.setState({ reloadAll: load })
    useSettings.setState({ load })
    vi.stubGlobal('qn', { openConfigFile: async () => ({ name: 'backup.json', text: 'file' }) })
    vi.mocked(call).mockImplementation((async (method: string) => method === 'config.describe' ? overview : imported) as typeof call)
    const view = await render('importConfig')
    await view.click('选择配置文件…')
    expect(call).toHaveBeenLastCalledWith('config.describe', { text: 'file' })
    expect(view.host.textContent).toContain('OFFICE')
    expect(view.host.textContent).toContain('已存在')

    await view.click('开始导入')
    expect(call).toHaveBeenLastCalledWith('config.import', {
      text: 'file', sections: [...CONFIG_SECTIONS], conflict: 'skip', keepTrust: false,
    })
    expect(view.host.textContent).toContain('项目：新增 1，更新 0，保留 0')
    expect(view.host.textContent).toContain('这台电脑上没有此目录')
    expect(load).toHaveBeenCalledTimes(3)
    expect(localStorage.getItem('qn.projects.pinned')).toBe('["p2"]')
    await view.close()
    useTargets.setState(stores[0], true)
    useProjects.setState(stores[1], true)
    useSettings.setState(stores[2], true)
  })
})
