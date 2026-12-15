# 开发模式：后端 8787 + 前端 5173（热更新）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. "$PSScriptRoot\env.ps1"

Write-Host "==> 启动后端 http://127.0.0.1:8787" -ForegroundColor Cyan
$env:RUST_LOG = 'info,data2x_server=debug'
$backend = Start-Process -FilePath "cargo" -ArgumentList 'run', '--offline' -WorkingDirectory $root -PassThru -NoNewWindow

Write-Host "==> 启动前端 http://127.0.0.1:5173" -ForegroundColor Cyan
$env:HTTPS_PROXY = ''; $env:HTTP_PROXY = ''
$front = Start-Process -FilePath "npm" -ArgumentList 'run', 'dev' -WorkingDirectory "$root\web" -PassThru -NoNewWindow

Write-Host ""
Write-Host "  前端(热更新): http://127.0.0.1:5173" -ForegroundColor Green
Write-Host "  后端 API     : http://127.0.0.1:8787/api/health" -ForegroundColor Green
Write-Host "  按 Ctrl+C 结束两个进程"
Write-Host ""

try {
    while (-not $backend.HasExited -and -not $front.HasExited) { Start-Sleep -Seconds 1 }
} finally {
    foreach ($p in @($backend, $front)) {
        if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    }
}