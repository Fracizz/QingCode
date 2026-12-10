import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import { withFileMutation, writeFileAtomically } from '../backend/fileMutation'
import type { BrowserCredential, BrowserCredentialImport, BrowserCredentialImportResult, BrowserCredentialInput } from '../shared/browserPreview'
import { parseBrowserCredentialCsv } from './browserCredentialCsv'

type SavedCredential = BrowserCredential & { target: string; password: string }
const MAX_CSV_BYTES = 4 * 1024 * 1024
const IMPORT_TIMEOUT = 10 * 60_000

function accountKey(origin: string, username: string): string {
  return JSON.stringify([origin, username])
}

async function readCsv(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (stat.size > MAX_CSV_BYTES || !stat.isFile()) throw new Error('Invalid browser credentials CSV file')
    const chunks: Buffer[] = []
    for await (const chunk of handle.createReadStream({ end: MAX_CSV_BYTES, autoClose: false })) chunks.push(chunk as Buffer)
    const content = Buffer.concat(chunks)
    if (content.length > MAX_CSV_BYTES) throw new Error('Browser credentials CSV is too large')
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } finally {
    await handle.close()
  }
}

export function browserCredentialTarget(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null
}

export function browserCredentialOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.port !== '0' ? url.origin : null
  } catch {
    return null
  }
}

function parseInput(input: unknown): BrowserCredentialInput | null {
  if (typeof input !== 'object' || !input) return null
  const { id, origin, username, password } = input as Partial<BrowserCredentialInput>
  const site = browserCredentialOrigin(origin)
  if (!site || typeof username !== 'string' || username.length > 512 ||
    typeof password !== 'string' || password.length > 4096 || (id !== undefined && (typeof id !== 'string' || id.length !== 36))) return null
  return { id, origin: site, username, password }
}

export class BrowserCredentials {
  private staged: { id: string; target: string; entries: SavedCredential[]; busy: boolean; timeout: ReturnType<typeof setTimeout> } | null = null

  private get file() { return join(app.getPath('userData'), 'browser-credentials.enc') }

  private async checkEncryption() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
      (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error('Browser credential encryption is unavailable')
    }
  }

  private async read(): Promise<SavedCredential[]> {
    const encoded = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (encoded === null) return []
    await this.checkEncryption()
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(encoded, 'base64'))
    return JSON.parse(result) as SavedCredential[]
  }

  private summaries(records: SavedCredential[], target: string): BrowserCredential[] {
    return records.filter((record) => record.target === target).map(({ id, origin, username }) => ({ id, origin, username }))
  }

  private mutate(target: string, update: (records: SavedCredential[]) => SavedCredential[]): Promise<BrowserCredential[]> {
    return withFileMutation(this.file, async () => {
      const current = await this.read()
      const records = update(current)
      if (records === current) return this.summaries(current, target)
      await this.checkEncryption()
      const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(records))
      await writeFileAtomically(this.file, encrypted.toString('base64'))
      return this.summaries(records, target)
    })
  }

  async list(target: string): Promise<BrowserCredential[]> {
    return this.summaries(await this.read(), target)
  }

  save(target: string, value: unknown): Promise<BrowserCredential[]> {
    const input = parseInput(value)
    if (!input) throw new Error('Invalid browser credential')
    const { id, origin, username, password } = input
    return this.mutate(target, (records) => {
      const current = records.find((record) => record.target === target && record.id === id)
      if (id && !current) throw new Error('Browser credential was removed')
      const secret = password || current?.password
      if (!secret) throw new Error('A password is required')
      if (current && current.origin !== origin && !password) throw new Error('Changing the site requires a password')
      if (records.some((record) => record.target === target && record.origin === origin && record.username === username && record !== current)) {
        throw new Error('Browser credential already exists')
      }
      const saved = { id: id ?? randomUUID(), target, origin, username, password: secret }
      return current ? records.map((record) => record === current ? saved : record) : [...records, saved]
    })
  }

  remove(target: string, ids: string[]): Promise<BrowserCredential[]> {
    const selection = new Set(ids)
    return this.mutate(target, (records) => {
      const kept = records.filter((record) => record.target !== target || !selection.has(record.id))
      return kept.length === records.length ? records : kept
    })
  }

  async previewCsv(target: string, path: string): Promise<BrowserCredentialImport> {
    await this.checkEncryption()
    const rows = parseBrowserCredentialCsv(await readCsv(path))
    const unique = new Map<string, SavedCredential>()
    for (const row of rows) {
      const input = parseInput(row)
      if (!input?.password) continue
      const { origin, username, password } = input
      const key = accountKey(origin, username)
      // 同一文件里有重复账号时，保留最后一条有效记录。
      unique.set(key, { id: unique.get(key)?.id ?? randomUUID(), origin, username, password, target })
    }
    const id = randomUUID()
    const entries = [...unique.values()]
    if (this.staged) clearTimeout(this.staged.timeout)
    this.staged = null
    if (entries.length) {
      const timeout = setTimeout(() => this.discardCsv(target, id), IMPORT_TIMEOUT)
      timeout.unref()
      this.staged = { id, target, entries, busy: false, timeout }
    }
    return { id, entries: this.summaries(entries, target), ignored: rows.length - entries.length }
  }

  discardCsv(target: string, id: string): void {
    if (this.staged?.id !== id || this.staged.target !== target) return
    clearTimeout(this.staged.timeout)
    this.staged = null
  }

  async importCsv(target: string, id: string, ids: string[], replace: boolean): Promise<BrowserCredentialImportResult> {
    const staged = this.staged
    if (!staged || staged.id !== id || staged.target !== target || staged.busy) throw new Error('Browser credentials CSV preview is unavailable')
    const selection = new Set(ids)
    const entries = staged.entries.filter((entry) => selection.has(entry.id))
    if (!entries.length || entries.length !== selection.size) throw new Error('Invalid browser credentials CSV selection')
    staged.busy = true
    try {
      const result = await this.applyImport(target, staged, entries, replace)
      this.discardCsv(target, id)
      return result
    } finally {
      staged.busy = false
    }
  }

  private async applyImport(
    target: string, staged: NonNullable<BrowserCredentials['staged']>, entries: SavedCredential[], replace: boolean,
  ): Promise<BrowserCredentialImportResult> {
    let added = 0
    let updated = 0
    const accounts = await this.mutate(target, (records) => {
      if (this.staged !== staged) throw new Error('Browser credentials CSV preview expired')
      const merged = records.slice()
      const positions = new Map<string, number>()
      records.forEach((record, index) => {
        if (record.target === target) positions.set(accountKey(record.origin, record.username), index)
      })
      for (const entry of entries) {
        const index = positions.get(accountKey(entry.origin, entry.username))
        if (index === undefined) {
          merged.push(entry)
          added++
        } else if (replace && merged[index]!.password !== entry.password) {
          merged[index] = { ...entry, id: merged[index]!.id }
          updated++
        }
      }
      return added || updated ? merged : records
    })
    return { accounts, added, updated, skipped: entries.length - added - updated }
  }

  async find(target: string, origin: string, id: string): Promise<SavedCredential | undefined> {
    return withFileMutation(this.file, async () => (await this.read()).find((record) => record.target === target && record.origin === origin && record.id === id))
  }

  async findAccount(target: string, origin: string, username: string): Promise<SavedCredential | undefined> {
    return withFileMutation(this.file, async () => (await this.read()).find((record) => record.target === target && record.origin === origin && record.username === username))
  }
}
