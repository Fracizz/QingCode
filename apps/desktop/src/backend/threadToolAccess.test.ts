import { expect, it } from 'vitest'
import { scopedThreadParams } from './threadToolAccess'

it('rejects unknown, hidden and untrusted search roots and ignores client config directories', () => {
  const projects = [{ path: '/ok', trusted: true }, { path: '/hidden', trusted: true, hidden: true }, { path: '/untrusted' }]
  const input = { searchId: 'a', query: 'test', cwds: ['/ok'], codexHome: '/other', claudeConfigDir: '/other' }
  expect(scopedThreadParams('thread.search', input, projects, { codex: { configDir: '/configured' } }))
    .toMatchObject({ codexHome: '/configured', claudeConfigDir: undefined })
  for (const cwd of ['/ok/..', '/hidden', '/untrusted', '/other']) {
    expect(() => scopedThreadParams('thread.search', { ...input, cwds: ['/ok', cwd] }, projects)).toThrow()
    expect(() => scopedThreadParams('git.workspaceInfo', { cwd }, projects)).toThrow()
    expect(() => scopedThreadParams('git.pr.status', { cwd }, projects)).toThrow()
    expect(() => scopedThreadParams('git.worktree.landed', { cwd }, projects)).toThrow()
  }
})
