# Windows 环境初始化（幂等，可重复执行）
# 只做真实检查与安装，不伪造结果；缺什么报什么。

$ErrorActionPreference = 'Continue'
$results = @()

function Test-Cmd($exe) {
  $c = Get-Command $exe -ErrorAction SilentlyContinue
  return [bool]$c
}

function Add-Result($name, $status, $detail) {
  $script:results += [pscustomobject]@{ Item = $name; Status = $status; Detail = $detail }
}

Write-Host "== FineTune Studio · Windows 前置检查 ==" -ForegroundColor Cyan

# 1. 系统
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
if ($build -ge 22000) {
  Add-Result 'Windows' 'OK' "$($os.Caption) build $build"
} else {
  Add-Result 'Windows' 'WARN' "build $build < 22000，WebView2/长路径可能受限"
}

# 2. Node
if (Test-Cmd 'node') {
  $nodeVer = (node -v)
  $major = [int]($nodeVer.TrimStart('v').Split('.')[0])
  if ($major -ge 22) { Add-Result 'Node.js' 'OK' $nodeVer }
  else { Add-Result 'Node.js' 'FAIL' "$nodeVer 低于 22.13（node:sqlite 需要）" }
} else {
  Add-Result 'Node.js' 'FAIL' '未安装。请安装 Node.js 22 LTS: https://nodejs.org/'
}

# 3. Python（训练环境推荐 3.10-3.12）
$pys = @()
if (Test-Cmd 'py') {
  $pys = (py -0p) | Select-String 'python.exe' | ForEach-Object { $_.Line.Trim() }
}
if (-not $pys) {
  $wherePy = (where.exe python 2>$null)
  if ($wherePy) { $pys = @($wherePy) }
}
if ($pys) {
  Add-Result 'Python' 'OK' ($pys -join '; ')
} else {
  Add-Result 'Python' 'FAIL' '未发现解释器。安装 Python 3.12: https://www.python.org/downloads/'
}

# 4. uv（可选，缺失则降级 venv）
if (Test-Cmd 'uv') {
  Add-Result 'uv' 'OK' (uv --version)
} else {
  Add-Result 'uv' 'WARN' '未安装（可用 venv 降级）。安装: powershell -c "irm https://astral.sh/uv/install.ps1 | iex"'
}

# 5. NVIDIA
if (Test-Cmd 'nvidia-smi') {
  $gpu = nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader
  Add-Result 'NVIDIA' 'OK' ($gpu -join '; ')
} else {
  Add-Result 'NVIDIA' 'FAIL' 'nvidia-smi 不可用：无 NVIDIA 驱动或非 NVIDIA 显卡'
}

# 6. WSL —— 必须区分四种情况：可用 / 未安装发行版 / 被安全策略阻止 / 调用失败
$wslOut = $null
$wslErr = $null
$wslCode = $null
try {
  $wslOut = & wsl.exe -l -v 2>$null
  $wslCode = $LASTEXITCODE
} catch {
  $wslErr = $_.Exception.Message
}
if ($wslCode -eq 0 -and $wslOut) {
  Add-Result 'WSL' 'OK' ((($wslOut | Out-String).Trim() -split "`n" | Select-Object -Skip 1) -join ' / ')
} elseif ($wslErr -match '拒绝访问|Access is denied|blocked') {
  Add-Result 'WSL' 'BLOCKED' 'wsl.exe 被安全策略阻止（Security Center -> Program Blacklist），需人工放行'
} elseif ($wslCode -ne 0) {
  Add-Result 'WSL' 'WARN' "wsl.exe 返回 $wslCode：可能未启用 WSL 或未安装发行版"
} else {
  Add-Result 'WSL' 'WARN' 'wsl.exe 无输出，无法确认 WSL 状态'
}

# 7. 端口占用
$port = 7317
$busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($busy) { Add-Result "端口 $port" 'WARN' '已被占用，Core 启动前需释放' }
else { Add-Result "端口 $port" 'OK' '空闲' }

$results | Format-Table -AutoSize

$fail = ($results | Where-Object { $_.Status -eq 'FAIL' }).Count
$blocked = ($results | Where-Object { $_.Status -eq 'BLOCKED' }).Count
Write-Host ""
if ($blocked -gt 0) {
  Write-Host "有 $blocked 项被安全策略阻止：对应运行时将显示为不可用（不会伪造为可用）。" -ForegroundColor Yellow
}
if ($fail -gt 0) {
  Write-Host "存在 $fail 项阻塞问题，请先处理后再启动应用。" -ForegroundColor Red
  exit 1
}
Write-Host "检查完成。启动方式：npm install && npm run dev（开发）或 npm run build && npm start（生产）" -ForegroundColor Green
exit 0
