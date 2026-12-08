# FineTune Studio · WSL 探测脚本
# 用途：在**你自己的终端**中收集 WSL 真实状态（应用内的同一套探测需要 wsl.exe 可用）。
# 运行：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\wsl-probe.ps1
# 输出：控制台表格 + 生成 wsl-probe.json（可直接贴回给我）

$ErrorActionPreference = 'Continue'
$result = [ordered]@{
  generatedAt = (Get-Date).ToString('o')
  wslExe      = $null
  distros     = @()
  chosen      = $null
  runtime     = [ordered]@{}
  error       = $null
}

function Write-Utf8($path, $text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $text, $utf8)
}

$wsl = (Get-Command wsl.exe -ErrorAction SilentlyContinue)
if (-not $wsl) {
  $result.error = 'wsl.exe 不存在（WSL 未安装）'
  Write-Utf8 "$PSScriptRoot\..\wsl-probe.json" ($result | ConvertTo-Json -Depth 8)
  Write-Host "wsl.exe 未找到：请以管理员身份运行 'wsl --install'" -ForegroundColor Red
  exit 1
}
$result.wslExe = $wsl.Source

# ---- 1. 发行版列表（-l -v 输出为 UTF-16LE） ----
Write-Host "== 发行版 ==" -ForegroundColor Cyan
$raw = & wsl.exe -l -v 2>&1
$exit = $LASTEXITCODE
$text = ($raw | Out-String)
if ($exit -ne 0) {
  $result.error = "wsl -l -v 失败 (exit=$exit)"
  Write-Host $text -ForegroundColor Yellow
} else {
  Write-Host $text
  $lines = $text -split "`r?`n" | Where-Object { $_.Trim() -ne '' } | Select-Object -Skip 1
  foreach ($line in $lines) {
    $isDefault = $line.TrimStart().StartsWith('*')
    $body = ($line -replace '^\s*\*?\s*', '').Trim()
    $parts = $body -split '\s{2,}' | Where-Object { $_ -ne '' }
    if ($parts.Count -lt 3) { continue }
    $verText = $parts[$parts.Count - 1]
    $state = $parts[$parts.Count - 2]
    $name = ($parts[0..($parts.Count - 3)]) -join ' '
    $result.distros += [ordered]@{
      name      = $name
      isDefault = $isDefault
      state     = $state
      version   = $verText
    }
  }
}

# ---- 2. 选择 WSL2 发行版 ----
$target = $result.distros | Where-Object { $_.version -eq '2' } | Select-Object -First 1
if (-not $target) { $target = $result.distros | Select-Object -First 1 }
if (-not $target) {
  $result.error = '未解析到任何发行版'
  Write-Utf8 "$PSScriptRoot\..\wsl-probe.json" ($result | ConvertTo-Json -Depth 8)
  Write-Host "没有可用发行版：wsl --install -d Ubuntu-22.04" -ForegroundColor Red
  exit 1
}
$result.chosen = $target.name
Write-Host "`n== 发行版内部探测: $($target.name) ==" -ForegroundColor Cyan

function InWsl($cmd, $argsList) {
  $all = @('-d', $target.name, '--', $cmd) + $argsList
  $out = & wsl.exe @all 2>&1
  return [pscustomobject]@{ code = $LASTEXITCODE; text = ($out | Out-String).Trim() }
}

# HOME
$home = InWsl 'sh' @('-c', 'printf %s "$HOME"')
$result.runtime.home = if ($home.code -eq 0) { $home.text } else { $null }

# Python
$py = InWsl 'sh' @('-c', 'command -v python3 || command -v python')
$result.runtime.pythonPath = if ($py.code -eq 0) { $py.text } else { $null }
if ($result.runtime.pythonPath) {
  $pv = InWsl 'sh' @('-c', 'python3 -c "import sys;print(sys.version.split()[0])" 2>/dev/null || python -c "import sys;print(sys.version.split()[0])"')
  $result.runtime.pythonVersion = if ($pv.code -eq 0) { $pv.text } else { $null }
  $pip = InWsl 'sh' @('-c', 'python3 -m pip --version 2>/dev/null || echo MISSING')
  $result.runtime.pip = $pip.text
}
# uv
$uv = InWsl 'sh' @('-c', 'uv --version 2>/dev/null || echo MISSING')
$result.runtime.uv = $uv.text

# torch / CUDA
$torchScript = 'import json;' +
  'r={};' +
  "\ntry:\n import torch; r['torch']=torch.__version__; r['cuda']=bool(torch.cuda.is_available()); r['cv']=torch.version.cuda;\n r['devices']=[torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())] if r['cuda'] else []\nexcept Exception as e:\n r['torch_error']=type(e).__name__+': '+str(e)\n" +
  'print(json.dumps(r))'
$torch = InWsl 'sh' @('-c', "python3 -c `"$torchScript`" 2>/dev/null || echo TORCH_PROBE_FAILED")
$result.runtime.torchRaw = $torch.text

# nvidia-smi
$smi = InWsl 'nvidia-smi' @('--query-gpu=name,memory.total,driver_version', '--format=csv,noheader')
$result.runtime.nvidiaSmi = $smi.text

# 训练引擎
$lf = InWsl 'sh' @('-c', 'python3 -c "import importlib.metadata as m;print(m.version(\"llamafactory\"))" 2>/dev/null || echo MISSING')
$result.runtime.llamaFactory = $lf.text

# 磁盘
$df = InWsl 'df' @('-h', '/')
$result.runtime.disk = $df.text

# /mnt 映射检查
$mnt = InWsl 'sh' @('-c', 'ls -1 /mnt 2>/dev/null | tr "\n" " "')
$result.runtime.mntDrives = $mnt.text

Write-Host ("HOME            : " + $result.runtime.home)
Write-Host ("python          : " + $result.runtime.pythonPath + " " + $result.runtime.pythonVersion)
Write-Host ("pip             : " + $result.runtime.pip)
Write-Host ("uv              : " + $result.runtime.uv)
Write-Host ("nvidia-smi      : " + $result.runtime.nvidiaSmi)
Write-Host ("llamafactory    : " + $result.runtime.llamaFactory)
Write-Host ("/mnt drives     : " + $result.runtime.mntDrives)
Write-Host "`n--- torch 探测原文 ---"
Write-Host $result.runtime.torchRaw

$json = $result | ConvertTo-Json -Depth 8
Write-Utf8 "$PSScriptRoot\..\wsl-probe.json" $json
Write-Host "`n已写出 wsl-probe.json。把它贴回对话，即可确认 WSL 训练链路是否就绪。" -ForegroundColor Green
