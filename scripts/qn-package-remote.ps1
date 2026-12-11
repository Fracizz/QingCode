$ErrorActionPreference = 'Stop'
$repo = 'D:/Code/qingcode-next-build'
$archive = 'D:/Code/QingCode-next/release'
$toolchain = 'D:/Code/.qn-toolchain'
$legacyDownload = 'D:/Download'
$transferRoot = Join-Path $archive '.qn-transfers'
$desktopRelease = Join-Path $repo 'apps/desktop/release'
$betaHistoryPath = Join-Path $archive '.qn-package-beta-history.json'
$versionPattern = '\d+\.\d+\.\d+(?:-beta\.\d+)?'
$artifactPattern = "^QingCode-Next-(?<version>$versionPattern)-(?:x64\.exe|android\.apk|x64\.zip)$"

function Get-ArchivedPackages {
  Get-ChildItem -LiteralPath $archive -File | ForEach-Object {
    if ($_.Name -match $artifactPattern -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      [pscustomobject]@{ Version = $Matches.version; File = $_ }
    }
  }
}

function Get-ExpiredTransfers($root, $namePattern, $keep, $incompleteCutoff) {
  $directory = Get-Item -LiteralPath $root -ErrorAction SilentlyContinue
  if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }

  foreach ($dir in Get-ChildItem -LiteralPath $root -Directory) {
    if ($dir.Name -notmatch $namePattern -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $items = @(Get-ChildItem -LiteralPath $dir.FullName -Force)
    if ($items | Where-Object {
      $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($_.Name -ne 'SHA256SUMS' -and $_.Name -notmatch $artifactPattern)
    }) { continue }

    $versions = @($items | ForEach-Object {
      if ($_.Name -match $artifactPattern) { $Matches.version }
    } | Select-Object -Unique)
    if ($versions.Count -gt 1 -or ($versions | Where-Object { $_ -in $keep })) { continue }
    $manifest = $items | Where-Object Name -eq 'SHA256SUMS'
    if ($versions.Count -eq 1 -and $manifest.Length -gt 0) {
      $dir.FullName
    } elseif ($dir.LastWriteTimeUtc -lt $incompleteCutoff -and !($items | Where-Object LastWriteTimeUtc -ge $incompleteCutoff)) {
      # 给旧脚本留下的半成品和空目录保留一天，避免清掉刚结束的任务现场。
      $dir.FullName
    }
  }
}

function Get-RetentionPlan($packages) {
  $versions = @($packages | Group-Object Version | ForEach-Object {
    [pscustomobject]@{
      Version = $_.Name
      Modified = ($_.Group.File.LastWriteTimeUtc | Sort-Object -Descending | Select-Object -First 1)
    }
  } | Sort-Object Modified, @{ Expression = { [version]($_.Version -split '-')[0] } }, `
    @{ Expression = { if ($_.Version -match '-beta\.(\d+)$') { [long]$Matches[1] } else { [long]::MaxValue } } } -Descending)
  $keep = @($versions | Select-Object -First 2 -ExpandProperty Version)
  $expired = @($versions | Select-Object -Skip 2 -ExpandProperty Version)
  $paths = @(
    $packages | Where-Object { $_.Version -in $expired } | ForEach-Object { $_.File.FullName }
    Get-ChildItem -LiteralPath $archive -File -Filter 'SHA256SUMS-*.txt' | Where-Object {
      $_.Name -match "^SHA256SUMS-($versionPattern)\.txt$" -and $Matches[1] -in $expired -and
        !($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    } | Select-Object -ExpandProperty FullName
    # 旧版脚本生成的索引与它指向的归档一起过期。
    $legacyIndex = Get-Item -LiteralPath (Join-Path $archive 'latest.json') -ErrorAction SilentlyContinue
    if ($legacyIndex -and !$legacyIndex.PSIsContainer -and !($legacyIndex.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      try {
        $index = Get-Content -LiteralPath $legacyIndex.FullName -Raw | ConvertFrom-Json
        $archivedPaths = @($packages | Where-Object Version -eq $index.version | ForEach-Object { $_.File.FullName })
        if ($index.version -in $expired -and [IO.Path]::GetFullPath($index.exe, $archive) -in $archivedPaths -and
            [IO.Path]::GetFullPath($index.apk, $archive) -in $archivedPaths) { $legacyIndex.FullName }
      } catch {
        # 只处理能确认指向这次清理产物的索引。
      }
    }
    if (Test-Path -LiteralPath $desktopRelease -PathType Container) {
      Get-ChildItem -LiteralPath $desktopRelease -Directory | Where-Object {
        $_.Name -match "^$versionPattern$" -and $_.Name -notin $keep -and
          !($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
      } | Select-Object -ExpandProperty FullName
    }
    $incompleteCutoff = [datetime]::UtcNow.AddDays(-1)
    Get-ExpiredTransfers $transferRoot '^qn-package-[0-9a-f]{12}$' $keep $incompleteCutoff
    Get-ExpiredTransfers $legacyDownload '^(qn-package-[0-9a-f]{12}|qn-beta-[0-9a-f]{8})$' $keep $incompleteCutoff
  )
  [pscustomobject]@{ Keep = $keep; Paths = $paths }
}

# 只合并归档版本的最高序号，避免切换基础版本后重复分配已清理的 beta 编号。
function Get-BetaHistory($packages) {
  $history = if (Test-Path -LiteralPath $betaHistoryPath -PathType Leaf) {
    Get-Content -LiteralPath $betaHistoryPath -Raw | ConvertFrom-Json -AsHashtable
  } else { @{} }
  foreach ($name in $packages.Version) {
    if ($name -match '^(\d+\.\d+\.\d+)(?:-beta\.(\d+))?$') {
      $history[$Matches[1]] = [Math]::Max([long]$history[$Matches[1]], [long]$Matches[2])
    }
  }
  $history
}

if ($env:QN_PACKAGE_RETENTION_PREVIEW -eq '1') {
  $packages = @(Get-ArchivedPackages)
  $plan = Get-RetentionPlan $packages
  [pscustomobject]@{ Keep = $plan.Keep; Paths = $plan.Paths; BetaHistory = Get-BetaHistory $packages } | ConvertTo-Json -Depth 3
  return
}

$branch = $env:QN_PACKAGE_BRANCH
$commit = $env:QN_PACKAGE_COMMIT
$target = $env:QN_PACKAGE_TARGET
$channel = $env:QN_PACKAGE_CHANNEL
$base = $env:QN_PACKAGE_BASE_VERSION
if ($env:QN_PACKAGE_GITEE_REPOSITORY) {
  $env:QINGCODE_GITEE_RELEASE_REPOSITORY = $env:QN_PACKAGE_GITEE_REPOSITORY
}
$transferName = $env:QN_PACKAGE_TRANSFER
if ($target -notin @('all', 'desktop', 'android') -or $channel -notin @('beta', 'stable') -or
    $commit -notmatch '^[0-9a-f]{40}$' -or $transferName -notmatch '^qn-package-[0-9a-f]{12}$' -or
    ($base -and $base -notmatch '^\d+\.\d+\.\d+$')) { throw 'Invalid QingCode packaging options' }

$transfer = Join-Path $transferRoot $transferName

$initializeBuild = {
  function Invoke-BuildStep([scriptblock]$command) {
    & $command
    if ($LASTEXITCODE -ne 0) { throw "Build step failed ($LASTEXITCODE): $command" }
  }
}
. $initializeBuild

$buildPlatform = {
  param($platform, $repo, $toolchain, $channel, $base, $version, $destination)
  $ErrorActionPreference = 'Stop'
  # 后台进程的默认代码页可能与 pnpm 的 UTF-8 输出不同。
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  Set-Location -LiteralPath $repo
  "[$(Get-Date -Format o)] $platform build started ($version)"

  if ($platform -eq 'desktop') {
    $env:QINGCODE_PACKAGE_CHANNEL = $channel
    $env:QINGCODE_PACKAGE_BASE_VERSION = $base
    if (!$env:QINGCODE_PACKAGE_AGENT_CLI_X) {
      $managedAgentCliX = Join-Path $toolchain 'agent-cli-x/0.0.25/agent-cli-x.exe'
      $userAgentCliX = Join-Path $env:USERPROFILE '.local/bin/agent-cli-x.exe'
      $installedAgentCliX = Get-Command agent-cli-x.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      $env:QINGCODE_PACKAGE_AGENT_CLI_X = @($managedAgentCliX, $userAgentCliX, $installedAgentCliX.Source) |
        Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
      if (!$env:QINGCODE_PACKAGE_AGENT_CLI_X) { throw 'Build toolchain is missing Agent CLI X 0.0.25 for Windows x64' }
    }
    Invoke-BuildStep { pnpm build }
    Invoke-BuildStep {
      pnpm --filter @qn/desktop exec electron-builder --win nsis --x64 --publish never `
        "-c.extraMetadata.version=$version" "-c.directories.output=release/$version"
    }
    $output = Join-Path "apps/desktop/release/$version" (Split-Path -Leaf $destination)
    Copy-Item -LiteralPath $output -Destination $destination
  } else {
    $env:JAVA_HOME = Join-Path $toolchain 'jdk'
    $env:ANDROID_HOME = Join-Path $toolchain 'android-sdk'
    if (!$env:QINGCODE_ANDROID_KEYSTORE) {
      # 和发起端 QingCode-rust-archive/.dev/android-build 中的历史密钥是同一份。
      $legacyKeystore = 'D:/Code/QingCode/.dev/android-build/qingcode-android-debug.jks'
      if (!(Test-Path -LiteralPath $legacyKeystore -PathType Leaf)) { throw "Android keystore is missing: $legacyKeystore" }
      $env:QINGCODE_ANDROID_KEYSTORE = $legacyKeystore
      $env:QINGCODE_ANDROID_SIGNER_SHA256 = 'fe8483812583834e23891c3e9d2a6526632f6c7d403ab8dc75a511b61e63f558'
      if (!$env:QINGCODE_ANDROID_KEYSTORE_PASSWORD -or !$env:QINGCODE_ANDROID_KEY_ALIAS) {
        $signingProfile = Join-Path $env:LOCALAPPDATA 'qingcode-next/android-signing.xml'
        if (!(Test-Path -LiteralPath $signingProfile -PathType Leaf)) { throw "Android signing profile is missing: $signingProfile" }
        # 由构建账号在此机创建，Windows DPAPI 将口令绑定到该账号和机器。
        $signing = Import-Clixml -LiteralPath $signingProfile
        if ($signing -isnot [pscredential]) { throw "Invalid Android signing profile: $signingProfile" }
        if (!$env:QINGCODE_ANDROID_KEY_ALIAS) { $env:QINGCODE_ANDROID_KEY_ALIAS = $signing.UserName }
        if (!$env:QINGCODE_ANDROID_KEYSTORE_PASSWORD) {
          $env:QINGCODE_ANDROID_KEYSTORE_PASSWORD = $signing.GetNetworkCredential().Password
        }
      }
    }
    Invoke-BuildStep { pnpm --filter @qn/mobile build:web }
    & ./apps/mobile/android/build-android.ps1 -VersionName $version -OutputApk $destination
  }

  "[$(Get-Date -Format o)] $platform build completed ($version)"
}

# 独立请求共用构建树和归档，拿到锁后分配版本，同一次请求内两端可以同时构建。
$lock = [Threading.Mutex]::new($false, 'QingCodeNextProjectPackaging')
$transferCreated = $false
$transferReady = $false
try {
  try {
    $acquired = $lock.WaitOne([TimeSpan]::FromMinutes(12))
  } catch [Threading.AbandonedMutexException] {
    $acquired = $true
  }
  if (!$acquired) { throw 'The Windows build checkout is still busy' }
  Set-Location -LiteralPath $repo
  if (git status --porcelain --untracked-files=no) { throw 'The Windows build checkout has tracked changes' }
  if ((git rev-parse HEAD) -ne $commit) {
    Invoke-BuildStep { git fetch origin $branch }
    Invoke-BuildStep { git merge --ff-only $commit }
    if ((git rev-parse HEAD) -ne $commit) { throw 'The Windows build checkout did not reach the requested commit' }
  }

  $packages = @(Get-ArchivedPackages)
  $betaHistory = Get-BetaHistory $packages
  if (!$base) {
    $manifestBase = ((Get-Content apps/desktop/package.json -Raw | ConvertFrom-Json).version -split '-')[0]
    # 0.2.0 是一次误用的基础版本。默认打包继续使用原来的 Next 版本线。
    $archivedBases = $betaHistory.Keys | Where-Object { $_ -ne '0.2.0' }
    $base = @([version]$manifestBase; $archivedBases | ForEach-Object { [version]$_ }) |
      Sort-Object -Descending | Select-Object -First 1
    $base = $base.ToString()
    $base = node ./scripts/qn-release-version.mjs base $base
    if ($LASTEXITCODE -ne 0) { throw 'Cannot determine the release version' }
  } elseif ($base -ne (node ./scripts/qn-release-version.mjs base $base) -or $LASTEXITCODE -ne 0) {
    throw 'The release version must be 0.0.3 or later'
  }
  if ($channel -eq 'beta' -and $base -in $packages.Version) {
    if ($env:QN_PACKAGE_BASE_VERSION) { throw 'Choose a base version newer than the stable release' }
    $stableVersion = [version]$base
    $base = if ($stableVersion.Build -lt 99) {
      [version]::new($stableVersion.Major, $stableVersion.Minor, $stableVersion.Build + 1).ToString()
    } elseif ($stableVersion.Minor -lt 99) {
      [version]::new($stableVersion.Major, $stableVersion.Minor + 1, 0).ToString()
    } else {
      [version]::new($stableVersion.Major + 1, 0, 0).ToString()
    }
  }
  $version = $base
  if ($channel -eq 'beta') {
    $number = [long]$betaHistory[$base] + 1
    do {
      $version = "$base-beta.$number"
      $number++
    } while (Test-Path -LiteralPath (Join-Path $desktopRelease $version))
  }
  $artifacts = @{
    desktop = "QingCode-Next-$version-x64.exe"
    android = "QingCode-Next-$version-android.apk"
  }
  $platforms = if ($target -eq 'all') { 'desktop', 'android' } else { $target }
  $names = @($platforms | ForEach-Object { $artifacts[$_] })
  if ($names | Where-Object { Test-Path -LiteralPath (Join-Path $archive $_) }) {
    throw "The archive already contains $version"
  }

  $transferDirectory = Get-Item -LiteralPath $transferRoot
  if (!$transferDirectory.PSIsContainer -or ($transferDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Invalid QingCode package transfer directory'
  }
  New-Item -ItemType Directory -Path $transfer | Out-Null
  $transferCreated = $true
  $jobs = @()
  try {
    foreach ($platform in $platforms) {
      $destination = Join-Path $transfer $artifacts[$platform]
      $jobs += Start-Job -Name $platform -InitializationScript $initializeBuild -ScriptBlock $buildPlatform `
        -ArgumentList $platform, $repo, $toolchain, $channel, $base, $version, $destination
    }
    Receive-Job -Job $jobs -Wait -ErrorAction Continue
    $failed = @($jobs | Where-Object State -ne 'Completed')
    if ($failed.Count) { throw "Build failed: $($failed.Name -join ', ')" }
  } finally {
    # 提前出错时也等已启动的进程结束，避免后续请求接手仍在写入的构建树。
    if ($jobs.Count) {
      $jobs | Wait-Job | Remove-Job
    }
  }

  $hashes = foreach ($name in $names) {
    $file = Get-Item -LiteralPath (Join-Path $transfer $name)
    if (!$file.Length) { throw "Empty package: $name" }
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $name"
  }
  Set-Content -LiteralPath (Join-Path $transfer 'SHA256SUMS') -Value $hashes -Encoding ascii
  $transferReady = $true
  foreach ($name in $names) {
    Copy-Item -LiteralPath (Join-Path $transfer $name) -Destination $archive
  }
  $packages = @(Get-ArchivedPackages)
  $historyTemp = "$betaHistoryPath.$PID.tmp"
  Get-BetaHistory $packages | ConvertTo-Json -Compress | Set-Content -LiteralPath $historyTemp -Encoding utf8
  [IO.File]::Move($historyTemp, $betaHistoryPath, $true)
  $retention = Get-RetentionPlan $packages
  foreach ($oldPath in $retention.Paths) {
    Remove-Item -LiteralPath $oldPath -Recurse -Force
  }
  "10.87 retained versions: $($retention.Keep -join ', ')"
  "QN_PACKAGE_READY $version"
} finally {
  try {
    if ($transferCreated -and !$transferReady) {
      Remove-Item -LiteralPath $transfer -Recurse -Force -ErrorAction Continue
    }
  } finally {
    if ($acquired) { $lock.ReleaseMutex() }
    $lock.Dispose()
  }
}
