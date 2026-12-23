import { afterEach, expect, it, vi } from 'vitest'
import type { CodexRpcLike } from '@qn/codex-client'
import { skillsKey, useSkills } from './skills'

const initial = useSkills.getState()
afterEach(() => useSkills.setState(initial, true))

const reply = (...names: string[]) => ({ data: [{ cwd: '/new', errors: [], skills: names.map((name) => ({ name, description: '', path: `/${name}`, scope: 'repo', enabled: true })) }] })

it('再次打开菜单时重新扫描，能看到首次读取后才加入的技能，读取失败时保留已有技能', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(reply('late'))
    .mockRejectedValueOnce(new Error('timeout'))
  const rpc = { request } as unknown as CodexRpcLike
  const key = skillsKey('local', 'codex', '/new')
  const names = () => useSkills.getState().lists[key]?.items.map(({ name }) => name)
  const { load } = useSkills.getState()

  await load(key, '/new', rpc)
  expect(names()).toEqual([])
  await load(key, '/new', rpc)
  expect(request).toHaveBeenCalledTimes(1)
  await load(key, '/new', rpc, true)
  expect(request).toHaveBeenLastCalledWith('skills/list', { cwds: ['/new'], forceReload: true })
  expect(names()).toEqual(['late'])
  await load(key, '/new', rpc, true)
  expect(names()).toEqual(['late'])
  expect(useSkills.getState().lists[key]?.error).toBeTruthy()
})
