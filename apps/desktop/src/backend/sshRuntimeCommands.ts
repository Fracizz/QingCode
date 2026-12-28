import { basename } from 'node:path'
import {
  buildRuntimeInstallCommand, buildRuntimeSelfTestCommand, buildShaCommand, parentPosixPath,
  posixQuote, powershellCommand, powershellLiteral, runtimeInstallPath, windowsSftpPath, type RemoteProbe,
} from './remoteCommands'
import type { RuntimeCandidate } from './sshRuntimeAssets'

// 在 Node 可用之前只能靠系统命令。上传和解包都用独立文件，校验、试运行通过后再就位。
export function runtimeCommands(probe: RemoteProbe, asset: RuntimeCandidate, id: string) {
  const windows = probe.os === 'Windows'
  const path = runtimeInstallPath(probe.home, asset.sha256) + (windows ? '.exe' : '')
  const dir = parentPosixPath(path)
  const stage = `${dir}/.node-${id}`
  const binary = stage + (windows ? '.exe' : '')
  const upload = asset.archiveSha256 ? `${stage}.archive` : binary
  if (windows) {
    const ps = (...lines: string[]) => powershellCommand(["$ErrorActionPreference = 'Stop'", ...lines])
    const source = powershellLiteral(upload)
    const dest = powershellLiteral(path)
    const tmp = powershellLiteral(binary)
    const hash = (file: string) => `(Get-FileHash -Algorithm SHA256 -LiteralPath ${file}).Hash`
    const check = (file: string) => ps(`& ${file} -e 0`, 'if ($LASTEXITCODE -eq 0) { Write-Output QN_NODE_OK } else { exit 1 }')
    const entry = powershellLiteral(basename(asset.file, '.zip') + '/node.exe')
    return {
      path, upload: windowsSftpPath(upload), rawUpload: windowsSftpPath(binary),
      probe: ps(`[IO.Directory]::CreateDirectory(${powershellLiteral(dir)}) | Out-Null`,
        `if ([IO.File]::Exists(${dest})) { ${hash(dest)} + '  node' }`),
      check: check(dest),
      preflight: ps(`$drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot(${dest}))`,
        "if ($drive.AvailableFreeSpace -lt 160MB) { Write-Output QN_SPACE }"),
      archiveHash: ps(`${hash(source)} + '  archive'`),
      unpack: ps('Add-Type -AssemblyName System.IO.Compression.FileSystem',
        `$zip = [IO.Compression.ZipFile]::OpenRead(${source})`,
        `try { [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry(${entry}), ${tmp}) } finally { $zip.Dispose() }`),
      verify: ps(`${hash(tmp)} + '  node'`),
      test: check(tmp),
      // 并发安装同一摘要时保留已就位的文件，尤其不能替换正在使用的 Windows exe。
      commit: ps('try {',
        `  if (![IO.File]::Exists(${dest})) { [IO.File]::Move(${tmp}, ${dest}) }`,
        `  elseif (${hash(dest)} -ne '${asset.sha256}') { [IO.File]::Replace(${tmp}, ${dest}, $null) }`,
        `} catch { if (![IO.File]::Exists(${dest}) -or ${hash(dest)} -ne '${asset.sha256}') { throw } }`),
      cleanup: ps(`[IO.File]::Delete(${source})`, `[IO.File]::Delete(${tmp})`),
    }
  }

  const sh = (command: string) => `sh -c ${posixQuote(command)}`
  const tmp = posixQuote(binary)
  const src = posixQuote(upload)
  const tar = asset.file.endsWith('.tar.gz')
  const entry = posixQuote(basename(asset.file, '.tar.gz') + '/bin/node')
  return {
    path, upload, rawUpload: binary,
    probe: buildShaCommand(probe.sha256sumPath, path, dir),
    check: buildRuntimeSelfTestCommand(path),
    preflight: sh([
      `printf '#!/bin/sh\\nexit 0\\n' > ${tmp} && chmod 700 ${tmp} && ${tmp} || { echo QN_NOEXEC; exit 0; }`,
      `rm -f ${tmp}`,
      `free=$(LC_ALL=C df -Pk ${posixQuote(dir)} 2>/dev/null | awk 'END {print $4}')`,
      `if [ -n "$free" ] && [ "$free" -lt 196608 ]; then echo QN_SPACE; fi`,
      tar ? 'command -v tar >/dev/null || echo QN_NO_TAR' : 'command -v gzip >/dev/null || echo QN_NO_GZIP',
    ].join('; ')),
    archiveHash: buildShaCommand(probe.sha256sumPath, upload),
    unpack: sh(tar ? `tar -xOzf ${src} ${entry} > ${tmp}` : `gzip -dc ${src} > ${tmp}`),
    verify: buildShaCommand(probe.sha256sumPath, binary),
    test: sh(`chmod 700 ${tmp} && ${buildRuntimeSelfTestCommand(binary)}`),
    commit: buildRuntimeInstallCommand(binary, path),
    cleanup: `rm -f ${src} ${tmp}`,
  }
}

export function runtimeFailure(stderr: string): string {
  if (/GLIBC_|GLIBCXX_|CXXABI_/i.test(stderr)) return '远端系统库版本过低，无法运行 QingCode 专用 Node'
  if (/libatomic|libstdc\+\+|shared libraries|shared object|Library not loaded/i.test(stderr)) {
    const lib = /[\w.+-]+\.so(?:\.\d+)*/.exec(stderr)?.[0]
    return lib ? `远端缺少 Node 运行库：${lib}` : '远端缺少 Node 所需的共享库'
  }
  if (/permission denied|access is denied/i.test(stderr)) return '远端运行时目录无法执行程序，请检查权限或 noexec 挂载'
  return '远端无法执行 QingCode 专用 Node，请检查系统版本和架构'
}
