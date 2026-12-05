$pathSources = @(
    $env:Path
    [Environment]::GetEnvironmentVariable('Path', 'Machine')
    [Environment]::GetEnvironmentVariable('Path', 'User')
)
$separator = [IO.Path]::PathSeparator
$env:Path = ($pathSources -split $separator | Where-Object { $_ } | Select-Object -Unique) -join $separator

& pwsh -c {
    Write-Output "installer PATH: $env:Path"
}
