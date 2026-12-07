[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Set-PSReadLineOption -PredictionSource None

Remove-Item -Force "Alias:where"
Remove-Item -Force "Alias:cp"
Remove-Item -Force "Alias:rm"
Remove-Item -Force "Alias:select"
Remove-Item -Force "Alias:sleep"
Remove-Item -Force "Alias:sort"
Set-Alias -Name "where" -Value "where.exe"
Set-Alias -Name "which" -Value "where.exe"

Set-Alias -Name "a" -Value "pi-mux"
Set-Alias -Name "dc" -Value "docker compose"
Set-Alias -Name "docker-inspect" -Value "docker exec -it %* /bin/sh"
Set-Alias -Name "j" -Value "just"
Set-Alias -Name "mise-init" -Value "mise gen config -o mise.toml"
Set-Alias -Name "mr" -Value "mise run"
Set-Alias -Name "pi" -Value "pi.exe"
Set-Alias -Name "uv-python-update" -Value "uv python install --reinstall 3.11 3.12 3.13"
Set-Alias -Name "wslfit" -Value "Optimize-WslStorage"

function just-init {
    "_:`n  @just --list --unsorted" | Out-File -Encoding utf8 justfile
}

function uv-init {
    uv init --bare; uv venv
}

function bunr {
    bun run $args
}

function eza-tree {
    eza --git-ignore --group-directories-first --tree $args
}

function prompt {
    $path = $PWD.Path
    $homePrefix = $HOME + [IO.Path]::DirectorySeparatorChar
    if ($path -eq $HOME -or $path.StartsWith($homePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        $path = '~' + $path.Substring($HOME.Length)
    }
    "$path $('>' * ($nestedPromptLevel + 1)) "
}

function restart-ime {
    [CmdletBinding(SupportsShouldProcess)]
    param()

    $brokerPath = Join-Path ([Environment]::SystemDirectory) 'IME/SHARED/ImeBroker.exe'
    if (-not (Test-Path -LiteralPath $brokerPath -PathType Leaf)) {
        throw "Microsoft IME broker not found: $brokerPath"
    }

    $sessionId = (Get-Process -Id $PID -ErrorAction Stop).SessionId
    if (-not $PSCmdlet.ShouldProcess("Microsoft IME broker in session $sessionId", 'Restart')) {
        return
    }

    function Get-SessionImeBroker {
        Get-Process -Name ImeBroker -ErrorAction SilentlyContinue |
            ? { $_.SessionId -eq $sessionId -and $_.Path -eq $brokerPath }
    }

    $timeoutSeconds = 5
    $brokers = @(Get-SessionImeBroker)
    if ($brokers.Count -gt 0) {
        Stop-Process -InputObject $brokers -ErrorAction Stop
        Wait-Process -InputObject $brokers -Timeout $timeoutSeconds -ErrorAction Stop
    }

    if (Get-SessionImeBroker) {
        return
    }

    Start-Process -FilePath $brokerPath -ArgumentList '-Embedding' -WorkingDirectory (Split-Path -Parent $brokerPath) -ErrorAction Stop
    $startupTimer = [Diagnostics.Stopwatch]::StartNew()
    $pollIntervalMilliseconds = 100
    while (-not (Get-SessionImeBroker)) {
        if ($startupTimer.Elapsed.TotalSeconds -ge $timeoutSeconds) {
            throw "Microsoft IME broker did not start in session $sessionId."
        }
        Start-Sleep -Milliseconds $pollIntervalMilliseconds
    }
}

function Optimize-WslStorage {
    [CmdletBinding(SupportsShouldProcess)]
    param()

    $registryPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
    [guid]$distributionId = (Get-ItemProperty -LiteralPath $registryPath -ErrorAction Stop).DefaultDistribution
    $distributionPath = Join-Path $registryPath $distributionId.ToString('B')
    $distribution = Get-ItemProperty -LiteralPath $distributionPath -ErrorAction Stop
    if ($distribution.Version -ne 2) {
        throw 'The default WSL distribution must use WSL 2.'
    }

    $vhdName = 'ext4.vhdx'
    $vhdNameProperty = $distribution.PSObject.Properties['VhdFileName']
    if ($null -ne $vhdNameProperty -and -not [string]::IsNullOrWhiteSpace($vhdNameProperty.Value)) {
        $vhdName = [string]$vhdNameProperty.Value
    }
    if ($vhdName.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or [IO.Path]::GetExtension($vhdName) -ne '.vhdx') {
        throw 'The default WSL distribution has an invalid VHDX file name.'
    }
    $vhd = Get-Item -LiteralPath (Join-Path $distribution.BasePath $vhdName) -ErrorAction Stop
    if ($vhd -isnot [IO.FileInfo]) {
        throw 'The registered WSL VHDX path must point to a file.'
    }

    $target = "$($distribution.DistributionName): $($vhd.FullName)"
    $action = 'Compact this VHDX'
    if ($WhatIfPreference) {
        [void]$PSCmdlet.ShouldProcess($target, $action)
        return
    }

    $system = [Environment]::SystemDirectory
    $wsl = Get-Command -Name (Join-Path $system 'wsl.exe') -CommandType Application -ErrorAction Stop
    $requireStopped = {
        $running = & $wsl --list --running --quiet
        if ($LASTEXITCODE -ne 0) {
            throw "Could not check whether WSL is running (exit code $LASTEXITCODE). The VHDX was not compacted."
        }
        if (-not [string]::IsNullOrWhiteSpace(($running -join '').Replace("`0", ''))) {
            throw "WSL is running. Run 'wsl --shutdown' before running wslfit."
        }
        try {
            [IO.File]::Open($vhd.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None).Dispose()
        }
        catch [IO.IOException] {
            $sharingViolation = 0x80070020
            $lockViolation = 0x80070021
            if ($_.Exception.GetBaseException().HResult -in $sharingViolation, $lockViolation) {
                throw "The WSL VHDX is still in use. Run 'wsl --shutdown' before running wslfit."
            }
            throw
        }
    }
    & $requireStopped

    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run wslfit from an administrator PowerShell session.'
    }
    $confirmation = Microsoft.PowerShell.Utility\Read-Host -Prompt "$action`n$target`nContinue? [y/N]" -ErrorAction Stop
    if ($confirmation -ne 'y') {
        return
    }

    $hyperVPath = Join-Path $system 'WindowsPowerShell\v1.0\Modules\Hyper-V'
    $hyperV = Import-Module -Name $hyperVPath -PassThru -ErrorAction Stop
    $optimize = $hyperV.ExportedCommands['Optimize-VHD']
    if ($null -eq $optimize) {
        throw 'The Windows Hyper-V module does not export Optimize-VHD.'
    }

    $before = (Get-Item -LiteralPath $vhd.FullName -ErrorAction Stop).Length
    & $requireStopped
    & $optimize -Path $vhd.FullName -Confirm:$false -ErrorAction Stop
    $after = (Get-Item -LiteralPath $vhd.FullName -ErrorAction Stop).Length
    [pscustomobject]@{
        Distribution = $distribution.DistributionName
        VhdPath      = $vhd.FullName
        BeforeGiB    = [Math]::Round($before / 1GB, 2)
        AfterGiB     = [Math]::Round($after / 1GB, 2)
        ReclaimedGiB = [Math]::Round(($before - $after) / 1GB, 2)
    }
}

# DO NOT MODIFY -- coreutils -- 60b36fc6-2d59-49df-be51-28dd2f4c3c9a
# vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv
# Inlining the template into the profile shaves off ~10ms (25%).
$script:__COREUTILS__ = [System.Collections.Generic.HashSet[string]]::new(
    [string[]]@(
        'arch', 'b2sum', 'base32', 'base64', 'basename',
        'basenc', 'cat', 'cksum', 'comm', 'cp',
        'csplit', 'cut', 'date', 'df', 'dirname',
        'du', 'echo', 'env', 'expr', 'factor',
        'false', 'find', 'fmt', 'fold', 'grep',
        'head', 'hostname', 'join', 'la', 'link',
        'ln', 'ls', 'md5sum', 'mkdir', 'mktemp',
        'mv', 'nl', 'nproc', 'numfmt', 'od',
        'pathchk', 'pr', 'printenv', 'printf', 'ptx',
        'pwd', 'readlink', 'realpath', 'rm', 'rmdir',
        'seq', 'sha1sum', 'sha224sum', 'sha256sum', 'sha384sum',
        'sha512sum', 'shuf', 'sleep', 'sort', 'split',
        'stat', 'sum', 'tac', 'tail', 'tee',
        'test', 'touch', 'tr', 'true', 'truncate',
        'tsort', 'unexpand', 'uniq', 'unlink', 'uptime',
        'wc', 'xargs', 'yes'
    ),
    [System.StringComparer]::OrdinalIgnoreCase
)

$script:__COREUTILS_FAST_SKIP__ = [regex]::new(
    '\b(?:' + ($script:__COREUTILS__ -join '|') + ')\b',
    [System.Text.RegularExpressions.RegexOptions]::Compiled -bor `
        [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
)

# Casting the scriptblock to Func<Ast,bool> once and reusing it avoids the
# per-FindAll scriptblock-to-delegate wrapping overhead (~1.7x faster).
$script:__COREUTILS_CMD_PREDICATE__ = [System.Func[System.Management.Automation.Language.Ast, bool]] {
    param($n) $n -is [System.Management.Automation.Language.CommandAst]
}

$script:__COREUTILS_ARG_SPECIAL__ = [char[]] @("'", '"', '`', '$')

# Wrap arguments into quotes. By being a function we can properly handle $variables.
# As per MSVCRT, any `\` before `"` must be doubled to escape them.
function global:__coreutils_q {
    param($s)
    '"' + (([string]$s) -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

# PowerShell tokenizes `*"a"*` as [BareWord] instead of the expected [DoubleQuoted, BareWord, DoubleQuoted].
# To work around that we use... regex. Group 1 = 'single', 2 = "double", 3 = `escape, 4 = bare run.
$script:__COREUTILS_ARG_RX__ = [regex]::new(
    "'((?:[^']|'')*)'|""((?:[^""``]|""""|``.)*)""|``(.)|([^'""``]+)",
    [System.Text.RegularExpressions.RegexOptions]::Compiled
)
$script:__COREUTILS_ARG_EVAL__ = [System.Text.RegularExpressions.MatchEvaluator] {
    param($m)
    if ($m.Groups[1].Success) {
        # Single-quoted: literal. PS '' -> ', then MSVCRT-quote.
        $body = $m.Groups[1].Value.Replace("''", "'")
        if ($body -match '^(.*?)(\\+)$') {
            return '"' + ($matches[1] -replace '(\\*)"', '$1$1\"') + '"' + $matches[2]
        }
        return '"' + ($body -replace '(\\*)"', '$1$1\"') + '"'
    }
    if ($m.Groups[2].Success) {
        # Double-quoted: collapse PS quote-escapes to raw " / ', let ExpandString
        # resolve `n / `t / $var, then MSVCRT-quote.
        $body = $m.Groups[2].Value.
        Replace('`"', '"').
        Replace("``'", "'").
        Replace('""', '"')
        $body = $ExecutionContext.InvokeCommand.ExpandString($body)
        if ($body -match '^(.*?)(\\+)$') {
            return '"' + ($matches[1] -replace '(\\*)"', '$1$1\"') + '"' + $matches[2]
        }
        return '"' + ($body -replace '(\\*)"', '$1$1\"') + '"'
    }
    if ($m.Groups[3].Success) {
        # Backtick-escaped char outside a string: " -> \"; everything else
        # becomes a one-char quoted region so glob metas stay literal.
        $c = $m.Groups[3].Value
        if ($c -eq '"') {
            return '\"'
        }
        return '"' + $c + '"'
    }
    # Bare run: passed through unquoted so coreutils can glob it; expand $vars.
    return $ExecutionContext.InvokeCommand.ExpandString($m.Groups[4].Value)
}

# PSConsoleHostReadLine override that rewrites coreutils command names to their
# .cmd equivalents after PSReadLine returns (history keeps the original).
#
# Why .cmd over .exe: PSNativeCommandArgumentPassing = 'Windows' results in a behavior
# where passing bare quotes to CreateProcess() is impossible. This prevents us from
# passing "*" as "*" to coreutils and instead will be given as a bare *.
# This causes it to treat it as a glob pattern. "*.cmd" files however are automatically
# treated as PSNativeCommandArgumentPassing = 'Legacy', which preserves quotes.
# It is the only possible workaround and the only way coreutils can work at all.
function PSConsoleHostReadLine {
    [System.Diagnostics.DebuggerHidden()]
    param()

    $lastRunStatus = $?
    Microsoft.PowerShell.Core\Set-StrictMode -Off
    $line = [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastRunStatus)

    # If the line contains no coreutils name, we don't need to parse the AST at all.
    if (-not $script:__COREUTILS_FAST_SKIP__.IsMatch($line)) {
        return $line
    }

    $ast = [System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$null, [ref]$null)
    $commands = $ast.FindAll($script:__COREUTILS_CMD_PREDICATE__, $true)

    # Process right-to-left so earlier offsets stay valid after each splice.
    # In-place reverse beats Sort-Object for the typical 1-command line.
    if ($commands.Count -gt 1) {
        $commands = [System.Collections.Generic.List[object]]::new($commands)
        $commands.Reverse()
    }

    foreach ($cmd in $commands) {
        $name = $cmd.GetCommandName()
        if (!$name) {
            continue
        }

        $baseName = $name
        if ($name.EndsWith('.exe') -or $name.EndsWith('.cmd')) {
            $baseName = $name.Substring(0, $name.Length - 4)
        }
        if (!$script:__COREUTILS__.Contains($baseName)) {
            continue
        }

        # ls/la get colour + listing flags injected; la also rewrites to ls.
        $cmdElement = $cmd.CommandElements[0]
        $start = $cmdElement.Extent.StartOffset
        $end = $cmdElement.Extent.EndOffset
        $replacement = "& 'C:\Program Files\coreutils\cmd\"

        switch ($baseName) {
            'la' { $replacement += "ls.cmd' --color=auto -AFhl" }
            'ls' { $replacement += "ls.cmd' --color=auto" }
            default { $replacement += "$baseName.cmd'" }
        }

        # Walk command elements, merging adjacent ones whose extents touch
        # (e.g. `'a'*` parses as [SingleQuoted, BareWord] but is one shell word).
        # The inverse case `*'a'*` parses as a single BareWord whose text
        # contains the embedded quotes, which is why AST-only analysis
        # isn't enough and we still need to re-tokenize the source span.
        $argsStart = $end
        $argsEnd = $cmd.Extent.EndOffset
        $rewrittenArgs = ''
        $elements = $cmd.CommandElements
        $count = $elements.Count
        $i = 1
        while ($i -lt $count) {
            $first = $elements[$i]
            $wordStart = $first.Extent.StartOffset
            $wordEnd = $first.Extent.EndOffset
            $merged = $false
            while ($i + 1 -lt $count -and $elements[$i + 1].Extent.StartOffset -eq $wordEnd) {
                $i++
                $wordEnd = $elements[$i].Extent.EndOffset
                $merged = $true
            }
            $source = $line.Substring($wordStart, $wordEnd - $wordStart)
            $rewrittenArgs += $line.Substring($argsStart, $wordStart - $argsStart)
            $argsStart = $wordEnd
            # IndexOfAny beats running the regex per arg.
            if ($source.IndexOfAny($script:__COREUTILS_ARG_SPECIAL__) -lt 0) {
                $rewrittenArgs += $source
                $i++
                continue
            }
            # A single un-merged PS expression that needs $var resolution
            # (bare $var, "...$var...", $x.Member, $($expr), etc.).
            # Defer evaluation to runtime so the value reaches coreutils as a literal arg.
            # This matches POSIX behaviour where variable expansions don't result in globbing.
            if (-not $merged -and
                ($first -is [System.Management.Automation.Language.VariableExpressionAst] -or
                $first -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -or
                $first -is [System.Management.Automation.Language.MemberExpressionAst])) {
                $rewrittenArgs += '(__coreutils_q ' + $source + ')'
                $i++
                continue
            }
            # Slow path: re-tokenise and re-emit as MSVCRT-style quoting,
            # then wrap in PS single quotes so PS hands the body verbatim.
            $windowsQuoted = $script:__COREUTILS_ARG_RX__.Replace($source, $script:__COREUTILS_ARG_EVAL__)
            $rewrittenArgs += "'" + $windowsQuoted.Replace("'", "''") + "'"
            $i++
        }
        $rewrittenArgs += $line.Substring($argsStart, $argsEnd - $argsStart)

        $line = $line.Substring(0, $start) + $replacement + $rewrittenArgs + $line.Substring($argsEnd)
    }

    return $line
}
# ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
# DO NOT MODIFY -- coreutils -- 60b36fc6-2d59-49df-be51-28dd2f4c3c9a
