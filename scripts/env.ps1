# 载入构建环境：MSVC + Rust 工具链 + 代理
# 用法： . .\scripts\env.ps1

$vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
$rustbin = 'C:\Users\Administrator\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin'

if (Test-Path $rustbin) { $env:PATH = "$rustbin;$env:PATH" }

if (Test-Path $vcvars) {
    cmd /c "`"$vcvars`" >nul 2>&1 && set" | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') {
            $k = $matches[1]; $v = $matches[2]
            if ($k -and $k -notmatch '^(PROMPT|PSModulePath)$') {
                [System.Environment]::SetEnvironmentVariable($k, $v, 'Process')
            }
        }
    }
}

$proxy = 'http://127.0.0.1:7897'
$env:HTTPS_PROXY = $proxy
$env:HTTP_PROXY = $proxy
$env:https_proxy = $proxy
$env:http_proxy = $proxy
$env:NO_PROXY = 'localhost,127.0.0.1,192.168.0.0/16'
$env:no_proxy = $env:NO_PROXY
$env:CARGO_HTTP_CHECK_REVOKE = 'false'
# cargo 的 libcurl 走 Clash 时需要显式指定代理并关闭多路复用，否则连接 index.crates.io 会被拒
$env:CARGO_HTTP_PROXY = $proxy
$env:CARGO_HTTP_MULTIPLEXING = 'false'
$env:CARGO_NET_RETRY = '3'