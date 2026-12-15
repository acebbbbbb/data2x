# 开发模式：后端 8787 + 前端 5173（热更新）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. "$PSScriptRoot\env.ps1"

Write-Host "==> 启动后端 http://127.0.0.1:8787" -ForegroundColor Cyan
# SEC-01：本地「单进程 all」开发默认用启动时生成的一次性内部令牌（重启即换）。
# 如果已显式提供 DATA2X_INTERNAL_TOKEN 则优先使用显式值；拆分部署请勿依赖本脚本。
if (-not $env:DATA2X_INTERNAL_TOKEN -and -not $env:DATA2X_DEV_MODE) {
    $env:DATA2X_DEV_MODE = '1'
    Write-Host "  [SEC-01] 未配置 DATA2X_INTERNAL_TOKEN：已启用 DATA2X_DEV_MODE=1（仅限本机单进程开发）" -ForegroundColor Yellow
}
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