# Remember the DSH window's placement and apply the startup mode the user chose.
#
# Started by the dsh-settings-resize plugin when DSH boots (see lib/index.js). Three startup
# modes, picked in Settings → General:
#
#   restore   apply the saved position, size and maximized state (default)
#   maximize  maximize on the monitor the window was on when it last closed
#   native    do not touch the window at all
#
# In all three modes the placement keeps being recorded while DSH runs, so switching to
# `restore` later has a fresh record to work from.
#
# Recording is read-only: apart from the one restore at startup this helper never moves or
# resizes the window, so resizing by hand is never fought with. It exits when the window closes,
# so its lifetime is the app session.
#
# Coordinates: read and written exclusively through GetWindowPlacement / SetWindowPlacement.
# Both use the same workspace coordinate space (relative to the primary monitor's work area), so
# a saved placement round-trips exactly and a window on a secondary monitor returns to that
# monitor. Mixing in SetWindowPos (screen coordinates) plus a work-area offset taken from the
# monitor the window happened to be on is what once put a secondary-monitor position on the
# primary screen.
#
# Why a helper process at all: the DSH window belongs to the Electron process, while plugin code
# runs in the separate DSH Host process, and no IPC channel exposes window geometry.
#
# Arguments:
#   -Mode            restore | maximize | native (default restore)
#   -TimeoutSeconds  how long to wait for the window to appear (default 60)
#   -StatePath       where the placement is stored (default under %LOCALAPPDATA%)
#   -ApplyOnly       apply once and exit; used for verification

param(
  [ValidateSet('restore', 'maximize', 'native')]
  [string] $Mode = 'restore',
  [int] $TimeoutSeconds = 60,
  [string] $StatePath = (Join-Path $env:LOCALAPPDATA 'dsh-window-keeper\state.json'),
  # Optional diagnostic log; unset in normal runs.
  [string] $LogPath,
  # How long the window may be missing before the keeper stops. DSH recreates its window
  # handle when a session reloads or the renderer restarts, and a short gap is normal — treating
  # one failed lookup as "the app closed" is what stopped the recorder from ever updating again.
  [int] $GoneGraceSeconds = 600,
  [switch] $ApplyOnly
)

$ErrorActionPreference = 'Stop'

if (-not ('DshWinKeeper' -as [type])) {
  Add-Type -Namespace '' -Name 'DshWinKeeper' -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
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

# Workspace coordinates are relative to the primary monitor's work area, so the primary origin
# converts the WinForms screen rectangles used for monitor detection into that same space.
if (-not ('System.Windows.Forms.Screen' -as [type])) {
  Add-Type -AssemblyName System.Windows.Forms
}

$SW_SHOWNORMAL = 1
$SW_SHOWMAXIMIZED = 3
# The main window is ~1280 px wide at minimum; the first-run dialog is 600 px, so a width test
# tells them apart without depending on a localized title.
$MIN_MAIN_WIDTH = 900
$SETTLE_MS = 1000
$POLL_MS = 1000

# Append one line to the diagnostic log when one was requested.
function Write-Log([string] $message) {
  if ([string]::IsNullOrEmpty($LogPath)) { return }
  try {
    $stamp = (Get-Date).ToString('HH:mm:ss.fff')
    "$stamp pid=$PID $message" | Add-Content -LiteralPath $LogPath -Encoding utf8
  } catch {
    # Logging must never break the keeper.
  }
}

# Whether any DSH process is still alive. A missing window with a live
# process means the handle is being rebuilt, not that the app closed.
function Test-DshRunning {
  $any = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
  return ($null -ne $any)
}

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

# Plain values only: a WINDOWPLACEMENT returned from a function is wrapped by PowerShell and its
# nested fields then read back as zero.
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

# The work area of the monitor the window is on, in workspace coordinates.
function Get-MonitorWorkArea([IntPtr] $handle) {
  $area = [System.Windows.Forms.Screen]::FromHandle($handle).WorkingArea
  $primary = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  return [pscustomobject]@{
    x = [int]($area.X - $primary.X)
    y = [int]($area.Y - $primary.Y)
    w = [int]$area.Width
    h = [int]$area.Height
  }
}

function Save-Placement([IntPtr] $handle, [object] $values, [object] $monitor) {
  try {
    if ($null -eq $monitor) { $monitor = Get-MonitorWorkArea $handle }
    $state = [pscustomobject]@{
      x         = $values.x
      y         = $values.y
      w         = $values.w
      h         = $values.h
      maximized = $values.maximized
      monitor   = $monitor
    }
    $dir = Split-Path -Parent $StatePath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $state | ConvertTo-Json -Compress -Depth 4 | Set-Content -LiteralPath $StatePath -Encoding utf8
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

function Set-PlacementValues([IntPtr] $handle, [int] $x, [int] $y, [int] $w, [int] $h, [bool] $maximize) {
  $normal = New-Object DshWinKeeper+RECT
  $normal.Left = $x
  $normal.Top = $y
  $normal.Right = $x + $w
  $normal.Bottom = $y + $h

  $minPoint = New-Object DshWinKeeper+POINT
  $maxPoint = New-Object DshWinKeeper+POINT

  $wp = New-Object DshWinKeeper+WINDOWPLACEMENT
  $wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf([type][DshWinKeeper+WINDOWPLACEMENT])
  $wp.flags = 0
  $wp.showCmd = if ($maximize) { $SW_SHOWMAXIMIZED } else { $SW_SHOWNORMAL }
  $wp.ptMinPosition = $minPoint
  $wp.ptMaxPosition = $maxPoint
  $wp.rcNormalPosition = $normal

  # Un-maximize first, and it is not optional.
  #
  # SetWindowPlacement on a window that is ALREADY maximized silently ignores the new
  # placement: showCmd stays 3 and rcNormalPosition keeps its old value. That is what made a
  # secondary-monitor restore land back on the primary — the saved release rectangle still
  # described wherever the window was last normalized, which was the primary screen.
  if ([DshWinKeeper]::IsZoomed($handle)) {
    [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWNORMAL)
    Start-Sleep -Milliseconds 120
  }

  return [DshWinKeeper]::SetWindowPlacement($handle, [ref]$wp)
}

function Raise-Window([IntPtr] $handle) {
  # A window placed by a helper process lands visible but can stay behind the foreground one.
  # Raising it here is what stops the "click the taskbar icon to make DSH appear" symptom.
  if (-not [DshWinKeeper]::IsWindowVisible($handle)) {
    [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWNORMAL)
  }
  [void][DshWinKeeper]::BringWindowToTop($handle)
  [void][DshWinKeeper]::SetForegroundWindow($handle)
}

# A rectangle of the saved size, guaranteed to sit inside the saved monitor.
function Get-RectOnMonitor([object] $saved) {
  $monitor = $saved.monitor
  if ($null -eq $monitor -or $null -eq $monitor.w -or [int]$monitor.w -le 0) {
    return [pscustomobject]@{ x = [int]$saved.x; y = [int]$saved.y; w = [int]$saved.w; h = [int]$saved.h }
  }

  $mx = [int]$monitor.x; $my = [int]$monitor.y
  $mw = [int]$monitor.w; $mh = [int]$monitor.h

  $inside =
    $saved.x -ge $mx -and $saved.x -lt ($mx + $mw) -and
    $saved.y -ge $my -and $saved.y -lt ($my + $mh)

  if ($inside) {
    return [pscustomobject]@{ x = [int]$saved.x; y = [int]$saved.y; w = [int]$saved.w; h = [int]$saved.h }
  }

  # Centre the saved size in that monitor instead of trusting an off-monitor rectangle.
  $w = [Math]::Min([int]$saved.w, $mw)
  $h = [Math]::Min([int]$saved.h, $mh)
  return [pscustomobject]@{
    x = $mx + [int](($mw - $w) / 2)
    y = $my + [int](($mh - $h) / 2)
    w = $w
    h = $h
  }
}

function Apply-Placement([IntPtr] $handle, [object] $saved, [string] $mode) {
  if ($mode -eq 'native') { return 'native-untouched' }

  if ($null -eq $saved) {
    # No record yet: maximize once, which is what this helper originally did.
    [void][DshWinKeeper]::ShowWindow($handle, $SW_SHOWMAXIMIZED)
    Raise-Window $handle
    return 'maximized-first-run'
  }

  if ($mode -eq 'maximize') {
    # Maximize on the monitor the window last used: give it a normal rectangle inside that
    # monitor first, then maximize, so Windows picks that monitor for the maximized frame.
    $rect = Get-RectOnMonitor $saved
    if (-not (Set-PlacementValues $handle $rect.x $rect.y $rect.w $rect.h $true)) { return 'apply-failed' }
    Raise-Window $handle
    return 'maximized-on-saved-monitor'
  }

  # restore
  if (-not (Set-PlacementValues $handle ([int]$saved.x) ([int]$saved.y) ([int]$saved.w) ([int]$saved.h) ($saved.maximized -eq $true))) {
    return 'apply-failed'
  }
  Raise-Window $handle
  return $(if ($saved.maximized -eq $true) { 'restored-maximized' } else { 'restored' })
}

# --- wait for the window to be SHOWN ------------------------------------------------
# DSH creates the window hidden and shows it once its content is ready. Restoring a hidden
# window leaves it visible-but-unraised, or lets DSH's own show() overwrite the placement, so
# wait for the visible window before touching it.
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$proc = $null
while ((Get-Date) -lt $deadline) {
  $candidate = Get-MainWindow
  if ($null -ne $candidate -and [DshWinKeeper]::IsWindowVisible([IntPtr]$candidate.MainWindowHandle)) {
    $proc = $candidate
    break
  }
  Start-Sleep -Milliseconds 300
}
if ($null -eq $proc) {
  Write-Log 'exit: window never became visible'
  exit 0
}
Write-Log ("found window hwnd={0}" -f $proc.MainWindowHandle)

# Let the shell finish the frame it is building before moving it.
Start-Sleep -Milliseconds 250

$handle = [IntPtr]$proc.MainWindowHandle
$saved = Read-SavedPlacement
[void](Apply-Placement $handle $saved $Mode)

if ($ApplyOnly) { exit 0 }

# --- record while the window exists ------------------------------------------------
# Save only after the placement has been stable for a moment, so a drag writes once, and a
# closed window ends the loop.
$lastSignature = $null
$stableSince = $null

$missingSince = $null

while ($true) {
  try {
  $live = Get-MainWindow
  if ($null -eq $live) {
    # A transient gap is normal while DSH rebuilds its window; only give up when the app is
    # genuinely gone or the gap has lasted far longer than any reload.
    if ($null -eq $missingSince) {
      $missingSince = Get-Date
      Write-Log 'window lookup failed; starting grace'
    }
    if (-not (Test-DshRunning)) {
      Write-Log 'exit: no DSH process remains'
      break
    }
    if (((Get-Date) - $missingSince).TotalSeconds -ge $GoneGraceSeconds) {
      Write-Log ("exit: window missing for {0}s" -f $GoneGraceSeconds)
      break
    }
    Start-Sleep -Milliseconds $POLL_MS
    continue
  }
  if ($null -ne $missingSince) {
    Write-Log 'window is back'
    $missingSince = $null
  }

  $liveHandle = [IntPtr]$live.MainWindowHandle
  $values = Get-PlacementValues $liveHandle
  if ($null -eq $values) {
    Start-Sleep -Milliseconds $POLL_MS
    continue
  }

  # The monitor belongs in the signature: a window can move to another screen without its
  # saved rectangle changing, and that event still has to be persisted.
  $monitorNow = Get-MonitorWorkArea $liveHandle
  $signature = "$($values.x)|$($values.y)|$($values.w)|$($values.h)|$($values.maximized)|$($monitorNow.x)|$($monitorNow.y)|$($monitorNow.w)|$($monitorNow.h)"
  if ($signature -ne $lastSignature) {
    $lastSignature = $signature
    $stableSince = Get-Date
  } elseif ($null -ne $stableSince -and ((Get-Date) - $stableSince).TotalMilliseconds -ge $SETTLE_MS) {
    Save-Placement $liveHandle $values $monitorNow
    $stableSince = $null
  }

  } catch {
    Write-Log ("exit: unhandled error: {0}" -f $_.Exception.Message)
    break
  }
  Start-Sleep -Milliseconds $POLL_MS
}