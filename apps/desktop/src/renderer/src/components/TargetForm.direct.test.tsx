// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SshTarget } from '../../../shared/backendApi'
import { sshNodeInstallHint } from '../../../shared/sshNodeInstall'
import { copyText } from '../lib/clipboard'
import { useTargets } from '../store/targets'
import { TargetForm } from './TargetForm'
import type { Checkbox, ErrorNote, Modal } from './ui'

vi.mock('../lib/cn', () => ({ cn: (...classes: unknown[]) => classes.filter(Boolean).join(' ') }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))
vi.mock('./primitives', () => ({ Select: () => null }))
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

  const render = (initial?: SshTarget) => act(() => root.render(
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

  it('默认优先使用 Agent CLI X，连接测试显示实际使用的中转', async () => {
    test.mockResolvedValue({ os: 'Linux', nodeVersion: '26', sshRoute: 'agent-cli-x' })
    await render(ssh)
    const preferred = Array.from(host.querySelectorAll('label'))
      .find((label) => label.textContent?.trim() === '优先使用 Agent CLI X')?.querySelector('input')
    expect(preferred?.checked).toBe(true)
    expect(host.textContent).toContain('留空按主机地址匹配本机已登记的 peer')
    await click('测试连接')
    expect(host.textContent).toContain('Linux · Node 26 · Agent CLI X')
  })

  it.each([
    ['agent-cli-x-bundled', '内置 Agent CLI X'],
    ['no-peer', 'Agent CLI X 已就绪，未匹配到此主机的 peer'],
    ['missing', '本机未找到 Agent CLI X'],
  ])('连接测试报告 Agent CLI X 状态 %s', async (sshRoute, label) => {
    test.mockResolvedValue({ os: 'Linux', nodeVersion: '26', sshRoute })
    await render(ssh)
    await click('测试连接')
    expect(host.textContent).toContain(label)
  })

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
