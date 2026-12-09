# In pwsh, PATH changes from winget install take effect immediately.
# But not in powershell and this script is for powershell.

winget install Microsoft.PowerShell --source winget

$pathSources = @(
    $env:Path
    [Environment]::GetEnvironmentVariable('Path', 'Machine')
    [Environment]::GetEnvironmentVariable('Path', 'User')
)
$env:Path = ($pathSources -split ';' | ? { $_ } | Select-Object -Unique) -join ';'

& pwsh -c {
    winget install Git.Git --source winget
    Set-ExecutionPolicy -Scope CurrentUser Bypass -Force
    $ErrorActionPreference = 'Stop'
    $dotfilesDir = "$HOME/projects/dotfiles"
    if (-not (Test-Path -LiteralPath $dotfilesDir)) {
        git clone https://github.com/CatBraaain/dotfiles.git $dotfilesDir
    }

    $userBin = Join-Path $env:USERPROFILE '.local/bin'
    if (-not (Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        irm bun.sh/install.ps1 | iex
    }

    bun.exe (Join-Path $dotfilesDir 'undotfiles/install/windows.ts') --prepare-bootstrap

    & (Join-Path $userBin 'gsudo.exe') {
        Set-Location -LiteralPath "$HOME/projects/dotfiles" -ErrorAction Stop
        bun.exe undotfiles/install/windows.ts
        $userBin = Join-Path $env:USERPROFILE '.local/bin'
        $env:Path = "$userBin;$env:Path"
        just winconfig
        just msime
        just apply
    }
}
