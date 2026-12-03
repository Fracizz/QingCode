import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseBrowserCredentialCsv } from './browserCredentialCsv'
import { BrowserCredentials } from './browserCredentials'

const fake = vi.hoisted(() => ({ directory: '', records: new Map<string, string>(), available: true }))
vi.mock('electron', () => ({
  app: { getPath: () => fake.directory },
  safeStorage: {
    getSelectedStorageBackend: () => 'gnome_libsecret',
    isAsyncEncryptionAvailable: async () => fake.available,
    encryptStringAsync: async (text: string) => {
      const key = `encrypted-${fake.records.size}`
      fake.records.set(key, text)
      return Buffer.from(key)
    },
    decryptStringAsync: async (encoded: Buffer) => ({ result: fake.records.get(encoded.toString()) }),
  },
}))

it('原子保存账号，隔离 SSH 目标和网站，列表不返回密码', async () => {
  fake.directory = await mkdtemp(join(tmpdir(), 'qn-browser-credentials-'))
  const origin = 'http://localhost:5173'
  const vault = new BrowserCredentials()
  try {
    const [[first], [second]] = await Promise.all([
      vault.save('first', { origin, username: 'test-account', password: 'fixture-one' }),
      vault.save('second', { origin, username: 'other-account', password: 'fixture-two' }),
    ])
    expect(first).toEqual({ id: expect.any(String), origin, username: 'test-account' })
    expect(await vault.find('second', origin, first!.id)).toBeUndefined()
    expect(await vault.find('first', 'http://localhost:5174', first!.id)).toBeUndefined()
    await vault.save('first', { ...first!, username: 'updated', password: '' })
    expect(await vault.find('first', origin, first!.id)).toMatchObject({ username: 'updated', password: 'fixture-one' })
    await expect(vault.save('first', { ...first!, origin: 'https://different.test', password: '' })).rejects.toThrow()
    expect(await vault.remove('first', [first!.id])).toEqual([])
    expect(await vault.list('second')).toEqual([second])
    const file = join(fake.directory, 'browser-credentials.enc')
    const ciphertext = await readFile(file, 'utf8')
    expect(Buffer.from(ciphertext, 'base64').toString()).toMatch(/^encrypted-\d+$/)
    fake.available = false
    await expect(vault.save('first', { origin, username: 'unavailable', password: 'fixture-three' })).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(ciphertext)
  } finally {
    fake.available = true
    fake.records.clear()
    await rm(fake.directory, { recursive: true, force: true })
  }
})

it('读取浏览器 CSV 的 BOM、可选列、引用及换行，拒绝错误表头和未闭合的引用', () => {
  expect(parseBrowserCredentialCsv(
    '\ufeffname,url,username,password,note\r\n' +
    '开发站,https://example.test/login," account,测试 ","  fixture""secret  ","two\r\nlines"\r\n' +
    'Truncated,https://other.test\r\n\r\n',
  )).toEqual([
    { origin: 'https://example.test/login', username: ' account,测试 ', password: '  fixture"secret  ' },
    null,
  ])
  expect(() => parseBrowserCredentialCsv('url,username\nhttps://example.test,test')).toThrow()
  expect(() => parseBrowserCredentialCsv('url,url,username,password')).toThrow()
  expect(() => parseBrowserCredentialCsv('url,username,password\nhttps://example.test,test,"open')).toThrow()
})

it('预览只返回账号，按目标批量导入、跳过或更新重复项并批量删除', async () => {
  fake.directory = await mkdtemp(join(tmpdir(), 'qn-browser-import-'))
  const origin = 'https://dev.test'
  const csv = join(fake.directory, 'passwords.csv')
  const vault = new BrowserCredentials()
  try {
    const [existing] = await vault.save('local', { origin, username: 'owner', password: 'fixture-old' })
    const [remote] = await vault.save('ssh-test', { origin, username: 'owner', password: 'fixture-remote' })
    const file = join(fake.directory, 'browser-credentials.enc')
    const before = await readFile(file, 'utf8')
    await writeFile(csv, [
      'name,url,username,password',
      'Dev,https://dev.test/first,owner,fixture-superseded',
      'Dev,https://dev.test/latest,owner,fixture-new',
      'Staging,https://staging.test,,fixture-password-only',
      'Skip,file:///test,skip,fixture-not-a-site',
      'Skip,https://example.test,skip,',
    ].join('\n'))

    const preview = await vault.previewCsv('local', csv)
    expect(preview).toEqual({
      id: expect.any(String), ignored: 3,
      entries: [
        { id: expect.any(String), origin, username: 'owner' },
        { id: expect.any(String), origin: 'https://staging.test', username: '' },
      ],
    })
    expect(await readFile(file, 'utf8')).toBe(before)
    const ids = preview.entries.map(({ id }) => id)
    await expect(vault.importCsv('ssh-test', preview.id, ids, true)).rejects.toThrow()
    await expect(vault.importCsv('local', preview.id, [remote!.id], true)).rejects.toThrow()
    const result = await vault.importCsv('local', preview.id, ids, false)
    expect(result).toEqual({ accounts: [existing, preview.entries[1]], added: 1, updated: 0, skipped: 1 })
    expect(await vault.find('local', origin, existing!.id)).toMatchObject({ password: 'fixture-old' })

    const retry = await vault.previewCsv('local', csv)
    fake.available = false
    const afterFirstImport = await readFile(file, 'utf8')
    await expect(vault.importCsv('local', retry.id, [retry.entries[0]!.id], true)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(afterFirstImport)
    fake.available = true
    const commit = vault.importCsv('local', retry.id, [retry.entries[0]!.id], true)
    await expect(vault.importCsv('local', retry.id, retry.entries.map((entry) => entry.id), true)).rejects.toThrow()
    expect(await commit).toMatchObject({ added: 0, updated: 1, skipped: 0 })
    expect(await vault.find('local', origin, existing!.id)).toMatchObject({ password: 'fixture-new' })
    expect(await vault.find('ssh-test', origin, remote!.id)).toMatchObject({ password: 'fixture-remote' })
    expect(await vault.remove('local', [...result.accounts.map((account) => account.id), remote!.id])).toEqual([])
    expect(await vault.list('ssh-test')).toEqual([remote])

    const canceled = await vault.previewCsv('local', csv)
    vault.discardCsv('local', canceled.id)
    await expect(vault.importCsv('local', canceled.id, [canceled.entries[0]!.id], false)).rejects.toThrow()
  } finally {
    fake.available = true
    fake.records.clear()
    await rm(fake.directory, { recursive: true, force: true })
  }
})
