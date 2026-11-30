#Requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string] $Ref,

    [ValidateNotNullOrEmpty()]
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..' 'dist')
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$projectPath = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$repoPath = & git -C $projectPath rev-parse --show-toplevel
$commit = & git -C $repoPath rev-parse --verify --end-of-options "${Ref}^{commit}"
$sourcePath = 'Orzic for fusion'
$tree = & git -C $repoPath rev-parse --verify "${commit}:${sourcePath}"
$target = 'x86_64-pc-windows-msvc'
$outPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)

$runId = [guid]::NewGuid().ToString('N')
$targetRoot = Join-Path $projectPath 'target'
[void][IO.Directory]::CreateDirectory($targetRoot)
if ((Get-Item -LiteralPath $targetRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "构建目录不能是联接点或符号链接：$targetRoot"
}
# MSVC still has path-length limits when linking from a deep checkout.
$scratch = Join-Path $targetRoot ('r-' + $runId.Substring(0, 16))
if (Test-Path -LiteralPath $scratch) { throw "构建暂存目录已存在：$scratch" }
$stage = Join-Path $outPath ".orzic-release-$runId"

try {
    [void][IO.Directory]::CreateDirectory($scratch)
    $archivePath = Join-Path $scratch 'source.zip'
    & git -C $repoPath -c core.autocrlf=false -c core.eol=lf archive --format=zip "--output=$archivePath" $commit -- $sourcePath
    $sourceRoot = Join-Path $scratch 's'
    [IO.Compression.ZipFile]::ExtractToDirectory($archivePath, $sourceRoot)
    $source = Join-Path $sourceRoot $sourcePath
    $targetDir = Join-Path $scratch 'b'
    $releaseTemp = Join-Path $scratch 't'
    [void][IO.Directory]::CreateDirectory($releaseTemp)
    $originalTemp = $env:TEMP
    $originalTmp = $env:TMP
    $originalTmpDir = $env:TMPDIR

    Write-Host "正在构建提交 $commit（$target）"
    Push-Location -LiteralPath $source
    try {
        $env:TEMP = $releaseTemp
        $env:TMP = $releaseTemp
        $env:TMPDIR = $releaseTemp
        $rustc = (& rustc -vV) -join "`n"
        $cargo = & cargo --version
        & cargo build --release --locked --target $target --target-dir $targetDir --bin orzic-fusion | Out-Host
    } finally {
        $env:TEMP = $originalTemp
        $env:TMP = $originalTmp
        $env:TMPDIR = $originalTmpDir
        Pop-Location
    }

    $exeName = 'orzic-fusion.exe'
    $exe = Join-Path $targetDir $target 'release' $exeName
    [void][IO.Directory]::CreateDirectory($stage)
    $artifact = Join-Path $stage $exeName
    Copy-Item -LiteralPath $exe -Destination $artifact
    $artifactSha = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToLowerInvariant()

    $manifest = [ordered]@{
        schemaVersion = 1
        source = [ordered]@{
            commit = $commit
            tree = $tree
            path = $sourcePath
            cargoLockSha256 = (Get-FileHash -LiteralPath (Join-Path $source 'Cargo.lock') -Algorithm SHA256).Hash.ToLowerInvariant()
            extensionSha256 = (Get-FileHash -LiteralPath (Join-Path $source 'extensions' 'fusion-loop.ts') -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        build = [ordered]@{
            target = $target
            profile = 'release'
            rustc = $rustc
            cargo = $cargo
        }
        artifact = [ordered]@{
            file = $exeName
            size = (Get-Item -LiteralPath $artifact).Length
            sha256 = $artifactSha
        }
    }
    $manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $stage 'release.json') -Encoding utf8NoBOM

    $name = 'orzic-fusion-{0}-{1}' -f $commit.Substring(0, 12), $artifactSha.Substring(0, 16)
    $destination = Join-Path $outPath $name
    [IO.Directory]::Move($stage, $destination)
    $destination
} finally {
    if ([IO.Directory]::Exists($stage)) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
    if ([IO.Directory]::Exists($scratch)) {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
}
