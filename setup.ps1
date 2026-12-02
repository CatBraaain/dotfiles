# In pwsh, PATH changes from winget install take effect immediately.
# No manual PATH refresh is needed after installation.

winget install Microsoft.PowerShell --source winget

$pathSources = @(
    $env:Path
    [Environment]::GetEnvironmentVariable('Path', 'Machine')
    [Environment]::GetEnvironmentVariable('Path', 'User')
)
$userBin = Join-Path $env:USERPROFILE '.local\bin'
$env:Path = ($pathSources -split ';' | ? { $_ -and $_ -ne $userBin } | Select-Object -Unique) -join ';'

& pwsh -c {
    winget install Git.Git --source winget
    Set-ExecutionPolicy -Scope CurrentUser Bypass -Force
    $ErrorActionPreference = 'Stop'
    $dotfilesDir = Join-Path $HOME 'projects\dotfiles'
    if (-not (Test-Path -LiteralPath $dotfilesDir)) {
        git clone https://github.com/CatBraaain/dotfiles.git $dotfilesDir
    }

    $userBin = Join-Path $env:USERPROFILE '.local\bin'
    $installBun = -not (Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue)
    if ($installBun) {
        winget install --id Oven-sh.Bun --exact --source winget --scope user --no-upgrade
    }

    bun.exe (Join-Path $dotfilesDir 'undotfiles\install\windows.ts') --prepare-bootstrap

    & (Join-Path $userBin 'gsudo.exe') {
        Set-Location -LiteralPath (Join-Path $HOME 'projects\dotfiles') -ErrorAction Stop
        $userBin = Join-Path $env:USERPROFILE '.local\bin'
        $env:Path = "$userBin;$env:Path"
        & (Join-Path $userBin 'bun.exe') undotfiles/install/windows.ts
        just winconfig
        just msime
        just apply
    }

    if ($installBun) {
        winget uninstall --id Oven-sh.Bun --exact --source winget --scope user
    }
}
