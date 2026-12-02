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
        if ($LASTEXITCODE -ne 0) { throw 'Could not clone the dotfiles repository.' }
    }

    & (Join-Path $dotfilesDir 'undotfiles\install\windows-bootstrap.ps1')
    $userBin = Join-Path $env:USERPROFILE '.local\bin'
    $env:Path = "$userBin;$env:Path"
    & (Join-Path $userBin 'gsudo.exe') {
        cd (Join-Path $HOME 'projects\dotfiles')
        bun undotfiles/install/windows.ts
        just winconfig
        just msime
        just apply
    }
}
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
