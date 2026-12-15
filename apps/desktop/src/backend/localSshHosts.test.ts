import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseKnownHosts, readLocalSshHosts } from './localSshHosts'

let home: string
const ssh = (name: string) => join(home, '.ssh', name)

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'qn-ssh-home-'))
  await mkdir(ssh('conf.d'), { recursive: true })
})
afterEach(() => rm(home, { recursive: true, force: true }))

it('没有 ~/.ssh 内容时返回空列表', async () => {
  expect(await readLocalSshHosts(home, 'me')).toEqual({ hosts: [] })
})

it('解析 Host、通配默认值、Include 与代理，密钥按配置、默认密钥、ssh-agent 依次选择', async () => {
  await writeFile(ssh('id_rsa'), '')
  await writeFile(ssh('id_ed25519'), '')
  await writeFile(ssh('work key'), '')
  await writeFile(ssh('conf.d/a.conf'), 'Host included\n  HostName 10.0.0.3\n')
  await writeFile(ssh('config'), [
    'Include conf.d/*.conf',
    'Host dev dev2 # 不影响其它段',
    'Host web',
    '  HostName=%h.example.com',
    '  Port 2222',
    '  User deploy',
    '  IdentityFile "~/.ssh/work key"',
    'Host agent-only',
    '  IdentityFile ~/.ssh/missing.pub',
    'Host inner',
    '  ProxyJump web',
    'Match exec "touch should-not-run"',
    '  User wrong',
    'Host *',
    '  User fallback',
    '  Port 22',
  ].join('\r\n'))
  const { hosts, defaultKeyPath } = await readLocalSshHosts(home, 'me')
  expect(defaultKeyPath).toBe(ssh('id_ed25519'))
  const byName = Object.fromEntries(hosts.map((item) => [item.name, item]))
  expect(Object.keys(byName)).toEqual(['included', 'dev', 'dev2', 'web', 'agent-only', 'inner'])
  expect(byName.included).toEqual({ source: 'config', name: 'included', host: '10.0.0.3', port: 22, username: 'fallback', keyPath: ssh('id_ed25519') })
  expect(byName.web).toEqual({ source: 'config', name: 'web', host: 'web.example.com', port: 2222, username: 'deploy', keyPath: ssh('work key') })
  expect(byName['agent-only']).not.toHaveProperty('keyPath')
  expect(byName.inner).toMatchObject({ proxied: true })
})

it('known_hosts 仅在有默认密钥时列出，并排除配置里已有的地址', async () => {
  await writeFile(ssh('config'), 'Host box\n  HostName 10.0.0.1\n')
  await writeFile(ssh('known_hosts'), '10.0.0.1 ssh-ed25519 A\n10.0.0.2 ssh-ed25519 B\n')
  expect((await readLocalSshHosts(home, 'me')).hosts).toEqual([
    { source: 'config', name: 'box', host: '10.0.0.1', port: 22, username: 'me' },
  ])
  await writeFile(ssh('id_rsa'), '')
  expect((await readLocalSshHosts(home, 'me')).hosts[1]).toEqual(
    { source: 'known', name: '10.0.0.2', host: '10.0.0.2', port: 22, keyPath: ssh('id_rsa') })
})

it('known_hosts 去重并跳过哈希、通配符与标记行', () => {
  expect(parseKnownHosts([
    'a,10.0.0.1 ssh-rsa A', 'a ssh-ed25519 B', '[b]:2200 ssh-rsa C', '|1|x|y ssh-rsa D',
    '*.example.com ssh-rsa E', '@revoked c ssh-rsa F', '# 注释', '',
  ].join('\n'))).toEqual([{ host: 'a', port: 22 }, { host: 'b', port: 2200 }])
})
