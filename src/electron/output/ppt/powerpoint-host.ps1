# FreeShow PowerPoint native host
# Drives a real PowerPoint instance over COM, keeps the editor window hidden,
# positions the slideshow window on a chosen display and reports slide changes.
#
# Protocol: one JSON object per line.
#   stdin  <- {"cmd":"open","path":"C:\\deck.pptx"}
#             {"cmd":"start","slide":1,"presenterView":false}
#             {"cmd":"next"} | {"cmd":"prev"} | {"cmd":"goto","slide":7}
#             {"cmd":"pause"} | {"cmd":"resume"} | {"cmd":"black"} | {"cmd":"unblack"}
#             {"cmd":"place","x":0,"y":0,"width":1920,"height":1080,"borderless":true,"topmost":true}
#             {"cmd":"close"} | {"cmd":"quit"}
#   stdout -> {"event":"ready","version":"16.0"}
#             {"event":"opened","slides":49}
#             {"event":"started","position":1,"total":49}
#             {"event":"slide","position":3,"total":49}
#             {"event":"placed","hwnd":123456}
#             {"event":"closed"} | {"event":"error","message":"..."}

param([switch]$Verbose)

$ErrorActionPreference = "Stop"
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
} catch { }

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public class FsPptWin32
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

# Be per-monitor DPI aware, otherwise SetWindowPos coordinates are virtualised and the show lands on the wrong screen
try { [void][FsPptWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { }

$script:ppt = $null
$script:pres = $null
$script:show = $null
$script:total = 0
$script:lastPos = -1
$script:lastState = -1
$script:placedHwnd = [IntPtr]::Zero
$script:placeSpec = $null

function Send-Event {
    param([hashtable]$Payload)
    try {
        [Console]::Out.WriteLine(($Payload | ConvertTo-Json -Compress -Depth 4))
        [Console]::Out.Flush()
    } catch { }
}

function Send-Error {
    param([string]$Message)
    Send-Event @{ event = "error"; message = $Message }
}

function Get-PptPid {
    if (-not $script:ppt) { return 0 }
    # Preferred: ask COM for this instance's own top-level window handle, then map it to a PID.
    # This cannot pick up a PowerPoint the user opened separately.
    try {
        $appHwnd = [IntPtr][int64]$script:ppt.HWND
        if ($appHwnd -ne [IntPtr]::Zero) {
            [uint32]$owner = 0
            [void][FsPptWin32]::GetWindowThreadProcessId($appHwnd, [ref]$owner)
            if ($owner) { return $owner }
        }
    } catch { }

    try {
        $procs = @(Get-Process -Name "POWERPNT" -ErrorAction SilentlyContinue)
        if ($procs.Count -eq 0) { return 0 }
        # our instance runs hidden (no editor window), so prefer a process without a main window
        $hidden = $procs | Where-Object { $_.MainWindowHandle -eq 0 } | Select-Object -First 1
        if ($hidden) { return [uint32]$hidden.Id }
        return [uint32]$procs[0].Id
    } catch { }
    return 0
}

function Find-ShowWindow {
    param([uint32]$ProcessId)

    $script:targetPid = $ProcessId
    $script:foundWindow = [IntPtr]::Zero

    $cb = [FsPptWin32+EnumWindowsProc] {
        param([IntPtr]$hWnd, [IntPtr]$lParam)

        [uint32]$owner = 0
        [void][FsPptWin32]::GetWindowThreadProcessId($hWnd, [ref]$owner)
        if ($owner -ne $script:targetPid) { return $true }
        if (-not [FsPptWin32]::IsWindowVisible($hWnd)) { return $true }

        $sb = New-Object System.Text.StringBuilder 256
        [void][FsPptWin32]::GetClassName($hWnd, $sb, 256)
        $cls = $sb.ToString()

        # PowerPoint's full screen show window is "screenClass".
        # (With Presenter View enabled there is a second window, class "PodiumParent", which is left alone.)
        if ($cls -eq "screenClass") {
            $script:foundWindow = $hWnd
            return $false
        }
        return $true
    }

    [void][FsPptWin32]::EnumWindows($cb, [IntPtr]::Zero)
    return $script:foundWindow
}

function Place-ShowWindow {
    param([hashtable]$Spec, [switch]$Wait)

    if (-not $script:show -or -not $Spec) { return }

    $attempts = 1
    if ($Wait) { $attempts = 40 }

    for ($i = 0; $i -lt $attempts; $i++) {
        $pid2 = Get-PptPid
        if (-not $pid2) { Start-Sleep -Milliseconds 100; continue }

        $hwnd = Find-ShowWindow -ProcessId ([uint32]$pid2)
        if ($hwnd -eq [IntPtr]::Zero) {
            if ($Wait) { Start-Sleep -Milliseconds 100; continue }
            return
        }

        $flags = 0x0040 -bor 0x0020   # SWP_SHOWWINDOW | SWP_FRAMECHANGED
        $after = [IntPtr]::Zero       # HWND_TOP
        if ($Spec.topmost) { $after = [IntPtr](-1) }  # HWND_TOPMOST

        if ($Spec.borderless) {
            $GWL_STYLE = -16
            $style = [FsPptWin32]::GetWindowLong($hwnd, $GWL_STYLE)
            $style = $style -band (-bnot 0x00C00000)   # WS_CAPTION
            $style = $style -band (-bnot 0x00040000)   # WS_THICKFRAME
            $style = $style -band (-bnot 0x00010000)   # WS_MAXIMIZEBOX
            $style = $style -band (-bnot 0x00020000)   # WS_MINIMIZEBOX
            $style = $style -bor 0x80000000            # WS_POPUP
            [void][FsPptWin32]::SetWindowLong($hwnd, $GWL_STYLE, $style)
        }

        [void][FsPptWin32]::SetWindowPos($hwnd, $after, [int]$Spec.x, [int]$Spec.y, [int]$Spec.width, [int]$Spec.height, $flags)

        if ($script:placedHwnd -ne $hwnd) {
            $script:placedHwnd = $hwnd
            Send-Event @{ event = "placed"; hwnd = [int64]$hwnd }
        }

        # report the geometry PowerPoint actually ended up with
        $rect = New-Object FsPptWin32+RECT
        if ([FsPptWin32]::GetWindowRect($hwnd, [ref]$rect)) {
            $geo = "{0},{1},{2},{3}" -f $rect.Left, $rect.Top, ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)
            if ($script:lastGeo -ne $geo) {
                $script:lastGeo = $geo
                Send-Event @{ event = "geometry"; x = $rect.Left; y = $rect.Top; width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) }
            }
        }
        return
    }
}

function Ensure-App {
    if ($script:ppt) { return $true }
    try {
        $script:ppt = New-Object -ComObject PowerPoint.Application
        # ppAlertsNone
        try { $script:ppt.DisplayAlerts = 1 } catch { }
        Send-Event @{ event = "ready"; version = [string]$script:ppt.Version }
        return $true
    } catch {
        Send-Error ("PowerPoint COM tidak tersedia: " + $_.Exception.Message)
        return $false
    }
}

function Do-Open {
    param([string]$Path)

    if (-not (Ensure-App)) { return }
    try {
        # stop any show that is still running before swapping the deck
        if ($script:ppt -and $script:ppt.SlideShowWindows.Count -gt 0) {
            try { $script:ppt.SlideShowWindows.Item(1).View.Exit() } catch { }
            $script:show = $null
            $script:lastPos = -1
        }
        if ($script:pres) {
            try { $script:pres.Close() } catch { }
            $script:pres = $null
        }

        # Open(FileName, ReadOnly:=msoTrue, Untitled:=msoFalse, WithWindow:=msoFalse)
        # WithWindow=0 keeps the editing window hidden (EasyWorship-style).
        $script:pres = $script:ppt.Presentations.Open($Path, -1, 0, 0)
        $script:total = [int]$script:pres.Slides.Count
        Send-Event @{ event = "opened"; slides = $script:total }
    } catch {
        Send-Error ("Gagal membuka presentasi: " + $_.Exception.Message)
    }
}

function Do-Start {
    param([int]$Slide = 1, [bool]$PresenterView = $false)
    try {
        if (-not $script:pres) { Send-Error "Belum ada presentasi"; return }

        # already showing: just jump instead of stacking a second show window
        if ($script:ppt.SlideShowWindows.Count -gt 0) {
            $script:show = $script:ppt.SlideShowWindows.Item(1)
            if ($Slide -gt 0) { $script:show.View.GotoSlide($Slide) | Out-Null }
            Send-Event @{ event = "started"; position = [int]$script:show.View.CurrentShowPosition; total = $script:total }
            if ($script:placeSpec) { Place-ShowWindow -Spec $script:placeSpec -Wait }
            return
        }

        $settings = $script:pres.SlideShowSettings
        try { $settings.ShowType = 1 } catch { }   # ppShowTypeSpeaker: full screen on show monitor
        if ($Slide -gt 1) { $settings.StartingSlide = $Slide }
        # Presenter View: PowerPoint opens its own native presenter window next to the show window.
        # The show window is still what we move onto the audience output; the View controls below drive both.
        if ($PresenterView) { try { $settings.ShowPresenterView = -1 } catch { } }
        $settings.Run() | Out-Null

        $script:show = $script:ppt.SlideShowWindows.Item(1)
        Send-Event @{ event = "started"; position = [int]$script:show.View.CurrentShowPosition; total = $script:total }
        if ($script:placeSpec) { Place-ShowWindow -Spec $script:placeSpec -Wait }
    } catch {
        Send-Error ("Gagal memulai slide show: " + $_.Exception.Message)
    }
}

function Do-Control {
    param([string]$Cmd, [int]$Slide = 0)

    try {
        if (-not $script:show) {
            if (-not $script:ppt -or $script:ppt.SlideShowWindows.Count -eq 0) { return }
            $script:show = $script:ppt.SlideShowWindows.Item(1)
        }
        $view = $script:show.View

        switch ($Cmd) {
            "next"    { $view.Next() }
            "prev"    { $view.Previous() }
            "goto"    { if ($Slide -gt 0) { $view.GotoSlide($Slide) | Out-Null } }
            "pause"   { $view.State = 2 }   # ppSlideShowPaused
            "resume"  { $view.State = 1 }   # ppSlideShowRunning
            "black"   { $view.State = 3 }   # ppSlideShowBlackScreen
            "unblack" { $view.State = 1 }
            "close"   { $view.Exit() }
        }
    } catch {
        Send-Error ("Perintah '$Cmd' gagal: " + $_.Exception.Message)
    }
}

function Poll-Show {
    try {
        if (-not $script:show) {
            if ($script:ppt -and $script:ppt.SlideShowWindows.Count -gt 0) {
                $script:show = $script:ppt.SlideShowWindows.Item(1)
            } else {
                return
            }
        }

        $view = $script:show.View
        $pos = [int]$view.CurrentShowPosition
        $state = [int]$view.State

        if ($pos -ne $script:lastPos) {
            $script:lastPos = $pos
            if ($pos -ge 1) { Send-Event @{ event = "slide"; position = $pos; total = $script:total } }
        }
        if ($state -ne $script:lastState) {
            $script:lastState = $state
            Send-Event @{ event = "state"; state = $state }
        }

        # PowerPoint resets window placement on some transitions; re-apply cheaply
        if ($script:placeSpec -and $pos -ne $script:lastPlacedPos) {
            Place-ShowWindow -Spec $script:placeSpec
            $script:lastPlacedPos = $pos
        }
    } catch {
        # show ended
        if ($script:show) {
            $script:show = $null
            $script:lastPos = -1
            Send-Event @{ event = "closed" }
        }
    }
}

function Close-All {
    try { if ($script:show) { $script:show.View.Exit() } } catch { }
    try { if ($script:pres) { $script:pres.Close() } } catch { }
    $script:show = $null
    $script:pres = $null
    Send-Event @{ event = "closed" }
}

# ---------------------------------------------------------------- main loop

$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$readTask = $stdin.ReadLineAsync()
$alive = $true

Send-Event @{ event = "listening" }

while ($alive) {
    if ($readTask.IsCompleted) {
        $line = $readTask.Result
        if ($null -eq $line) { break }
        if ($line.Trim()) {
            try {
                $msg = $line | ConvertFrom-Json
                switch ($msg.cmd) {
                    "open"  { Do-Open -Path ([string]$msg.path) }
                    "start" {
                        $startSlide = 1
                        if ($msg.slide) { $startSlide = [int]$msg.slide }
                        $presenterView = $false
                        if ($null -ne $msg.presenterView) { $presenterView = [bool]$msg.presenterView }
                        Do-Start -Slide $startSlide -PresenterView $presenterView
                    }
                    "place" {
                        $script:placeSpec = @{
                            x = [int]$msg.x; y = [int]$msg.y
                            width = [int]$msg.width; height = [int]$msg.height
                            borderless = [bool]$msg.borderless
                            topmost = [bool]$msg.topmost
                        }
                        Place-ShowWindow -Spec $script:placeSpec
                    }
                    "next" { Do-Control -Cmd "next" }
                    "prev" { Do-Control -Cmd "prev" }
                    "goto" { Do-Control -Cmd "goto" -Slide ([int]$msg.slide) }
                    "pause" { Do-Control -Cmd "pause" }
                    "resume" { Do-Control -Cmd "resume" }
                    "black" { Do-Control -Cmd "black" }
                    "unblack" { Do-Control -Cmd "unblack" }
                    "close" { Close-All }
                    "quit"  { Close-All; $alive = $false }
                    default { }
                }
            } catch {
                Send-Error ("Perintah tidak valid: " + $_.Exception.Message)
            }
        }
        $readTask = $stdin.ReadLineAsync()
    }

    Poll-Show
    Start-Sleep -Milliseconds 100
}

# cleanup
try { if ($script:ppt) { $script:ppt.Quit(); [void][Runtime.InteropServices.Marshal]::ReleaseComObject($script:ppt) } } catch { }
