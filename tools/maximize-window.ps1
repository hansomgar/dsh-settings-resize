# Maximize the DSH main window once, then exit.
#
# Invoked by the dsh-settings-resize plugin when DSH starts (see lib/index.js). It does not
# stay resident: it waits for the main window to appear, sends one maximize command, and
# exits. Nothing is left running, so restoring or resizing the window afterwards is never
# fought with.
#
# Why the plugin cannot do this itself: the DSH Host (where plugin code runs) is a separate
# process from the Electron process that owns the window, and no IPC channel exposes window
# geometry. A child process can use the Win32 window API, which is what this script does.
#
# Arguments:
#   -TimeoutSeconds  how long to wait for the window to appear (default 60)

param([int] $TimeoutSeconds = 60)

$ErrorActionPreference = 'Stop'

if (-not ('DshMaxWin' -as [type])) {
  Add-Type -Namespace '' -Name 'DshMaxWin' -MemberDefinition @'
[DllImport("user32.dll")]
public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")]
public static extern bool IsZoomed(IntPtr hWnd);
[DllImport("user32.dll")]
public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
'@
}

$SW_MAXIMIZE = 3
# The main window is ~1280 px wide at minimum; the first-run dialog is 600 px, so a width test
# tells them apart without depending on a localized title.
$MIN_MAIN_WIDTH = 900

function Get-MainWindow {
  $proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($null -eq $proc) { return $null }
  $proc.Refresh()
  if ($proc.MainWindowHandle -eq 0) { return $null }

  $rect = New-Object DshMaxWin+RECT
  if (-not [DshMaxWin]::GetWindowRect($proc.MainWindowHandle, [ref]$rect)) { return $null }
  if (($rect.Right - $rect.Left) -lt $MIN_MAIN_WIDTH) { return $null }

  return $proc
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$proc = $null

# The Host starts before the Electron window is shown, so wait for it.
while ((Get-Date) -lt $deadline) {
  $proc = Get-MainWindow
  if ($null -ne $proc) { break }
  Start-Sleep -Milliseconds 300
}

if ($null -eq $proc) {
  Write-Output 'no-window'
  exit 0
}

$handle = $proc.MainWindowHandle
if ([DshMaxWin]::IsZoomed($handle)) {
  Write-Output 'already-maximized'
  exit 0
}

[void][DshMaxWin]::ShowWindow($handle, $SW_MAXIMIZE)
Write-Output 'maximized'
exit 0