# Regression: restoring while the window is ALREADY maximized must still honour the saved
# monitor. SetWindowPlacement silently ignores a new placement on a maximized window, which is
# what previously sent a secondary-monitor restore back to the primary screen.
param([string] $Mode = 'restore')

Add-Type -Namespace Rg -Name A -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder s, int n);
public delegate bool EnumProc(IntPtr h, IntPtr p);
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
  public int length; public int flags; public int showCmd;
  public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
}
'@
[void][Rg.A]::SetProcessDPIAware()
Add-Type -AssemblyName System.Windows.Forms

$screens = [System.Windows.Forms.Screen]::AllScreens
if ($screens.Count -lt 2) {
  Write-Host 'SKIP  secondary-monitor regression needs two monitors'
  exit 0
}
$secondary = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1
$primary = [System.Windows.Forms.Screen]::PrimaryScreen

$pids = (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Id
$script:hwnd = [IntPtr]::Zero; $script:bestW = 0
$cb = [Rg.A+EnumProc]{
  param($w, $p)
  $id = 0; [void][Rg.A]::GetWindowThreadProcessId($w, [ref]$id)
  if ($pids -contains $id) {
    $c = New-Object System.Text.StringBuilder 128; [void][Rg.A]::GetClassNameW($w, $c, 128)
    if ($c.ToString() -eq 'Chrome_WidgetWin_1') {
      $r = New-Object Rg.A+RECT; [void][Rg.A]::GetWindowRect($w, [ref]$r)
      if (($r.Right - $r.Left) -gt $script:bestW) { $script:bestW = ($r.Right - $r.Left); $script:hwnd = $w }
    }
  }
  return $true
}
[void][Rg.A]::EnumWindows($cb, [IntPtr]::Zero)
$h = $script:hwnd
if ($h -eq [IntPtr]::Zero) { Write-Host 'SKIP  DSH window not running'; exit 0 }

$keeper = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'tools\window-keeper.ps1'
$state = Join-Path $env:LOCALAPPDATA 'dsh-window-keeper\state.json'

# Saved record: maximized on the secondary monitor, in workspace coordinates.
$wsX = $secondary.WorkingArea.X - $primary.WorkingArea.X
'{"x":' + $wsX + ',"y":100,"w":1400,"h":900,"maximized":true,"monitor":{"x":' + $wsX + ',"y":0,"w":' +
  $secondary.WorkingArea.Width + ',"h":' + $secondary.WorkingArea.Height + '}}' |
  Set-Content -LiteralPath $state -Encoding UTF8 -NoNewline

# Put the window in the worst starting state: maximized on the primary.
$normal = New-Object Rg.A+RECT
$normal.Left = 200; $normal.Top = 150; $normal.Right = 1500; $normal.Bottom = 1050
$minp = New-Object Rg.A+POINT; $maxp = New-Object Rg.A+POINT
$wp = New-Object Rg.A+WINDOWPLACEMENT
$wp.length = [System.Runtime.InteropServices.Marshal]::SizeOf([type][Rg.A+WINDOWPLACEMENT])
$wp.flags = 0; $wp.showCmd = 1
$wp.ptMinPosition = $minp; $wp.ptMaxPosition = $maxp; $wp.rcNormalPosition = $normal
if ([Rg.A]::IsZoomed($h)) { [void][Rg.A]::ShowWindow($h, 9); Start-Sleep -Milliseconds 400 }
[void][Rg.A]::SetWindowPlacement($h, [ref]$wp)
Start-Sleep -Milliseconds 600
[void][Rg.A]::ShowWindow($h, 3)
Start-Sleep -Milliseconds 700

$startScreen = [System.Windows.Forms.Screen]::FromHandle($h)
Write-Host ("start : {0} maximized={1}" -f $startScreen.DeviceName, [Rg.A]::IsZoomed($h))

& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $keeper -Mode $Mode -ApplyOnly
Start-Sleep -Milliseconds 1500

$endScreen = [System.Windows.Forms.Screen]::FromHandle($h)
$zoomed = [Rg.A]::IsZoomed($h)
Write-Host ("end   : {0} maximized={1}" -f $endScreen.DeviceName, $zoomed)

$ok = ($endScreen.DeviceName -eq $secondary.DeviceName) -and $zoomed
if ($ok) { Write-Host "PASS  -Mode $Mode restores onto the saved secondary monitor while maximized" }
else {
  Write-Host "FAIL  -Mode $Mode expected $($secondary.DeviceName), got $($endScreen.DeviceName)"
  exit 1
}