// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SshTarget } from '../../../shared/backendApi'
import { sshNodeInstallHint } from '../../../shared/sshNodeInstall'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { useTargets } from '../store/targets'
import { TargetForm } from './TargetForm'
import type { Select } from './primitives'
import type { Checkbox, ErrorNote, Modal } from './ui'

vi.mock('../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))
vi.mock('../lib/backend', async (importOriginal) => ({ ...await importOriginal<typeof import('../lib/backend')>(), call: vi.fn() }))
vi.mock('./primitives', () => ({
  Select: ({ 'aria-label': label, value, onValueChange, options, groups }: ComponentProps<typeof Select>) => (
    <select aria-label={label} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {(groups ?? [{ options: options ?? [] }]).flatMap((group) => group.options).map((option) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
      ))}
    </select>
  ),
}))
vi.mock('./ui', () => ({
  Modal: ({ title, description, children, footer }: ComponentProps<typeof Modal>) => (
    <section><h1>{title}</h1>{description}{children}{footer}</section>
  ),
  Checkbox: ({ checked, onChange, children, disabled }: ComponentProps<typeof Checkbox>) => (
    <label><input type="checkbox" checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.target.checked)} />{children}</label>
  ),
  ErrorNote: ({ message, actions }: ComponentProps<typeof ErrorNote>) => message ? <>{message}{actions}</> : null,
  IconButton: () => null,
}))

const ssh: SshTarget = {
  id: 'remote', kind: 'ssh', name: '远程', host: 'host', port: 22, username: 'root', auth: { kind: 'password' },
}
const withDirect: SshTarget = {
  ...ssh, direct: { host: 'host', port: 47390, fingerprint: 'ab'.repeat(32), grantId: 'grant' },
}

describe('SSH 直连加速选择', () => {
  const original = useTargets.getState()
  const save = vi.fn()
  const test = vi.fn()
  const enableDirect = vi.fn()
  const onSaved = vi.fn()
  const onClose = vi.fn()
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.resetAllMocks()
    vi.mocked(call).mockResolvedValue({ hosts: [] })
    save.mockResolvedValue(ssh)
    test.mockResolvedValue({ os: 'Linux', nodeVersion: '26' })
    enableDirect.mockResolvedValue(withDirect)
    useTargets.setState({ save, test, enableDirect, notice: null })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(original)
    vi.unstubAllGlobals()
  })

  const render = (initial?: ComponentProps<typeof TargetForm>['initial']) => act(() => root.render(
    <TargetForm initial={initial} onSaved={onSaved} onClose={onClose} />,
  ))
  const click = (label: string) => act(() => {
    const button = Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
    expect(button).toBeDefined()
    button?.click()
  })
  const fill = (selector: string, value: string) => act(() => {
    const input = host.querySelector<HTMLInputElement>(selector)
    expect(input).not.toBeNull()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input?.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const autoDirect = () => Array.from(host.querySelectorAll('label'))
    .find((label) => label.textContent?.trim() === '开启直连加速')?.querySelector('input')

  it('新 SSH 先测试再保存，默认在连接就绪后配置直连', async () => {
    await render()
    expect(autoDirect()?.checked).toBe(true)
    await fill('[placeholder="主机"]', ssh.host)
    await fill('[type="password"]', 'test-password')
    await click('保存并连接')

    expect(test).toHaveBeenCalledWith(expect.objectContaining({ host: ssh.host }), { password: 'test-password', remember: true })
    expect(test).toHaveBeenCalledBefore(save)
    expect(host.textContent).not.toContain('确认开启直连加速')
    expect(enableDirect).not.toHaveBeenCalled()
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(ssh, { password: 'test-password', remember: true }, true)
    expect(onClose).toHaveBeenCalledOnce()
  })

  const choose = (label: string, value: string) => act(() => {
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  it('代理默认关闭，测试和保存使用相同代理，并提示实际回退', async () => {
    await render()
    await fill('[placeholder="主机"]', ssh.host)
    const toggle = (text: string) => Array.from(host.querySelectorAll('label'))
      .find((item) => item.textContent === text)?.querySelector('input')
    expect(toggle('使用代理')?.checked).toBe(false)
    await act(() => toggle('使用代理')!.click())
    await choose('代理类型', 'http')
    await fill('[placeholder="127.0.0.1"]', 'proxy.test')
    test.mockResolvedValue({ os: 'Linux', nodeVersion: '26', proxyRoute: 'fallback' })
    await click('测试连接')
    expect(host.textContent).toContain('已回退到直连')
    const config = { type: 'http', host: 'proxy.test', port: 10808, fallbackDirect: true }
    expect(test).toHaveBeenCalledWith(expect.objectContaining({ proxy: config }), expect.anything())
    await click('保存并连接')
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ proxy: config }))
  })

  it('编辑 TLS 目标可以先测试代理，不保存，关闭代理以后保存原目标', async () => {
    const proxy = { type: 'socks5' as const, host: 'proxy.test', port: 10808, fallbackDirect: false }
    const direct = { kind: 'direct' as const, id: 'direct', name: 'TLS', host: 'host', port: 47390, fingerprint: 'ab'.repeat(32) }
    await render({ ...direct, proxy })
    vi.mocked(call).mockResolvedValueOnce({ proxyRoute: 'socks5' })
    await click('测试连接')
    expect(call).toHaveBeenCalledWith('target.testDirect', { ...direct, proxy })
    expect(host.textContent).toContain('经 SOCKS5 代理')
    expect(save).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    expect(host.textContent).not.toContain('经 SOCKS5 代理')
    save.mockResolvedValue(direct)
    await click('保存')
    expect(save).toHaveBeenCalledWith(direct)
  })

  it('选择本机已有的免密主机后用其地址和密钥连接', async () => {
    vi.mocked(call).mockResolvedValue({ defaultKeyPath: '/k/id', hosts: [
      { source: 'config', name: 'web', host: '10.0.0.2', port: 2222, username: 'deploy', keyPath: '/k/web' },
      { source: 'config', name: 'agent', host: '10.0.0.3', port: 22, username: 'me' },
      { source: 'known', name: '10.0.0.4', host: '10.0.0.4', port: 22, keyPath: '/k/id' },
    ] })
    await render()
    await fill('[type="password"]', 'test-password')
    await choose('使用本机已有的免密主机', '0')
    await click('保存并连接')
    expect(test).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'web', host: '10.0.0.2', port: 2222, username: 'deploy', auth: { kind: 'key', keyPath: '/k/web' },
    }), { remember: true })
    await choose('使用本机已有的免密主机', '1')
    await click('测试连接')
    expect(test).toHaveBeenLastCalledWith(expect.objectContaining({ host: '10.0.0.3', auth: { kind: 'agent' } }), { remember: true })
    await choose('使用本机已有的免密主机', '2')
    await click('测试连接')
    expect(test).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'me@10.0.0.4', host: '10.0.0.4', auth: { kind: 'key', keyPath: '/k/id' },
    }), { remember: true })
  })

  it('切换到私钥文件时带出本机默认密钥', async () => {
    vi.mocked(call).mockResolvedValue({ hosts: [], defaultKeyPath: '/k/id' })
    await render()
    expect(host.querySelector('select[aria-label="使用本机已有的免密主机"]')).toBeNull()
    await choose('认证方式', 'key')
    expect(host.querySelector<HTMLInputElement>('[placeholder="私钥路径"]')?.value).toBe('/k/id')
  })

  it('从新建表单取消勾选时直接完成 SSH 连接', async () => {
    await render()
    await fill('[placeholder="主机"]', ssh.host)
    await act(() => autoDirect()?.click())
    await click('保存并连接')

    expect(host.textContent).not.toContain('确认开启直连加速')
    expect(enableDirect).not.toHaveBeenCalled()
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(ssh, { remember: true }, false)
  })

  it('新 SSH 测试失败时保留表单和输入，重试通过后才保存', async () => {
    test.mockRejectedValueOnce(new Error('认证失败'))
    await render()
    await fill('[placeholder="主机"]', ssh.host)
    await click('保存并连接')

    expect(host.textContent).toContain('认证失败')
    expect(save).not.toHaveBeenCalled()
    expect(enableDirect).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(host.querySelector<HTMLInputElement>('[placeholder="主机"]')?.value).toBe(ssh.host)

    await click('保存并连接')
    expect(save).toHaveBeenCalledOnce()
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it('测试结果显示在滚动区之外，成功和失败都不会被底栏挡住', async () => {
    await render(ssh)
    await click('测试连接')
    expect(host.textContent).toContain('连接成功')
    expect(host.querySelector('form')?.textContent).not.toContain('连接成功')

    test.mockRejectedValueOnce(new Error('认证失败'))
    await click('测试连接')
    expect(host.textContent).not.toContain('连接成功')
    expect(host.textContent).toContain('认证失败')
    expect(host.querySelector('form')?.textContent).not.toContain('认证失败')
  })

  it('试连缺少 Node 的 Windows 主机时，可复制实际安装命令', async () => {
    test.mockRejectedValueOnce(sshNodeInstallHint('Windows', '远端缺少 Node.js'))
    vi.mocked(copyText).mockResolvedValue(true)
    await render()
    await fill('[placeholder="主机"]', ssh.host)
    await click('测试连接')

    expect(host.textContent).toContain('远端需要 Node.js')
    expect(host.textContent).not.toContain('winget install')
    await click('复制命令')
    expect(copyText).toHaveBeenCalledExactlyOnceWith('winget install --id OpenJS.NodeJS.LTS --exact --source winget --scope machine')
    expect(host.textContent).toContain('已复制')
    expect(save).not.toHaveBeenCalled()
  })

  it('编辑已有连接时可确认手动开启，并直接显示开启状态', async () => {
    await render(ssh)
    await click('开启直连加速')
    expect(enableDirect).not.toHaveBeenCalled()
    await click('确认并开启')

    expect(enableDirect).toHaveBeenCalledExactlyOnceWith({ id: ssh.id, listen: '47390', host: ssh.host, allowPublic: false })
    expect(host.textContent).toContain('关闭直连加速')
    expect(onSaved).not.toHaveBeenCalled()
  })
})
