#Requires -Version 5.1
<#
.SYNOPSIS
    安装或更新娱猫官方命令行工具 yumao（免装 Node.js 独立可执行文件，免管理员权限）。
.EXAMPLE
    irm https://ym.gumoon.cn/cli/install.ps1 | iex
.EXAMPLE
    $env:YUMAO_VERSION='v0.3.0'; irm https://ym.gumoon.cn/cli/install.ps1 | iex
#>
# 注意：禁止在顶层添加 [CmdletBinding()]，否则 `irm ... | iex` 会在 PowerShell 中报“意外属性 CmdletBinding”。
param(
    [string]$Version = $env:YUMAO_VERSION,
    [string]$DownloadBase = $env:YUMAO_DOWNLOAD_BASE,
    [string]$InstallDir = $env:YUMAO_INSTALL_DIR,
    [string]$ManifestUrl = $env:YUMAO_MANIFEST_URL
)

& {
    $ErrorActionPreference = 'Stop'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    if (-not $ManifestUrl) { $ManifestUrl = 'https://ym.gumoon.cn/cli/latest.json' }
    if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA 'Yumao\bin' }

    $assetName = 'yumao-windows-x64.exe'
    $manifest = $null

    Write-Host '[yumao] 正在获取最新版本信息…' -ForegroundColor Cyan
    try {
        $manifest = Invoke-RestMethod -Uri $ManifestUrl -UseBasicParsing -TimeoutSec 20
    } catch {
        if (-not $Version) {
            throw "无法读取版本清单 $ManifestUrl，且未通过 YUMAO_VERSION 指定版本号：$($_.Exception.Message)"
        }
    }

    $tag = if ($Version) {
        if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
    } elseif ($manifest -and $manifest.tag) {
        [string]$manifest.tag
    } else {
        throw '无法确定目标版本号，请设置 $env:YUMAO_VERSION 后重试。'
    }

    $base = $null
    if ($DownloadBase) {
        $base = $DownloadBase.TrimEnd('/')
    } elseif ($manifest -and $manifest.mirror_base) {
        $base = ([string]$manifest.mirror_base).TrimEnd('/')
    } elseif ($manifest -and $manifest.download_base -and (-not $Version -or $tag -eq $manifest.tag)) {
        $base = ([string]$manifest.download_base).TrimEnd('/')
    } else {
        $base = "https://github.com/YumaoCulture/cli/releases/download/$tag"
    }

    $binUrl = "$base/$assetName"
    $sumsUrl = "$base/SHA256SUMS.txt"

    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("yumao-install-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null

    try {
        $tmpBin = Join-Path $tmpDir $assetName
        $tmpSums = Join-Path $tmpDir 'SHA256SUMS.txt'

        Write-Host "[yumao] 正在下载 $tag ($assetName)…" -ForegroundColor Cyan
        Write-Host "        来源：$binUrl" -ForegroundColor DarkGray
        Invoke-WebRequest -Uri $binUrl -OutFile $tmpBin -UseBasicParsing -TimeoutSec 300

        Write-Host '[yumao] 正在校验 SHA-256 完整性…' -ForegroundColor Cyan
        Invoke-WebRequest -Uri $sumsUrl -OutFile $tmpSums -UseBasicParsing -TimeoutSec 30
        $expectedHash = $null
        foreach ($line in Get-Content -Path $tmpSums) {
            if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
                $hashCandidate = $Matches[1].ToLowerInvariant()
                $fileCandidate = $Matches[2].Trim()
                if ($fileCandidate -eq $assetName) {
                    $expectedHash = $hashCandidate
                    break
                }
            }
        }
        if (-not $expectedHash) {
            throw "SHA256SUMS.txt 中未找到 $assetName 的校验记录，已中止安装。"
        }
        $actualHash = (Get-FileHash -Path $tmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $expectedHash) {
            throw "SHA-256 校验失败！期望 $expectedHash，实际 $actualHash，已中止安装。"
        }
        Write-Host "        SHA-256 校验通过：$actualHash" -ForegroundColor Green

        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
        $destPath = Join-Path $InstallDir 'yumao.exe'
        try {
            Move-Item -Path $tmpBin -Destination $destPath -Force
        } catch {
            throw "无法写入 $destPath（若已有正在运行的 yumao.exe 请先关闭后重试）：$($_.Exception.Message)"
        }

        # 自动加入当前用户 PATH（免管理员权限）
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $entries = @()
        if ($userPath) {
            $entries = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
        }
        $normTarget = $InstallDir.TrimEnd('\').ToLowerInvariant()
        $existsInUserPath = $false
        foreach ($entry in $entries) {
            if ($entry.Trim().TrimEnd('\').ToLowerInvariant() -eq $normTarget) {
                $existsInUserPath = $true
                break
            }
        }
        if (-not $existsInUserPath) {
            $newUserPath = if ($entries.Count -gt 0) { ($entries + $InstallDir) -join ';' } else { $InstallDir }
            [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
            Write-Host "[yumao] 已将 $InstallDir 加入当前用户 PATH（新开终端自动生效）。" -ForegroundColor Green
        }

        $sessionEntries = ($env:Path -split ';') | ForEach-Object { $_.Trim().TrimEnd('\').ToLowerInvariant() }
        if ($sessionEntries -notcontains $normTarget) {
            $env:Path = "$InstallDir;$env:Path"
        }

        $installedVersion = (& $destPath --version).Trim()
        Write-Host ""
        Write-Host "[yumao] 安装完成！版本：$installedVersion（位置：$destPath）" -ForegroundColor Green
        Write-Host "        下一步：运行 yumao auth login 完成登录，或 yumao --help 查看帮助。" -ForegroundColor Cyan
    } finally {
        Remove-Item -Recurse -Force -Path $tmpDir -ErrorAction SilentlyContinue
    }
}
