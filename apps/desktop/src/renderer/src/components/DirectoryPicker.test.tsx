// @vitest-environment jsdom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BackendCallError, call } from '../lib/backend'
import { DirectoryPicker } from './DirectoryPicker'
import type { Checkbox, EmptyState, ErrorNote, IconButton, Modal } from './ui'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/backend')>()),
  call: vi.fn(),
}))

vi.mock('./ui', () => ({
  Modal: ({ children, footer }: ComponentProps<typeof Modal>) => <section>{children}{footer}</section>,
  Checkbox: ({ checked, disabled, onChange, children }: ComponentProps<typeof Checkbox>) => (
    <label><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />{children}</label>
  ),
  EmptyState: ({ children }: ComponentProps<typeof EmptyState>) => <div>{children}</div>,
  ErrorNote: ({ message }: ComponentProps<typeof ErrorNote>) => message ? <div role="alert">{message}</div> : null,
  IconButton: ({ label, size: _size, ...props }: ComponentProps<typeof IconButton>) => <button aria-label={label} {...props} />,
  Spinner: () => null,
}))

const request = vi.mocked(call)
const confirm = vi.fn()
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  request.mockReset()
  confirm.mockReset()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const button = (label: string) => {
  const control = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  if (!control) throw new Error('未找到操作按钮 ' + label)
  return control
}

const click = (label: string) => act(() => button(label).click())

const fill = (selector: string, value: string) => act(() => {
  const field = host.querySelector<HTMLInputElement>(selector)
  if (!field) throw new Error('未找到输入框 ' + selector)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})

const list = (path: string, ...names: string[]) => ({
  path,
  entries: names.map((name) => ({ name, kind: 'dir' })),
})

const render = (targetId: string, path: string, ...names: string[]) => {
  request.mockResolvedValueOnce({ path }).mockResolvedValueOnce(list(path, ...names))
  return act(() => root.render(<DirectoryPicker targetId={targetId} onClose={vi.fn()} onConfirm={confirm} />))
}

it('Windows 默认打开 C 盘之外的第一个盘，仍可切换到 C 盘', async () => {
  request.mockResolvedValueOnce({ path: 'C:\\Users\\test', drives: ['C:\\', 'E:\\', 'F:\\'] })
    .mockResolvedValueOnce(list('E:\\', 'code'))
  await act(() => root.render(<DirectoryPicker targetId="local" onClose={vi.fn()} onConfirm={confirm} />))
  expect(request).toHaveBeenNthCalledWith(2, 'server.req', {
    targetId: 'local', method: 'fs.list', params: { path: 'E:\\', dirsOnly: true },
  })
  expect(button('E:').getAttribute('aria-current')).toBe('true')

  request.mockResolvedValueOnce(list('C:\\', 'Users'))
  await click('C:')
  expect(button('Users')).toBeTruthy()
  await click('选择当前目录')
  expect(confirm).toHaveBeenCalledExactlyOnceWith('C:\\')
})

it('Windows 只有 C 盘时从主目录开始，不显示磁盘切换', async () => {
  request.mockResolvedValueOnce({ path: 'C:\\Users\\test', drives: ['C:\\'] })
    .mockResolvedValueOnce(list('C:\\Users\\test', 'code'))
  await act(() => root.render(<DirectoryPicker targetId="local" onClose={vi.fn()} onConfirm={confirm} />))
  expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('C:\\Users\\test')
  expect(host.querySelector('[aria-label="切换磁盘"]')).toBeNull()
})

it('Linux root 用户从 /home 开始，/home 不可读时退回主目录', async () => {
  request.mockResolvedValueOnce({ path: '/root' }).mockResolvedValueOnce(list('/home', 'code'))
  await act(() => root.render(<DirectoryPicker targetId="ssh-a" onClose={vi.fn()} onConfirm={confirm} />))
  expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('/home')

  request.mockResolvedValueOnce({ path: '/root' })
    .mockRejectedValueOnce(new BackendCallError('not_found', 'ENOENT'))
    .mockResolvedValueOnce(list('/root', 'app'))
  await act(() => root.render(<DirectoryPicker targetId="ssh-b" onClose={vi.fn()} onConfirm={confirm} />))
  expect(host.querySelector<HTMLInputElement>('input')?.value).toBe('/root')
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(button('app')).toBeTruthy()
})

it('可跨目录勾选多个项目，只勾选一个时按单个目录处理', async () => {
  const confirmMany = vi.fn()
  request.mockResolvedValueOnce({ path: '/home/dev' }).mockResolvedValueOnce(list('/home/dev', 'api', 'more'))
  await act(() => root.render(
    <DirectoryPicker targetId="ssh" onClose={vi.fn()} onConfirm={confirm} onConfirmMany={confirmMany} />,
  ))
  const check = (name: string) => act(() => [...host.querySelectorAll('label')]
    .find((item) => item.textContent === '勾选 ' + name)!.querySelector('input')!.click())
  await check('api')
  await click('选择勾选的目录')
  expect(confirm).toHaveBeenCalledExactlyOnceWith('/home/dev/api')

  request.mockResolvedValueOnce(list('/home/dev/more', 'web'))
  await click('more')
  await check('web')
  expect(host.querySelector('[role="status"]')?.textContent).toBe('已选 2 项')
  await click('选择勾选的目录')
  expect(confirmMany).toHaveBeenCalledExactlyOnceWith(['/home/dev/api', '/home/dev/more/web'])

  await click('清空勾选')
  expect(button('选择当前目录')).toBeTruthy()
})

it('盘符后缺少斜杠时提示完整路径格式，修正后可进入目录', async () => {
  await render('ssh-windows', 'C:\\Users\\test', '原目录')
  const field = 'input[placeholder^="目录绝对路径"]'
  await fill(field, 'd:coe')
  await click('转到')
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('请在盘符后加斜杠，例如 D:\\code。')
  expect(button('原目录')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  await click('选择当前目录')
  expect(confirm).not.toHaveBeenCalled()

  const corrected = 'D:\\code'
  await fill(field, corrected)
  expect(host.querySelector('[role="alert"]')).toBeNull()
  request.mockResolvedValueOnce(list(corrected, '项目'))
  await click('转到')
  expect(button('项目')).toBeTruthy()
  await click('选择当前目录')
  expect(confirm).toHaveBeenCalledExactlyOnceWith(corrected)
})

it.each([
  ['internal', "ENOENT: no such file or directory, scandir '/projects/missing'", '找不到该目录，请检查路径是否正确。'],
  ['internal', "ENOTDIR: not a directory, scandir '/projects/file.txt'", '路径中包含文件，请检查各级目录。'],
  ['permission', 'Access denied', '无法读取该目录，请检查访问权限。'],
])('读取目录失败时显示可操作的提示（%s，%s）', async (code, message, expected) => {
  await render('local', '/projects')
  const field = 'input[placeholder^="目录绝对路径"]'
  const path = '/projects/new-path'
  await fill(field, path)
  request.mockRejectedValueOnce(new BackendCallError(code, message))
  await click('转到')
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(expected)
  expect(host.textContent).not.toContain('没有子目录')
  expect(host.querySelector<HTMLInputElement>(field)?.value).toBe(path)
})

it('按当前目录中已加载的子目录名筛选，清空或进入子目录后恢复完整列表', async () => {
  const path = '/projects'
  request.mockResolvedValueOnce({ path }).mockResolvedValueOnce({
    path,
    entries: [
      ...list(path, 'QingCode', 'other').entries,
      { name: 'qing.txt', kind: 'file' },
      { name: 'qing-link', kind: 'symlink' },
    ],
  })
  await act(() => root.render(<DirectoryPicker targetId="local" onClose={vi.fn()} onConfirm={confirm} />))
  const search = '[role="searchbox"]'
  await fill(search, '  qInG  ')
  expect([...host.querySelectorAll('button[data-directory]')].map((entry) => entry.textContent)).toEqual(['QingCode'])

  await fill(search, 'projects')
  expect(host.textContent).toContain('没有匹配的子目录')
  expect(request).toHaveBeenCalledTimes(2)
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click())
  expect(button('other')).toBeTruthy()
  expect(document.activeElement).toBe(host.querySelector(search))

  await fill(search, 'qing')
  request.mockResolvedValueOnce(list('/projects/QingCode', 'src'))
  await click('QingCode')
  expect(request).toHaveBeenNthCalledWith(3, 'server.req', {
    targetId: 'local', method: 'fs.list', params: { path: '/projects/QingCode', dirsOnly: true },
  })
  expect(host.querySelector<HTMLInputElement>(search)?.value).toBe('')
  expect(button('src')).toBeTruthy()

  // 双击的第二下落在新列表上时不再进入下一级。
  await act(() => button('src').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })))
  expect(request).toHaveBeenCalledTimes(3)
})

it('在已浏览的本机目录中创建子目录，进入后可直接选为项目', async () => {
  await render('local', '/projects')
  await fill('input[placeholder^="目录绝对路径"]', '/尚未转到')
  await click('新建目录')
  await fill('[aria-label="目录名称"]', '新项目')
  request.mockResolvedValueOnce({}).mockResolvedValueOnce(list('/projects/新项目'))
  await click('创建')

  expect(request).toHaveBeenNthCalledWith(3, 'server.req', {
    targetId: 'local', method: 'fs.mkdir', params: { path: '/projects/新项目', recursive: false },
  })
  expect(request).toHaveBeenNthCalledWith(4, 'server.req', {
    targetId: 'local', method: 'fs.list', params: { path: '/projects/新项目', dirsOnly: true },
  })
  await click('选择当前目录')
  expect(confirm).toHaveBeenCalledExactlyOnceWith('/projects/新项目')
})

it('从目录行重命名 SSH 目标目录，刷新后显示新名称', async () => {
  const path = 'C:\\Users\\test'
  await render('ssh-windows', path, 'old')
  await fill('[role="searchbox"]', 'old')
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="重命名 old"]')!.click())
  expect(host.querySelector<HTMLInputElement>('[aria-label="新目录名称"]')?.value).toBe('old')
  await fill('[aria-label="新目录名称"]', 'new')
  request.mockResolvedValueOnce({}).mockResolvedValueOnce(list(path, 'new'))
  await click('保存')

  expect(request).toHaveBeenNthCalledWith(3, 'server.req', {
    targetId: 'ssh-windows', method: 'fs.rename', params: { from: path + '\\old', to: path + '\\new' },
  })
  expect(request).toHaveBeenNthCalledWith(4, 'server.req', {
    targetId: 'ssh-windows', method: 'fs.list', params: { path, dirsOnly: true },
  })
  expect(button('new')).toBeTruthy()
})

it('阻止路径片段和同名目录，服务端拒绝后保留名称以便重试', async () => {
  await render('local', '/projects', '已有目录')
  await click('新建目录')
  await fill('[aria-label="目录名称"]', '../outside')
  await click('创建')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('路径分隔符')
  await fill('[aria-label="目录名称"]', '已有目录')
  await click('创建')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('同名')
  expect(request).toHaveBeenCalledTimes(2)

  await fill('[aria-label="目录名称"]', '被占用')
  request.mockRejectedValueOnce(new BackendCallError('exists', '目标已存在'))
  await click('创建')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('同名')
  expect(host.querySelector<HTMLInputElement>('[aria-label="目录名称"]')?.value).toBe('被占用')
  expect(button('创建').disabled).toBe(false)
})
