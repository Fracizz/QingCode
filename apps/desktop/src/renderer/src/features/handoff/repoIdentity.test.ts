import { expect, it } from 'vitest'
import { repoIdentities, repoIdentity } from './repoIdentity'

it('同一仓库的不同写法得到相同标识', () => {
  for (const url of [
    'https://github.com/Acme/App.git', 'https://github.com/acme/app/', 'git@github.com:acme/app.git',
    'ssh://git@github.com:22/acme/app.git', 'github.com:acme/app', 'git://github.com/acme/app',
  ]) expect(repoIdentity(url)).toBe('github.com/acme/app')
  // 自建服务的 HTTP 与 SSH 端口不同。
  expect(repoIdentity('ssh://git@10.0.0.5:2222/g/r.git')).toBe(repoIdentity('http://10.0.0.5:8080/g/r'))
})

it('本机路径不能跨主机比较', () => {
  for (const url of ['D:\\repo\\app', 'D:/repo/app', '/srv/git/app.git', '../app', 'file:///srv/app.git', '\\\\nas\\app', '']) {
    expect(repoIdentity(url)).toBeNull()
  }
  expect(repoIdentities([{ name: 'origin', url: 'git@a.com:x/y.git' }, { name: 'up', url: 'https://a.com/x/y' }, { name: 'l', url: '/x' }]))
    .toEqual(['a.com/x/y'])
})
