import { expect, it } from 'vitest'
import { mirrorPath, normalizeRemoteUrl, pickMirror, remotesMatch } from './delegationMirror'

it('远端地址归一化：协议、用户名、端口、.git 后缀、末尾斜杠和主机大小写', () => {
  const key = 'github.com/team/app'
  for (const url of [
    'git@github.com:team/app.git', 'https://github.com/team/app', 'https://user:token@GitHub.com/team/app.git/',
    'ssh://git@github.com:22/team/app.git', 'git://github.com/team//app', ' http://github.com/team/app?x=1#y ',
  ]) expect(normalizeRemoteUrl(url)).toBe(key)
  expect(normalizeRemoteUrl('git@[2001:db8::1]:team/app.git')).toBeUndefined()
  expect(normalizeRemoteUrl('ssh://git@[2001:db8::1]:22/team/app.git')).toBe('2001:db8::1/team/app')
  // 路径大小写有意义，不同仓库不能被合并。
  expect(normalizeRemoteUrl('https://github.com/Team/App')).not.toBe(key)
  expect(normalizeRemoteUrl('https://github.com/team/other')).not.toBe(key)
})

it('本地路径、file 地址和空值不参与跨机匹配', () => {
  for (const url of ['/srv/git/app.git', 'C:\\repos\\app', 'C:/repos/app', 'file:///srv/app.git', '../app', '', 'https://github.com/', 'git@github.com:'])
    expect(normalizeRemoteUrl(url)).toBeUndefined()
  expect(remotesMatch([{ name: 'origin', url: '/srv/app.git' }], [{ name: 'origin', url: '/srv/app.git' }])).toBe(false)
})

it('任一远端相同即视为同一仓库', () => {
  const source = [{ name: 'origin', url: 'git@host.test:a/b.git' }, { name: 'fork', url: 'https://host.test/me/b' }]
  expect(remotesMatch(source, [{ name: 'upstream', url: 'https://HOST.test/a/b.git' }])).toBe(true)
  expect(remotesMatch(source, [{ name: 'origin', url: 'https://host.test/a/c' }])).toBe(false)
  expect(remotesMatch(source, [])).toBe(false)
})

it('子目录按镜像所在平台映射', () => {
  expect(mirrorPath('/home/dev/app', '', false)).toBe('/home/dev/app')
  expect(mirrorPath('/home/dev/app', 'apps/web', false)).toBe('/home/dev/app/apps/web')
  expect(mirrorPath('D:\\code\\app', 'apps/web', true)).toBe('D:\\code\\app\\apps\\web')
})

it('选择镜像项目：匹配远端并映射子目录，映射结果须仍在项目内', () => {
  const remotes = [{ name: 'origin', url: 'git@host.test:a/b.git' }]
  const projects = [
    { name: 'Other', path: '/w/other', root: '/w/other', windows: false, remotes: [{ name: 'origin', url: 'https://host.test/a/other' }] },
    { name: 'Web', path: '/w/app/apps/web', root: '/w/app', windows: false, remotes: [{ name: 'origin', url: 'https://host.test/a/b' }] },
    { name: 'App', path: '/w/app', root: '/w/app', windows: false, remotes: [{ name: 'origin', url: 'https://host.test/a/b.git' }] },
  ]
  const within = ({ path: project }: { path: string }, path: string) => path === project || path.startsWith(project + '/')
  // 项目只是仓库的子目录时，仓库根不在项目内，跳过它而选后面的完整项目。
  expect(pickMirror({ remotes, prefix: '' }, projects, within)).toMatchObject({ path: '/w/app', projectName: 'App' })
  expect(pickMirror({ remotes, prefix: 'apps/web' }, projects, within)).toMatchObject({ path: '/w/app/apps/web', projectName: 'Web' })
  expect(pickMirror({ remotes: [{ name: 'o', url: 'https://x.test/y/z' }], prefix: '' }, projects, within)).toBeUndefined()
})
