# 生产构建：前端 dist + 后端 release 二进制，后端直接托管前端

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. "$PSScriptRoot\env.ps1"

Write-Host "==> 构建前端" -ForegroundColor Cyan
Push-Location "$root\web"
try {
    $env:HTTPS_PROXY = ''; $env:HTTP_PROXY = ''
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败" }
} finally { Pop-Location }

Write-Host "==> 构建后端 (release)" -ForegroundColor Cyan
Remove-Item Env:HTTPS_PROXY, Env:HTTP_PROXY, Env:https_proxy, Env:http_proxy, Env:CARGO_HTTP_PROXY -ErrorAction SilentlyContinue
Push-Location $root
try {
    cargo build --release --offline
    if ($LASTEXITCODE -ne 0) { throw "后端构建失败" }
} finally { Pop-Location }

$exe = Join-Path $root 'target\release\data2x.exe'
Write-Host ""
Write-Host "构建完成：" -ForegroundColor Green
Write-Host "  $exe"
Write-Host ""
Write-Host "启动：在 $root 目录执行"
Write-Host "  .\target\release\data2x.exe"
Write-Host "然后打开 http://127.0.0.1:8787"