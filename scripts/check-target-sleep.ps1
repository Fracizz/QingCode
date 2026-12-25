# Read-only T77 evidence, run on the target during an existing long task and after it finishes.
param([ValidateRange(1, 336)][int]$Hours = 24)

$ErrorActionPreference = 'Stop'
$since = (Get-Date).AddHours(-$Hours)
$powercfg = Join-Path $env:SystemRoot 'System32\powercfg.exe'
$policy = & $powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
if ($LASTEXITCODE -ne 0) { throw 'Cannot query the active sleep policy' }
# The last two hexadecimal fields are the AC and DC timeouts, independent of the display language.
$values = [regex]::Matches(($policy -join "`n"), '0x[0-9A-Fa-f]{8}')
if ($values.Count -lt 2) { throw 'Unknown sleep policy format' }
$ac = [Convert]::ToUInt32($values[$values.Count - 2].Value.Substring(2), 16)
$dc = [Convert]::ToUInt32($values[$values.Count - 1].Value.Substring(2), 16)
$requests = & $powercfg /requests 2>&1
$readable = $LASTEXITCODE -eq 0
$events = @()
try {
  $events = @(Get-WinEvent -FilterHashtable @{
    LogName = 'System'
    ProviderName = 'Microsoft-Windows-Kernel-Power'
    Id = 42, 107
    StartTime = $since
  } -MaxEvents 50 | Select-Object TimeCreated, Id)
} catch {
  if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
}
[PSCustomObject]@{
  CapturedAt = (Get-Date).ToString('o')
  AcIdleSeconds = $ac
  DcIdleSeconds = $dc
  RequestsReadable = $readable
  QingCodeMentioned = if ($readable) { [bool]($requests -match 'QingCode|qn-server') } else { $null }
  SleepAndResumeEvents = $events
} | ConvertTo-Json -Depth 4
