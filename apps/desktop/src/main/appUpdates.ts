import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { app, ipcMain, net, type IncomingMessage, type WebContents } from 'electron'
import {
  findAppUpdate, isUpdateDownloadHost, updateChecksum,
  type AppUpdate, type UpdateAsset, type UpdateSource,
} from '../../../../packages/protocol/src/appUpdates'
import type { AppUpdateDownloadProgress, AppUpdateInstallResult } from '../shared/appUpdates'

const maxInstallerBytes = 512 * 1024 * 1024
type UpdateResponse = Readable & Pick<IncomingMessage, 'statusCode' | 'headers'>

function get(url: string, timeout: number, source?: UpdateSource): Promise<UpdateResponse> {
  const allowed = (url: string) => {
    try {
      const endpoint = new URL(url)
      return endpoint.protocol === 'https:' && !endpoint.port && !endpoint.username && !endpoint.password
        && (!source || isUpdateDownloadHost(endpoint.hostname, source))
    } catch {
      return false
    }
  }
  if (!allowed(url)) return Promise.reject(new Error('Invalid update URL'))
  return new Promise((resolve, reject) => {
    const request = net.request({ url, redirect: 'manual', credentials: 'omit' })
    request.setHeader('Cache-Control', 'no-cache')
    // 下载要按 content-length 核对大小，不压缩。发布列表走默认压缩，慢速网络下 Gitee 才来得及在超时前返回。
    if (source) request.setHeader('Accept-Encoding', 'identity')
    let redirects = 0
    let response: UpdateResponse | undefined
    const fail = (error: Error) => {
      clearTimeout(timer)
      reject(error)
      response?.destroy(error)
      request.abort()
    }
    const timer = setTimeout(() => fail(new Error('Update request timed out')), timeout)
    request.on('redirect', (_status, _method, nextUrl) => {
      if (source && ++redirects <= 5 && allowed(nextUrl)) request.followRedirect()
      else fail(new Error('Invalid update redirect'))
    })
    request.once('error', fail)
    request.once('response', (message) => {
      // Electron 的 IncomingMessage 在运行时是 Node Readable，类型声明只列出了 HTTP 成员。
      if (!(message instanceof Readable)) {
        fail(new Error('Invalid update response'))
        return
      }
      const stream = message
      stream.once('close', () => {
        clearTimeout(timer)
        if (!stream.readableEnded) request.abort()
      })
      stream.once('end', () => clearTimeout(timer))
      stream.once('error', () => clearTimeout(timer))
      if (stream.statusCode !== 200) {
        stream.destroy()
        fail(new Error('Update server returned an error'))
        return
      }
      response = stream
      resolve(stream)
    })
    request.end()
  })
}

async function readText(url: string, max: number, source?: UpdateSource): Promise<string> {
  const response = await get(url, 15_000, source)
  const decoder = new TextDecoder()
  let value = ''
  let total = 0
  try {
    for await (const chunk of response) {
      total += chunk.byteLength
      if (total > max) throw new Error('Update metadata is too large')
      value += decoder.decode(chunk, { stream: true })
    }
    return value + decoder.decode()
  } finally {
    response.destroy()
  }
}

async function installerChecksum(asset: UpdateAsset): Promise<string> {
  const digest = asset.sha256 ?? (asset.checksumUrl
    ? updateChecksum(await readText(asset.checksumUrl, 64 * 1024, asset.source), asset.name)
    : undefined)
  if (!digest) throw new Error('Missing installer checksum')
  return digest
}

async function downloadInstaller(asset: UpdateAsset, file: string, report: (progress: AppUpdateDownloadProgress) => void) {
  const sha256 = await installerChecksum(asset)
  let total = asset.size
  const output = await open(file, 'wx', 0o600)
  const hash = createHash('sha256')
  let received = 0
  let reportedAt = 0
  try {
    for (const part of asset.parts ?? [asset]) {
      const response = await get(part.url, 10 * 60_000, asset.source)
      const length = Number(response.headers['content-length'])
      const partSize = part.size ?? (Number.isSafeInteger(length) && length > 0 ? length : undefined)
      if (!asset.parts) total ??= partSize
      const before = received
      try {
        if ((total ?? 0) > maxInstallerBytes || before + (partSize ?? 0) > maxInstallerBytes) throw new Error('Installer is too large')
        if (!before) report({ stage: 'downloading', received, total })
        for await (const value of response) {
          received += value.byteLength
          if (received > (total ?? maxInstallerBytes) || received - before > (partSize ?? maxInstallerBytes)) {
            throw new Error('Installer exceeds the declared size')
          }
          hash.update(value)
          await output.writeFile(value)
          if (Date.now() - reportedAt >= 250) {
            report({ stage: 'downloading', received, total })
            reportedAt = Date.now()
          }
        }
        if (received === before || (partSize !== undefined && received - before !== partSize)) throw new Error('Installer part is incomplete')
      } finally {
        response.destroy()
      }
    }
    report({ stage: 'verifying' })
    if (!received || (total && total !== received) || hash.digest('hex') !== sha256) {
      throw new Error('Installer integrity check failed')
    }
    return { file, sha256 }
  } finally {
    await output.close()
  }
}

async function verifyInstaller(file: string, sha256: string): Promise<boolean> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex') === sha256
}

function launchInstaller(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // 新安装包接续显示安装状态，旧安装包会忽略额外参数并照常重启。
    const installer = spawn(file, ['/S', '--updated', '--force-run', '--qn-update-window'], {
      detached: true, stdio: 'ignore', cwd: app.getPath('userData'),
    })
    installer.once('error', reject)
    installer.once('spawn', () => {
      installer.unref()
      resolve()
    })
  })
}

export function registerAppUpdates(windowContents: () => WebContents | undefined, smoke: boolean) {
  const enabled = app.isPackaged && !smoke && process.platform === 'win32'
  const directory = join(app.getPath('userData'), 'app-updates')
  const cleaned = enabled ? rm(directory, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve()
  let offer: AppUpdate | null = null
  let currentCheck: Promise<AppUpdate | null> | undefined
  let staged: { version: string; file: string; sha256: string } | undefined
  let busy = false

  const check = () => {
    if (!enabled) return Promise.resolve(null)
    if (!currentCheck) {
      currentCheck = findAppUpdate(app.getVersion(), 'windows', async (url) =>
        JSON.parse(await readText(url, 8 * 1024 * 1024)),
      ).then((latest) => {
        offer = latest
        return latest
      }).finally(() => { currentCheck = undefined })
    }
    return currentCheck
  }
  const startupCheck = check()
  void startupCheck.catch(() => undefined)

  ipcMain.handle('updates:check', (event, refresh: unknown) => {
    if (event.senderFrame !== windowContents()?.mainFrame) return null
    return refresh === true ? check() : startupCheck
  })

  ipcMain.handle('updates:download', async (event, version: unknown, source: unknown) => {
    const contents = windowContents()
    const update = offer
    if (!contents || event.senderFrame !== contents.mainFrame || !update || update.version !== version || busy) return false
    const selected = update.assets.find((asset) => asset.source === source)
    if (!selected) return false
    if (staged?.version === update.version) return true
    busy = true
    const report = (progress: AppUpdateDownloadProgress) => {
      if (!contents.isDestroyed()) contents.send('updates:progress', progress)
    }
    try {
      await cleaned
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (staged) await rm(staged.file, { force: true })
      staged = undefined
      const file = join(directory, selected.name)
      await rm(file, { force: true })
      try {
        staged = { version: update.version, ...(await downloadInstaller(selected, file, report)) }
        return true
      } catch (error) {
        await rm(file, { force: true }).catch(() => undefined)
        throw error
      }
    } finally {
      busy = false
    }
  })

  ipcMain.handle('updates:install', async (event, version: unknown): Promise<AppUpdateInstallResult> => {
    const contents = windowContents()
    if (!contents || event.senderFrame !== contents.mainFrame || !staged || staged.version !== version || busy) return 'unavailable'
    const { file, sha256 } = staged
    busy = true
    let started = false
    try {
      contents.send('updates:install-stage', 'verifying')
      if (!(await verifyInstaller(file, sha256).catch(() => false))) {
        staged = undefined
        await rm(file, { force: true }).catch(() => undefined)
        return 'invalid'
      }
      if (!contents.isDestroyed()) contents.send('updates:install-stage', 'starting')
      await launchInstaller(file)
      started = true
      // 安装器已在启动，留一帧给旧窗口绘制交接状态再退出。
      setTimeout(() => app.quit(), 120)
      return 'started'
    } catch {
      return 'launch-failed'
    } finally {
      if (!started) busy = false
    }
  })
}
