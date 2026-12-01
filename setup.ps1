winget install Microsoft.PowerShell --source winget

$pathSources = @(
    $env:Path
    [Environment]::GetEnvironmentVariable('Path', 'Machine')
    [Environment]::GetEnvironmentVariable('Path', 'User')
)
$userBin = Join-Path $env:USERPROFILE '.local\bin'
$env:Path = ($pathSources -split ';' | ? { $_ -and $_ -ne $userBin } | Select-Object -Unique) -join ';'

& pwsh -c {
    winget install Git.Git gerardog.gsudo --source winget
    Set-ExecutionPolicy -Scope CurrentUser Bypass -Force
    $ProgressPreference = 'SilentlyContinue'
    $bun = Join-Path $HOME '.local\bin\bun.exe'
    if (-not (Test-Path $bun)) {
        $tag = (Invoke-WebRequest 'https://github.com/oven-sh/bun/releases/latest' -Method Head).BaseResponse.RequestMessage.RequestUri.Segments[-1]
        $store = Join-Path $HOME ".local\opt\github\oven-sh\bun\$tag"
        $downloads = Join-Path $env:TEMP 'dotfiles-bootstrap'
        New-Item -ItemType Directory -Force $store, $downloads, (Split-Path $bun) | Out-Null
        Invoke-WebRequest "https://github.com/oven-sh/bun/releases/download/$tag/bun-windows-x64.zip" -OutFile (Join-Path $downloads 'bun.zip')
        Expand-Archive (Join-Path $downloads 'bun.zip') -DestinationPath $downloads -Force
        Copy-Item (Join-Path $downloads 'bun-windows-x64\bun.exe') (Join-Path $store 'bun.exe')
        New-Item -ItemType HardLink -Path $bun -Target (Join-Path $store 'bun.exe') | Out-Null
        Remove-Item $downloads -Recurse -Force
    }
    $env:Path = (Join-Path $HOME '.local\bin') + ';' + $env:Path
    $dotfilesDir = Join-Path $HOME 'projects\dotfiles'
    if (-not (Test-Path $dotfilesDir)) {
        git clone https://github.com/CatBraaain/dotfiles.git $dotfilesDir
    }
    gsudo {
        cd (Join-Path $HOME 'projects\dotfiles')
        bun undotfiles/install/windows.ts
        just winconfig
        just msime
        just apply
    }
}
