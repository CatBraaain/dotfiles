import {
  readRegistrationPlan,
  type RegistrationPlan,
  validateRegistrationPlan,
  webStoreUpdateUrl,
} from "./registration";

const chromeRegistryPath = String.raw`Software\Google\Chrome\Extensions`;

export async function applyChromeExtensions(
  plan: RegistrationPlan,
  registryPath = chromeRegistryPath,
): Promise<void> {
  validateRegistrationPlan(plan);
  const encodedScript = Buffer.from(registryScript, "utf16le").toString("base64");
  const child = Bun.spawn(
    [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      encodedScript,
    ],
    {
      stdin: new Blob([JSON.stringify({ ...plan, registryPath, updateUrl: webStoreUpdateUrl })]),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`Chrome registry update failed (PowerShell exit code ${exitCode})`);
  }
}

const registryScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$registry = [Microsoft.Win32.Registry]::CurrentUser
$settings = ConvertFrom-Json ([Console]::In.ReadToEnd())
$valueName = 'update_url'

function Register-Extension($extensionId) {
    $keyPath = $settings.registryPath + '\' + $extensionId
    $key = $registry.CreateSubKey($keyPath)
    try {
        if (Test-WebStoreUpdateUrl $key $extensionId) { return }
        if ($key.GetValueNames() -contains 'path') {
            throw "Existing local registration for Chrome extension $extensionId; left unchanged."
        }
        $key.SetValue($valueName, $settings.updateUrl, [Microsoft.Win32.RegistryValueKind]::String)
        Write-Output "registered $extensionId"
    } finally {
        $key.Dispose()
    }
}

function Unregister-Extension($extensionId) {
    $keyPath = $settings.registryPath + '\' + $extensionId
    $key = $registry.OpenSubKey($keyPath, $true)
    if ($null -eq $key) { return }

    try {
        if (Test-WebStoreUpdateUrl $key $extensionId) {
            $key.DeleteValue($valueName)
            Write-Output "unregistered $extensionId"
        }
    } finally {
        $key.Dispose()
    }
}

function Test-WebStoreUpdateUrl($key, $extensionId) {
    if ($key.GetValueNames() -notcontains $valueName) { return $false }

    $isWebStoreUrl = $key.GetValueKind($valueName) -eq [Microsoft.Win32.RegistryValueKind]::String -and
        $key.GetValue($valueName) -ceq $settings.updateUrl
    if (-not $isWebStoreUrl) {
        throw "Unexpected update_url for Chrome extension $extensionId; left unchanged."
    }
    return $true
}

$hasFailure = $false
foreach ($action in @('register', 'unregister')) {
    foreach ($extensionId in $settings.$action) {
        try {
            if ($action -eq 'register') {
                Register-Extension $extensionId
            } else {
                Unregister-Extension $extensionId
            }
        } catch {
            [Console]::Error.WriteLine("Failed to $action Chrome extension $extensionId. $($_.Exception.Message)")
            $hasFailure = $true
        }
    }
}
if ($hasFailure) { exit 1 }
`;

if (import.meta.main && process.platform === "win32") {
  if (!process.env.DOTFILES_DIST_DIR) {
    throw new Error("Chrome extensions must run as a dotfiles apply hook");
  }
  await applyChromeExtensions(await readRegistrationPlan());
}
