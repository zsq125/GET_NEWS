<#
  Tiny AI RSS - fixed-port launcher (PowerShell).

  Foreground (默认，Ctrl+C 停止):
    pwsh -File .\start.ps1
    pwsh -File .\start.ps1 -Port 4599
    pwsh -File .\start.ps1 -Port 4599 -BindAddress 0.0.0.0

  Windows PowerShell 5.1 (若执行策略拦截):
    powershell -ExecutionPolicy Bypass -File .\start.ps1 -Port 4599

  后台常驻 + 停止:
    pwsh -File .\start.ps1 -Port 4599 -Background
    pwsh -File .\start.ps1 -Stop

  说明: 端口写死由参数决定(默认 4599)；启动前会检查占用，端口被别的程序占用时
  直接报错退出，不会去杀进程。3080 / 7863 被本脚本显式禁止使用。
#>
[CmdletBinding()]
param(
  [ValidateRange(1024, 65535)]
  [int]$Port = 4599,

  [ValidateSet('127.0.0.1', 'localhost', '0.0.0.0')]
  [string]$BindAddress = '127.0.0.1',

  [switch]$Background,
  [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$AppRoot = $PSScriptRoot
$RunDir = Join-Path $AppRoot '.run'
$LogDir = Join-Path $AppRoot 'logs'
$PidFile = Join-Path $RunDir 'server.pid'
$ProtectedPorts = @(3080, 7863)

function Write-Step([string]$Message) { Write-Host "  $Message" }
function Write-Bad([string]$Message) { Write-Host "  $Message" -ForegroundColor Red }

# ---------------------------------------------------------------- stop mode
if ($Stop) {
  if (-not (Test-Path $PidFile)) {
    Write-Step '没有找到 pid 文件，可能未在后台运行过。'
    return
  }
  $savedPid = (Get-Content $PidFile -Raw).Trim()
  $proc = Get-Process -Id $savedPid -ErrorAction SilentlyContinue
  if (-not $proc) {
    Write-Step "pid $savedPid 已不存在，清理 pid 文件。"
    Remove-Item $PidFile -Force
    return
  }
  Stop-Process -Id $savedPid -Force
  Remove-Item $PidFile -Force
  Write-Step "已停止 Tiny AI RSS (pid $savedPid)。"
  return
}

# ---------------------------------------------------------------- preflight
if ($ProtectedPorts -contains $Port) {
  Write-Bad "端口 $Port 属于保留端口(3080/7863)，请换一个端口，例如 -Port 4599。"
  exit 1
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Bad ' 未找到 node，请先安装 Node.js 18.17+ 并加入 PATH。'
  exit 1
}

if (-not (Test-Path (Join-Path $AppRoot 'server.js'))) {
  Write-Bad " 在 $AppRoot 下找不到 server.js，请在项目根目录运行本脚本。"
  exit 1
}

# Is the port already taken?
$listening = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($listening) {
  $ownerPid = ($listening | Select-Object -First 1).OwningProcess
  $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  $maybeOurs = $false
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3 -ErrorAction Stop
    if ($health.app -eq 'tiny-ai-rss') { $maybeOurs = $true }
  } catch {
    $maybeOurs = $false
  }
  if ($maybeOurs) {
    Write-Step "Tiny AI RSS 已在 $Port 端口运行：http://${BindAddress}:$Port"
    exit 0
  }
  Write-Bad "端口 $Port 已被占用（$($owner.ProcessName) pid=$ownerPid）。请换端口，或用 -Stop 停掉本项目后台实例。"
  exit 1
}

# ---------------------------------------------------------------- launch
$env:PORT = "$Port"
$env:HOST = $BindAddress
$url = "http://${BindAddress}:$Port"

if (-not $Background) {
  Write-Step "Tiny AI RSS 启动中（固定端口 $Port）：$url"
  Write-Step '按 Ctrl+C 退出。'
  Push-Location $AppRoot
  try {
    & node server.js
  } finally {
    Pop-Location
  }
  return
}

if (-not (Test-Path $RunDir)) { New-Item -ItemType Directory -Path $RunDir | Out-Null }
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outLog = Join-Path $LogDir "server-$stamp.log"
$errLog = Join-Path $LogDir "server-$stamp.err.log"

$proc = Start-Process -FilePath $node.Source `
  -ArgumentList 'server.js' `
  -WorkingDirectory $AppRoot `
  -WindowStyle Hidden `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -PassThru
Set-Content -Path $PidFile -Value $proc.Id -Encoding ascii

Start-Sleep -Seconds 2
$healthy = $false
try {
  $health = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 5 -ErrorAction Stop
  $healthy = ($health.ok -eq $true)
} catch {
  $healthy = $false
}

if ($healthy) {
  Write-Step "已在后台启动：$url  (pid $($proc.Id))"
} else {
  Write-Bad "进程已拉起但健康检查失败，请看日志：$errLog"
}
Write-Step "日志：$outLog"
Write-Step "停止：pwsh -File .\start.ps1 -Stop"
