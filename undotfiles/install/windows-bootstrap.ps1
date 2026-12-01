$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$bunId = 'Oven-sh.Bun'
$sourceId = 'Microsoft.Winget.Source_8wekyb3d8bbwe'
$productCode = "${bunId}_$sourceId"
$uninstallKey = "Microsoft\Windows\CurrentVersion\Uninstall\$productCode"
$userKey = "HKCU:\Software\$uninstallKey"
$managedBun = Join-Path $env:USERPROFILE '.local\bin\bun.exe'
$userLinks = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'
$machineLinks = Join-Path $env:ProgramFiles 'WinGet\Links'

function Get-BunRegistration([string]$Key) {
    try { Get-ItemProperty -LiteralPath $Key -ErrorAction Stop }
    catch [System.Management.Automation.ItemNotFoundException] { return }
}

function Test-TemporaryBun($Registration, [string]$Location) {
    return $Registration -and $Registration.InstallLocation -eq $Location -and
        $Registration.WinGetPackageIdentifier -eq $bunId -and
        $Registration.WinGetSourceIdentifier -eq $sourceId -and
        $Registration.WinGetInstallerType -eq 'portable'
}

function Test-BootstrapBun([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try { & $Path -e "process.exit(typeof Bun.YAML?.parse === 'function' ? 0 : 1)" 2>$null | Out-Null }
    catch { return $false }
    return $LASTEXITCODE -eq 0
}

if (Test-Path -LiteralPath $managedBun) {
    if (-not (Test-BootstrapBun $managedBun)) {
        throw "Existing managed Bun at $managedBun cannot read the installer configuration. Bun 1.2.21 or later is required."
    }
    $bun = $managedBun
} else {
    $bun = @(
        (Get-Command bun.exe -CommandType Application -All -ErrorAction SilentlyContinue).Source
        (Join-Path $userLinks 'bun.exe')
        (Join-Path $machineLinks 'bun.exe')
    ) | Where-Object { $_ } | Select-Object -Unique |
        Where-Object { Test-BootstrapBun $_ } | Select-Object -First 1
}

$temporaryLocation = $null
$cleanupFailure = $null
try {
    if (-not $bun) {
        $registered = @(
            Get-BunRegistration $userKey
            Get-BunRegistration "HKLM:\Software\$uninstallKey"
            Get-BunRegistration "HKLM:\Software\WOW6432Node\$uninstallKey"
        )
        $member = 'bun-windows-x64\bun.exe'
        foreach ($entry in $registered) {
            if ($entry.InstallLocation) {
                $candidate = Join-Path $entry.InstallLocation $member
                if (Test-BootstrapBun $candidate) {
                    $bun = $candidate
                    break
                }
            }
        }
        if (-not $bun) {
            if ($registered.Count -or ((Test-Path -LiteralPath $userLinks) -and
                (Get-ChildItem -LiteralPath $userLinks -Force | Where-Object Name -in 'bun.exe', 'bunx.exe'))) {
                throw 'An existing WinGet Bun registration or alias was found, but no compatible bun.exe is available. Bun 1.2.21 or later is required.'
            }
            $temporaryLocation = Join-Path ([IO.Path]::GetTempPath()) "dotfiles-bun-$([Guid]::NewGuid())"
            winget install --id $bunId --exact --source winget --scope user --architecture x64 --location $temporaryLocation --no-upgrade
            if ($LASTEXITCODE -ne 0) { throw "Temporary Bun installation failed (WinGet exit $LASTEXITCODE)." }
            $bun = Join-Path $temporaryLocation $member
            if (-not (Test-TemporaryBun (Get-BunRegistration $userKey) $temporaryLocation) -or
                -not (Test-BootstrapBun $bun)) {
                throw "WinGet did not register a usable temporary Bun at $temporaryLocation."
            }
        }
    }

    & $bun (Join-Path $PSScriptRoot 'windows.ts') --prepare-bootstrap
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $managedBun -PathType Leaf)) {
        throw 'Could not prepare Bun and gsudo from GitHub.'
    }
} finally {
    if ($temporaryLocation) {
        try {
            $entry = Get-BunRegistration $userKey
            if (Test-TemporaryBun $entry $temporaryLocation) {
                winget uninstall --product-code $productCode --exact --source winget --scope user --preserve
                if ($LASTEXITCODE -ne 0 -or (Test-TemporaryBun (Get-BunRegistration $userKey) $temporaryLocation)) {
                    throw "Could not uninstall temporary WinGet Bun at $temporaryLocation."
                }
            } elseif ($entry -or (Test-Path -LiteralPath $temporaryLocation)) {
                throw "Cannot verify ownership of temporary WinGet Bun at $temporaryLocation; leaving it untouched."
            }
        } catch {
            $cleanupFailure = $_
            Write-Warning $_.Exception.Message
        }
    }
}
if ($cleanupFailure) { throw $cleanupFailure }
