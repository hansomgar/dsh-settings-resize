# Remember the DSH window's position and size, and restore them on the next start.
#
# Started by the dsh-settings-resize plugin when DSH boots (see lib/index.js). It does two
# things and nothing else:
#
#   1. Restore: apply the saved placement (position, size, and whether it was maximized).
#      With no saved placement yet, maximize once — the behaviour this replaced.
#   2. Record: watch the placement and save it once it settles. It only READS the window; it
#      never moves or resizes it, so resizing by hand is never fought with.
#
# It exits as soon as the DSH window is gone, so its lifetime is the app session, not the
# machine session.
#
# Coordinates: the placement is READ with GetWindowPlacement, whose rcNormalPosition is in
# workspace coordinates (relative to the work-area origin — 69 px here, with the taskbar on the
# left), and WRITTEN with SetWindowPos, which is in screen coordinates. The work-area origin is
# therefore added back explicitly on restore. Mixing the two without that conversion is a real
# bug this went through: it moved the window by exactly the taskbar offset.
#
# Why a helper process at all: the DSH window belongs to the Electron process, while plugin
# code runs in the separate DSH Host process, and no IPC channel exposes window geometry.
#
# Arguments:
#   -TimeoutSeconds  how long to wait for the window to appear (default 60)
#   -StatePath       where the placement is stored (default under %LOCALAPPDATA%)

param(
  [int] $TimeoutSeconds = 60,
  # Apply the saved placement once and exit; used for verification.
  [switch] $ApplyOnly,
  [string] $StatePath = (Join-Path $env:LOCALAPPDATA 'dsh-window-keeper\state.json')
)

$ErrorActionPreference = 'Stop'

if (-not ('DshWinKeeper' -as [type])) {
  Add-Type -Namespace '' -Name 'DshWinKeeper' -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
  public int length; public int flags; public int showCmd;
  public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
}
'@
}

[void][DshWinKeeper]::SetProcessDPIAware()

# The work-area origin converts between the two coordinate spaces used below.
if (-not ('System.Windows.Forms.Screen' -as [type])) {
  Add-Type -AssemblyName System.Windows.Forms
}

$SW_SHOWNORMAL = 1
$SW_SHOWMAXIMIZED = 3
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010
# The main window is ~1280 px wide at minimum; the first-run dialog is 600 px, so a width test
# tells them apart without depending on a localized title.
$MIN_MAIN_WIDTH = 900

function Get-MainWindow {
  $proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($null -eq $proc) { return $null }
  $proc.Refresh()
  if ($proc.MainWindowHandle -eq 0) { return $null }
  if (-not [DshWinKeeper]::IsWindow([IntPtr]$proc.MainWindowHandle)) { return $null }

  $rect = New-Object DshWinKeeper+RECT
  if (-not [DshWinKeeper]::GetWindowRect([IntPtr]$proc.MainWindowHandle, [ref]$rect)) { return $null }
  if (($rect.Right - $rect.Left) -lt $MIN_MAIN_WIDTH) { return $null }

  return $proc
}

# Returns the placement as plain values.
# A WINDOWPLACEMENT struct returned from a function gets wrapped by PowerShell, and its nested
# fields then read back as zero — so the struct never crosses a function boundary; only these
# plain values do.
function Get-PlacementValues([IntPtr] $handle) {
  $wp = New-Object DshWinKeeper+WINDOWPLACEMENT
  $wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf([type][DshWinKeeper+WINDOWPLACEMENT])
  $wp.ptMinPosition = New-Object DshWinKeeper+POINT
  $wp.ptMaxPosition = New-Object DshWinKeeper+POINT
  $wp.rcNormalPosition = New-Object DshWinKeeper+RECT
  if (-not [DshWinKeeper]::GetWindowPlacement($handle, [ref]$wp)) { return $null }

  $r = $wp.rcNormalPosition
  return [pscustomobject]@{
    x         = [int]$r.Left
    y         = [int]$r.Top
    w         = [int]($r.Right - $r.Left)
    h         = [int]($r.Bottom - $r.Top)
    # A minimized window is stored as normal so it never reopens minimized.
    maximized = ($wp.showCmd -eq $SW_SHOWMAXIMIZED)
  }
}

function Save-Placement([object] $values) {
  try {
    $dir = Split-Path -Parent $StatePath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $values | ConvertTo-Json -Compress | Set-Content -LiteralPath $StatePath -Encoding utf8
  } catch {
    # A failed write only costs the next restore.
  }
}

function Read-SavedPlacement {
  try {
    if (-not (Test-Path -LiteralPath $StatePath)) { return $null }
    $raw = Get-Content -LiteralPath $StatePath -Raw | ConvertFrom-Json
    if ($null -eq $raw -or $null -eq $raw.w -or $null -eq $raw.h) { return $null }
    if ([int]$raw.w -lt $MIN_MAIN_WIDTH) { return $null }
    return $raw
  } catch {
    return $null
  }
}

function Apply-Placement([IntPtr] $handle, [object] $saved) {
  if ($null -eq $saved) {
    # First run with no record: maximize, which is what this helper originally did.
    [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWMAXIMIZED)
    return 'maximized-first-run'
  }

  if ($saved.maximized -eq $true) {
    # Leave the restored rectangle alone; the user asked for a maximized window.
    [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWMAXIMIZED)
    return 'restored-maximized'
  }

  # Saved values are workspace coordinates; SetWindowPos wants screen coordinates.
  $work = [System.Windows.Forms.Screen]::FromHandle($handle).WorkingArea
  $screenX = [int]$work.X + [int]$saved.x
  $screenY = [int]$work.Y + [int]$saved.y

  # Un-maximize first: SetWindowPos on a maximized window only moves the restored frame.
  [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWNORMAL)
  Start-Sleep -Milliseconds 150
  $ok = [DshWinKeeper]::SetWindowPos(
    $handle, [IntPtr]::Zero,
    $screenX, $screenY, [int]$saved.w, [int]$saved.h,
    ($SWP_NOZORDER -bor $SWP_NOACTIVATE)
  )
  return $(if ($ok) { 'restored' } else { 'apply-failed' })
}

# --- wait for the window -----------------------------------------------------------
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$proc = $null
while ((Get-Date) -lt $deadline) {
  $proc = Get-MainWindow
  if ($null -ne $proc) { break }
  Start-Sleep -Milliseconds 300
}
if ($null -eq $proc) { exit 0 }

$handle = [IntPtr]$proc.MainWindowHandle
$saved = Read-SavedPlacement
[void](Apply-Placement $handle $saved)

if ($ApplyOnly) { exit 0 }

# --- record while the window exists ------------------------------------------------
# Save only after the placement has been stable for a moment, so a drag writes once, and a
# closed window ends the loop.
$SETTLE_MS = 700
$POLL_MS = 400
$lastSignature = $null
$stableSince = $null

while ($true) {
  $live = Get-MainWindow
  if ($null -eq $live) { break }

  $values = Get-PlacementValues ([IntPtr]$live.MainWindowHandle)
  if ($null -eq $values) { break }

  $signature = "$($values.x)|$($values.y)|$($values.w)|$($values.h)|$($values.maximized)"
  if ($signature -ne $lastSignature) {
    $lastSignature = $signature
    $stableSince = Get-Date
  } elseif ($null -ne $stableSince -and ((Get-Date) - $stableSince).TotalMilliseconds -ge $SETTLE_MS) {
    Save-Placement $values
    $stableSince = $null
  }

  Start-Sleep -Milliseconds $POLL_MS
}