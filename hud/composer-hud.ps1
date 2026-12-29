<#
.SYNOPSIS
  Context X-Ray Composer HUD — Zero-intrusion Windows transparent overlay for Antigravity Desktop App.

.DESCRIPTION
  Renders a crisp, DPI-aware transparent HUD pill designed to sit seamlessly inside
  Antigravity Desktop App's chat composer toolbar (between the model picker and permission
  picker) WITHOUT patching app.asar, injecting CDP, or modifying host config.

  - Reads live tok/s, prompt cache hit %, context %, and TTFT via a single persistent
    read-only Node.js telemetry bridge (0 LLM calls, 0 extra quota).
  - Tracks the Antigravity window automatically using public Win32 APIs and hides when
    Antigravity loses focus or is minimized.
  - Supports drag-and-arrow-key pixel calibration, click-through lock (WS_EX_TRANSPARENT),
    global hotkeys (Ctrl+Alt+X to lock/unlock, Ctrl+Alt+H to show/hide), and a Windows
    system tray menu.
#>

param(
  [string]$AppData = '',
  [string]$ConversationId = '',
  [int]$IntervalMs = 1200,
  [switch]$DryRun,
  [switch]$Stop
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ConfigDir = Join-Path $env:LOCALAPPDATA 'agy-context-xray'
$ConfigPath = Join-Path $ConfigDir 'hud-config.json'
$PidPath = Join-Path $ConfigDir 'hud.pid'
if (-not $DryRun -and -not (Test-Path $ConfigDir)) {
  try { New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null } catch {}
}

# Handle graceful stop request
if ($Stop) {
  if (Test-Path $PidPath) {
    $oldPidRaw = (Get-Content -Path $PidPath -ErrorAction SilentlyContinue | Select-Object -First 1)
    $oldPid = 0
    if ([int]::TryParse([string]$oldPidRaw, [ref]$oldPid) -and $oldPid -gt 0) {
      try {
        # Terminate child telemetry bridge if present, then the HUD PowerShell host
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $oldPid" -ErrorAction SilentlyContinue
        foreach ($c in $children) {
          Stop-Process -Id $c.ProcessId -Force -ErrorAction SilentlyContinue
        }
        Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
      } catch {}
    }
    Remove-Item -Path $PidPath -Force -ErrorAction SilentlyContinue
  }
  exit 0
}

Add-Type -AssemblyName PresentationCore, PresentationFramework, WindowsBase, System.Windows.Forms, System.Drawing

# Compile native Win32 helpers + deadlock-free background Node stdout reader
$csharpSource = @"
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class XrayHudWin32
{
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const int WM_HOTKEY = 0x0312;
    public const uint MOD_ALT = 0x0001;
    public const uint MOD_CONTROL = 0x0002;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [DllImport("user32.dll", EntryPoint = "GetWindowLong")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLong")]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    public static long GetExStyle(IntPtr hWnd)
    {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
        return GetWindowLong32(hWnd, GWL_EXSTYLE);
    }

    public static void SetExStyle(IntPtr hWnd, long style)
    {
        if (IntPtr.Size == 8) SetWindowLongPtr64(hWnd, GWL_EXSTYLE, new IntPtr(style));
        else SetWindowLong32(hWnd, GWL_EXSTYLE, (int)style);
    }

    public static bool TryGetVisibleRect(IntPtr hWnd, out RECT rect)
    {
        rect = new RECT();
        if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
        try
        {
            if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0)
            {
                if (rect.Right > rect.Left && rect.Bottom > rect.Top) return true;
            }
        }
        catch { }
        return GetWindowRect(hWnd, out rect) && rect.Right > rect.Left && rect.Bottom > rect.Top;
    }

    public static string GetWindowTitle(IntPtr hWnd)
    {
        var sb = new StringBuilder(256);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static string GetWindowProcessName(IntPtr hWnd)
    {
        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0) return string.Empty;
        try
        {
            using (var proc = Process.GetProcessById((int)pid))
            {
                return proc.ProcessName ?? string.Empty;
            }
        }
        catch
        {
            return string.Empty;
        }
    }
}

public sealed class XrayHotkeyListener
{
    public readonly ConcurrentQueue<int> PressedIds = new ConcurrentQueue<int>();

    public IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (msg == XrayHudWin32.WM_HOTKEY)
        {
            PressedIds.Enqueue(wParam.ToInt32());
            handled = true;
        }
        return IntPtr.Zero;
    }
}

public sealed class XrayTelemetryPipe : IDisposable
{
    private Process _proc;
    public readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();

    public bool Start(string nodeExe, string arguments)
    {
        Stop();
        var psi = new ProcessStartInfo
        {
            FileName = nodeExe,
            Arguments = arguments,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        _proc = new Process();
        _proc.StartInfo = psi;
        _proc.EnableRaisingEvents = true;
        _proc.OutputDataReceived += (sender, e) =>
        {
            if (!string.IsNullOrWhiteSpace(e.Data))
            {
                Lines.Enqueue(e.Data);
                while (Lines.Count > 24)
                {
                    string ignored;
                    Lines.TryDequeue(out ignored);
                }
            }
        };
        if (!_proc.Start()) return false;
        _proc.BeginOutputReadLine();
        _proc.BeginErrorReadLine();
        return true;
    }

    public bool TryDequeueLatest(out string latest)
    {
        latest = null;
        string item;
        bool found = false;
        while (Lines.TryDequeue(out item))
        {
            latest = item;
            found = true;
        }
        return found;
    }

    public void Stop()
    {
        if (_proc == null) return;
        try
        {
            if (!_proc.HasExited) _proc.Kill();
        }
        catch { }
        try { _proc.Dispose(); } catch { }
        _proc = null;
    }

    public void Dispose()
    {
        Stop();
    }
}
"@

if (-not ('XrayHudWin32' -as [type])) {
  Add-Type -TypeDefinition $csharpSource -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'PresentationCore', 'WindowsBase')
}

# Resolve Node.js executable and telemetry bridge script
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BridgePath = Join-Path $ScriptDir 'telemetry-bridge.mjs'
if (-not (Test-Path $BridgePath)) {
  throw "Telemetry bridge not found: $BridgePath"
}

$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $NodeCmd) { $NodeCmd = Get-Command node -ErrorAction SilentlyContinue }
if (-not $NodeCmd) {
  throw 'Node.js (>=22.4) is required on PATH to run Context X-Ray Composer HUD.'
}
$NodeExe = $NodeCmd.Source

# Pure ASCII Unicode-escaped bilingual UI labels (100% immune to Windows PowerShell 5.1 BOM/encoding issues)
$I18nJson = @'
{
  "zh": {
    "cache": "\u7f13\u5b58\u547d\u4e2d",
    "dragHint": "\u62d6\u52a8\u5230\u6a21\u578b\u4e0e\u6743\u9650\u4e4b\u95f4 \u00b7 \u53cc\u51fb\u9501\u5b9a",
    "trayTitle": "Context X-Ray \u6d6e\u7a97",
    "menuLock": "\u9501\u5b9a\u4f4d\u7f6e\u5e76\u7a7f\u900f (Ctrl+Alt+X)",
    "menuUnlock": "\u89e3\u9501\u62d6\u52a8\u6821\u51c6 (Ctrl+Alt+X)",
    "menuShow": "\u663e\u793a\u6d6e\u7a97 (Ctrl+Alt+H)",
    "menuHide": "\u6682\u65f6\u9690\u85cf (Ctrl+Alt+H)",
    "menuResetPos": "\u6062\u590d\u9ed8\u8ba4\u5e95\u90e8\u5c45\u4e2d\u4f4d\u7f6e",
    "menuStyle": "\u5916\u89c2\u6837\u5f0f",
    "menuStyleSeamless": "\u65e0\u7f1d\u900f\u660e\u878d\u5165\uff08\u63a8\u8350\uff09",
    "menuStylePill": "\u9ed1\u66dc\u77f3\u80f6\u56ca\u8fb9\u6846",
    "menuFollow": "\u8ddf\u968f\u6a21\u5f0f",
    "menuFollowFocus": "\u4ec5 Antigravity \u805a\u7126\u65f6\u663e\u793a\uff08\u63a8\u8350\uff09",
    "menuFollowAlways": "\u59cb\u7ec8\u7f6e\u9876\u663e\u793a",
    "menuFields": "\u663e\u793a\u6307\u6807",
    "menuShowCtx": "\u663e\u793a\u4e0a\u4e0b\u6587\u5360\u7528 %",
    "menuShowTtft": "\u663e\u793a\u9996\u5b57\u5ef6\u8fdf TTFT",
    "menuTheme": "\u4e3b\u9898\u8272",
    "menuThemeDark": "\u6df1\u8272\u6a21\u5f0f",
    "menuThemeLight": "\u6d45\u8272\u6a21\u5f0f",
    "menuLang": "\u5207\u6362\u4e3a English",
    "menuExit": "\u9000\u51fa\u6d6e\u7a97",
    "balloonTitle": "Context X-Ray \u6d6e\u7a97\u5df2\u542f\u52a8",
    "balloonBody": "\u8bf7\u5c06\u6d6e\u7a97\u62d6\u5230\u300c\u6a21\u578b\u9009\u62e9\u300d\u4e0e\u300c\u6743\u9650\u9009\u62e9\u300d\u4e4b\u95f4\uff0c\u7136\u540e\u53cc\u51fb\u6216\u6309 Ctrl+Alt+X \u9501\u5b9a\u9f20\u6807\u7a7f\u900f\u3002"
  },
  "en": {
    "cache": "Cache",
    "dragHint": "Drag between model & permission · Dbl-click to lock",
    "trayTitle": "Context X-Ray HUD",
    "menuLock": "Lock & Click-Through (Ctrl+Alt+X)",
    "menuUnlock": "Unlock to Reposition (Ctrl+Alt+X)",
    "menuShow": "Show HUD (Ctrl+Alt+H)",
    "menuHide": "Hide HUD (Ctrl+Alt+H)",
    "menuResetPos": "Reset Bottom-Center Anchor",
    "menuStyle": "Appearance",
    "menuStyleSeamless": "Seamless Transparent (Recommended)",
    "menuStylePill": "Obsidian Pill Border",
    "menuFollow": "Follow Mode",
    "menuFollowFocus": "Follow Antigravity Focus (Recommended)",
    "menuFollowAlways": "Always On Top",
    "menuFields": "Visible Metrics",
    "menuShowCtx": "Show Context % Ring",
    "menuShowTtft": "Show TTFT Latency",
    "menuTheme": "Theme",
    "menuThemeDark": "Dark Theme",
    "menuThemeLight": "Light Theme",
    "menuLang": "\u5207\u6362\u4e3a\u4e2d\u6587",
    "menuExit": "Exit HUD",
    "balloonTitle": "Context X-Ray HUD Active",
    "balloonBody": "Drag the bar between the model selector and permission selector, then double-click or press Ctrl+Alt+X to lock click-through."
  }
}
'@
$I18n = ConvertFrom-Json $I18nJson

# Default persisted config
$DefaultCfg = [ordered]@{
  offsetXFromCenter = 70.0
  offsetYFromBottom = 38.0
  freeLeft          = 520.0
  freeTop           = 620.0
  locked            = $false
  style             = 'seamless'   # 'seamless' | 'pill'
  followMode        = 'antigravity' # 'antigravity' | 'always'
  showContextPct    = $true
  showTtft          = $false
  theme             = 'dark'       # 'dark' | 'light'
  lang              = 'zh'         # 'zh' | 'en'
}

function Load-HudConfig {
  $cfg = [ordered]@{}
  foreach ($k in $DefaultCfg.Keys) { $cfg[$k] = $DefaultCfg[$k] }
  if (Test-Path $ConfigPath) {
    try {
      $raw = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($k in $DefaultCfg.Keys) {
        if ($null -ne $raw.PSObject.Properties[$k]) {
          $cfg[$k] = $raw.$k
        }
      }
    } catch {}
  }
  return $cfg
}

function Save-HudConfig($cfg) {
  try {
    if (-not (Test-Path $ConfigDir)) {
      New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null
    }
    $json = $cfg | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($ConfigPath, $json, [System.Text.Encoding]::UTF8)
  } catch {}
}

$script:Cfg = Load-HudConfig

function Get-Text([string]$key) {
  $langKey = if ($script:Cfg.lang -eq 'en') { 'en' } else { 'zh' }
  return $I18n.$langKey.$key
}

# WPF XAML for the crisp transparent overlay
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Context X-Ray Composer HUD"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        SizeToContent="WidthAndHeight"
        UseLayoutRounding="True"
        SnapsToDevicePixels="True"
        TextOptions.TextFormattingMode="Display"
        TextOptions.TextRenderingMode="ClearType">
  <Grid Margin="2">
    <Border x:Name="RootBorder"
            CornerRadius="10"
            Padding="10,4"
            BorderThickness="1"
            BorderBrush="Transparent"
            Background="Transparent">
      <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
        <!-- Calibration grab handle (visible only when unlocked) -->
        <TextBlock x:Name="DragGrip"
                   Text="::"
                   FontFamily="Consolas"
                   FontSize="11"
                   FontWeight="Bold"
                   Foreground="#60A5FA"
                   Margin="0,0,6,0"
                   VerticalAlignment="Center"
                   Visibility="Collapsed"/>

        <!-- Live activity indicator dot (visible when streaming) -->
        <Ellipse x:Name="LiveDot"
                 Width="6"
                 Height="6"
                 Fill="#22D3EE"
                 Margin="0,0,6,0"
                 VerticalAlignment="Center"
                 Visibility="Collapsed"/>

        <!-- Speedometer icon + tok/s -->
        <Canvas Width="13" Height="13" Margin="0,0,4,0" VerticalAlignment="Center">
          <Path x:Name="IconSpeedArc"
                Data="M 1.8,9.8 A 5.1,5.1 0 1 1 11.2,9.8"
                Stroke="#9CA5B5"
                StrokeThickness="1.35"
                StrokeStartLineCap="Round"
                StrokeEndLineCap="Round"/>
          <Path x:Name="IconSpeedNeedle"
                Data="M 6.5,7.8 L 9.4,4.8"
                Stroke="#9CA5B5"
                StrokeThickness="1.35"
                StrokeStartLineCap="Round"
                StrokeEndLineCap="Round"/>
        </Canvas>
        <TextBlock x:Name="TxtSpeed"
                   Text="-- tok/s"
                   FontFamily="Segoe UI, Microsoft YaHei UI"
                   FontSize="11.5"
                   FontWeight="SemiBold"
                   Foreground="#E2E8F0"
                   VerticalAlignment="Center"/>

        <!-- Cache cylinder icon + label + % -->
        <Canvas Width="12" Height="13" Margin="12,0,4,0" VerticalAlignment="Center">
          <Path x:Name="IconCache"
                Data="M 2,3.4 A 4,1.6 0 1 0 10,3.4 A 4,1.6 0 1 0 2,3.4 M 2,3.4 L 2,9.6 A 4,1.6 0 0 0 10,9.6 L 10,3.4 M 2,6.5 A 4,1.6 0 0 0 10,6.5"
                Stroke="#9CA5B5"
                StrokeThickness="1.2"
                StrokeStartLineCap="Round"
                StrokeEndLineCap="Round"/>
        </Canvas>
        <TextBlock x:Name="TxtCacheLabel"
                   Text="Cache"
                   FontFamily="Segoe UI, Microsoft YaHei UI"
                   FontSize="11.5"
                   Foreground="#9CA5B5"
                   Margin="0,0,4,0"
                   VerticalAlignment="Center"/>
        <TextBlock x:Name="TxtCacheVal"
                   Text="--%"
                   FontFamily="Segoe UI, Microsoft YaHei UI"
                   FontSize="11.5"
                   FontWeight="SemiBold"
                   Foreground="#34D399"
                   VerticalAlignment="Center"/>

        <!-- Optional Context % mini ring -->
        <StackPanel x:Name="CtxPanel" Orientation="Horizontal" VerticalAlignment="Center" Margin="12,0,0,0">
          <Canvas Width="13" Height="13" Margin="0,0,4,0" VerticalAlignment="Center">
            <Ellipse x:Name="CtxTrack" Width="10" Height="10" Canvas.Left="1.5" Canvas.Top="1.5"
                     Stroke="#3A4150" StrokeThickness="1.6"/>
            <Path x:Name="CtxArc" Stroke="#60A5FA" StrokeThickness="1.8"
                  StrokeStartLineCap="Round" StrokeEndLineCap="Round"/>
          </Canvas>
          <TextBlock x:Name="TxtCtxVal"
                     Text="--%"
                     FontFamily="Segoe UI, Microsoft YaHei UI"
                     FontSize="11.5"
                     FontWeight="SemiBold"
                     Foreground="#CBD5E1"
                     VerticalAlignment="Center"/>
        </StackPanel>

        <!-- Optional TTFT badge -->
        <StackPanel x:Name="TtftPanel" Orientation="Horizontal" VerticalAlignment="Center" Margin="11,0,0,0" Visibility="Collapsed">
          <TextBlock x:Name="TxtTtftLabel"
                     Text="TTFT"
                     FontFamily="Segoe UI, Microsoft YaHei UI"
                     FontSize="10.5"
                     Foreground="#9CA5B5"
                     Margin="0,0,3,0"
                     VerticalAlignment="Center"/>
          <TextBlock x:Name="TxtTtftVal"
                     Text="--"
                     FontFamily="Segoe UI, Microsoft YaHei UI"
                     FontSize="11.5"
                     FontWeight="SemiBold"
                     Foreground="#CBD5E1"
                     VerticalAlignment="Center"/>
        </StackPanel>

        <!-- Calibration hint tag (visible only when unlocked) -->
        <Border x:Name="HintBadge"
                Margin="10,0,0,0"
                Padding="6,1"
                CornerRadius="4"
                Background="#2A3B82F6"
                BorderBrush="#6660A5FA"
                BorderThickness="1"
                Visibility="Collapsed">
          <TextBlock x:Name="TxtHint"
                     Text=""
                     FontFamily="Segoe UI, Microsoft YaHei UI"
                     FontSize="10"
                     Foreground="#93C5FD"
                     VerticalAlignment="Center"/>
        </Border>
      </StackPanel>
    </Border>
  </Grid>
</Window>
"@

# Dry-run self-test mode (verifies C# interop, WPF XAML parsing, and Node telemetry bridge)
if ($DryRun) {
  $reader = New-Object System.Xml.XmlNodeReader $xaml
  $win = [Windows.Markup.XamlReader]::Load($reader)
  $hkTest = New-Object XrayHotkeyListener
  $win.Close()

  $cliArgs = @($BridgePath, '--once')
  if ($AppData) { $cliArgs += @('--appdata', $AppData) }
  if ($ConversationId) { $cliArgs += @('--conversation', $ConversationId) }
  $outText = (& $NodeExe @cliArgs) -join "`n"
  $parsed = $outText | ConvertFrom-Json
  [pscustomobject]@{
    status           = 'HUD_DRYRUN_OK'
    wpfLoaded        = $true
    win32Compiled    = $true
    hotkeyReady      = ($null -ne $hkTest)
    bridgeFound      = [bool]$parsed.found
    displayTokPerSec = $parsed.displayTokPerSec
    avgTokPerSec     = $parsed.avgTokPerSec
    cacheHitRatio    = $parsed.lastCacheHitRatio
    contextPercent   = $parsed.contextPercent
  } | ConvertTo-Json -Compress
  exit 0
}

# Single-instance mutex
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\AgyContextXrayComposerHud_v1', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

# Write PID for stop-hud.cmd
[System.IO.File]::WriteAllText($PidPath, [string]$PID, [System.Text.Encoding]::ASCII)

# Load WPF window
$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)

$RootBorder      = $window.FindName('RootBorder')
$DragGrip        = $window.FindName('DragGrip')
$LiveDot         = $window.FindName('LiveDot')
$IconSpeedArc    = $window.FindName('IconSpeedArc')
$IconSpeedNeedle = $window.FindName('IconSpeedNeedle')
$TxtSpeed        = $window.FindName('TxtSpeed')
$IconCache       = $window.FindName('IconCache')
$TxtCacheLabel   = $window.FindName('TxtCacheLabel')
$TxtCacheVal     = $window.FindName('TxtCacheVal')
$CtxPanel        = $window.FindName('CtxPanel')
$CtxTrack        = $window.FindName('CtxTrack')
$CtxArc          = $window.FindName('CtxArc')
$TxtCtxVal       = $window.FindName('TxtCtxVal')
$TtftPanel       = $window.FindName('TtftPanel')
$TxtTtftLabel    = $window.FindName('TxtTtftLabel')
$TxtTtftVal      = $window.FindName('TxtTtftVal')
$HintBadge       = $window.FindName('HintBadge')
$TxtHint         = $window.FindName('TxtHint')

$BrushConv = New-Object System.Windows.Media.BrushConverter
function BrushOf([string]$hex) { return $BrushConv.ConvertFromString($hex) }

$script:HudHwnd = [IntPtr]::Zero
$script:TargetHwnd = [IntPtr]::Zero
$script:TargetRectDip = $null
$script:ManualHidden = $false
$script:LastSnap = $null

function Get-DpiScale {
  try {
    $src = [System.Windows.PresentationSource]::FromVisual($window)
    if ($null -ne $src -and $null -ne $src.CompositionTarget) {
      $m = $src.CompositionTarget.TransformFromDevice
      return @{ X = $m.M11; Y = $m.M22 }
    }
  } catch {}
  return @{ X = 1.0; Y = 1.0 }
}

function Set-ContextRingArc([double]$pct) {
  $clamped = [Math]::Max(0.0, [Math]::Min(100.0, $pct))
  if ($clamped -le 0.5) {
    $CtxArc.Data = $null
    return
  }
  $cx = 6.5
  $cy = 6.5
  $r = 5.0
  $deg = if ($clamped -ge 99.5) { 359.5 } else { ($clamped / 100.0) * 360.0 }
  $rad = ($deg - 90.0) * [Math]::PI / 180.0
  $x1 = $cx
  $y1 = $cy - $r
  $x2 = $cx + $r * [Math]::Cos($rad)
  $y2 = $cy + $r * [Math]::Sin($rad)
  $large = if ($deg -gt 180.0) { 1 } else { 0 }
  $pathStr = [string]::Format(
    [System.Globalization.CultureInfo]::InvariantCulture,
    'M {0:F2},{1:F2} A {2:F2},{2:F2} 0 {3} 1 {4:F2},{5:F2}',
    $x1, $y1, $r, $large, $x2, $y2
  )
  $CtxArc.Data = [System.Windows.Media.Geometry]::Parse($pathStr)
  $ringHex = if ($clamped -ge 85) { '#F87171' } elseif ($clamped -ge 70) { '#FBBF24' } else { '#60A5FA' }
  $CtxArc.Stroke = BrushOf $ringHex
}

function Apply-HudStyle {
  $isDark = ($script:Cfg.theme -ne 'light')
  $isLocked = [bool]$script:Cfg.locked
  $isPill = ($script:Cfg.style -eq 'pill')

  $fgMain  = if ($isDark) { '#E6ECF5' } else { '#111827' }
  $fgMuted = if ($isDark) { '#9CA5B5' } else { '#525F73' }
  $trackC  = if ($isDark) { '#323846' } else { '#CBD5E1' }

  $IconSpeedArc.Stroke    = BrushOf $fgMuted
  $IconSpeedNeedle.Stroke = BrushOf $fgMuted
  $IconCache.Stroke       = BrushOf $fgMuted
  $TxtCacheLabel.Foreground = BrushOf $fgMuted
  $TxtTtftLabel.Foreground  = BrushOf $fgMuted
  $TxtCtxVal.Foreground     = BrushOf $fgMain
  $TxtTtftVal.Foreground    = BrushOf $fgMain
  $CtxTrack.Stroke          = BrushOf $trackC

  $TxtCacheLabel.Text = Get-Text 'cache'
  $TxtHint.Text       = Get-Text 'dragHint'

  $CtxPanel.Visibility  = if ($script:Cfg.showContextPct) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  $TtftPanel.Visibility = if ($script:Cfg.showTtft) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }

  if (-not $isLocked) {
    # Calibration mode: clearly visible draggable pill
    $RootBorder.Background = BrushOf $(if ($isDark) { '#E814171D' } else { '#F2FFFFFF' })
    $RootBorder.BorderBrush = BrushOf '#9960A5FA'
    $RootBorder.BorderThickness = New-Object System.Windows.Thickness(1)
    $DragGrip.Visibility = [System.Windows.Visibility]::Visible
    $HintBadge.Visibility = [System.Windows.Visibility]::Visible
    $window.Cursor = [System.Windows.Input.Cursors]::SizeAll
  } else {
    $DragGrip.Visibility = [System.Windows.Visibility]::Collapsed
    $HintBadge.Visibility = [System.Windows.Visibility]::Collapsed
    $window.Cursor = [System.Windows.Input.Cursors]::Arrow
    if ($isPill) {
      $RootBorder.Background = BrushOf $(if ($isDark) { '#EB181A20' } else { '#F0FFFFFF' })
      $RootBorder.BorderBrush = BrushOf $(if ($isDark) { '#26FFFFFF' } else { '#260F172A' })
      $RootBorder.BorderThickness = New-Object System.Windows.Thickness(1)
    } else {
      $RootBorder.Background = [System.Windows.Media.Brushes]::Transparent
      $RootBorder.BorderBrush = [System.Windows.Media.Brushes]::Transparent
      $RootBorder.BorderThickness = New-Object System.Windows.Thickness(0)
    }
  }

  # Sync Win32 extended window styles (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE + optional WS_EX_TRANSPARENT)
  if ($script:HudHwnd -ne [IntPtr]::Zero) {
    $ex = [XrayHudWin32]::GetExStyle($script:HudHwnd)
    $ex = $ex -bor [XrayHudWin32]::WS_EX_TOOLWINDOW
    if ($isLocked) {
      $ex = $ex -bor [XrayHudWin32]::WS_EX_TRANSPARENT -bor [XrayHudWin32]::WS_EX_NOACTIVATE
    } else {
      $ex = $ex -band (-bnot ([XrayHudWin32]::WS_EX_TRANSPARENT))
      $ex = $ex -band (-bnot ([XrayHudWin32]::WS_EX_NOACTIVATE))
    }
    [XrayHudWin32]::SetExStyle($script:HudHwnd, $ex)
  }

  Update-TrayMenuChecks
}

function Apply-TelemetrySnap($snap) {
  $script:LastSnap = $snap
  $isDark = ($script:Cfg.theme -ne 'light')
  if ($null -eq $snap -or -not $snap.found) {
    $TxtSpeed.Text = '-- tok/s'
    $TxtSpeed.Foreground = BrushOf $(if ($isDark) { '#9CA5B5' } else { '#525F73' })
    $TxtCacheVal.Text = '--%'
    $TxtCacheVal.Foreground = BrushOf $(if ($isDark) { '#9CA5B5' } else { '#525F73' })
    $TxtCtxVal.Text = '--%'
    $TxtTtftVal.Text = '--'
    $LiveDot.Visibility = [System.Windows.Visibility]::Collapsed
    Set-ContextRingArc 0
    return
  }

  $tps = if ($null -ne $snap.PSObject.Properties['displayTokPerSec'] -and [int]$snap.displayTokPerSec -gt 0) {
    [int]$snap.displayTokPerSec
  } elseif ([int]$snap.latestTokPerSec -gt 0) {
    [int]$snap.latestTokPerSec
  } else {
    [int]$snap.avgTokPerSec
  }
  $TxtSpeed.Text = if ($tps -gt 0) { "$tps tok/s" } else { '-- tok/s' }

  $isStreaming = ($snap.activity -eq 'streaming')
  $LiveDot.Visibility = if ($isStreaming) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  if ($isStreaming) {
    $TxtSpeed.Foreground = BrushOf $(if ($isDark) { '#22D3EE' } else { '#0891B2' })
  } else {
    $TxtSpeed.Foreground = BrushOf $(if ($isDark) { '#E6ECF5' } else { '#111827' })
  }

  $cachePct = [double]$snap.lastCacheHitRatio
  if ($snap.promptTokens -le 0 -and $snap.sessionCacheHitRatio -gt 0) {
    $cachePct = [double]$snap.sessionCacheHitRatio
  }
  $TxtCacheVal.Text = if ($snap.promptTokens -gt 0 -or $snap.sessionCacheHitRatio -gt 0) {
    ("{0:F0}%" -f $cachePct)
  } else {
    '--%'
  }
  $cacheColor = if ($cachePct -ge 80) {
    if ($isDark) { '#34D399' } else { '#059669' }
  } elseif ($cachePct -ge 45) {
    if ($isDark) { '#FBBF24' } else { '#D97706' }
  } else {
    if ($isDark) { '#F87171' } else { '#DC2626' }
  }
  $TxtCacheVal.Foreground = BrushOf $cacheColor

  $ctxPct = [double]$snap.contextPercent
  $TxtCtxVal.Text = ("{0:F0}%" -f $ctxPct)
  Set-ContextRingArc $ctxPct

  $ttft = [double]$snap.ttftSec
  $TxtTtftVal.Text = if ($ttft -gt 0) { ("{0:F1}s" -f $ttft) } else { '--' }
}

function Test-IsAntigravityWindow([IntPtr]$hwnd) {
  if ($hwnd -eq [IntPtr]::Zero -or $hwnd -eq $script:HudHwnd) { return $false }
  $procName = [XrayHudWin32]::GetWindowProcessName($hwnd)
  if ($procName -and $procName.ToLowerInvariant().Contains('antigravity')) { return $true }
  $title = [XrayHudWin32]::GetWindowTitle($hwnd)
  if ($title -and $title.ToLowerInvariant().Contains('antigravity') -and -not $title.Contains('Composer HUD')) {
    return $true
  }
  return $false
}

function Update-HudPositionFromAnchor {
  if ($script:Cfg.followMode -eq 'always') {
    if ([double]::IsNaN($window.Left) -or $window.Left -lt -1000) {
      $window.Left = [double]$script:Cfg.freeLeft
      $window.Top = [double]$script:Cfg.freeTop
    }
    return
  }

  if ($null -eq $script:TargetRectDip) { return }
  $r = $script:TargetRectDip
  $w = if ($window.ActualWidth -gt 20) { $window.ActualWidth } else { 240.0 }
  $h = if ($window.ActualHeight -gt 10) { $window.ActualHeight } else { 26.0 }

  $centerX = ($r.Left + $r.Right) / 2.0
  $targetLeft = $centerX + [double]$script:Cfg.offsetXFromCenter - ($w / 2.0)
  $targetTop  = $r.Bottom - [double]$script:Cfg.offsetYFromBottom - $h

  # Keep cleanly within target window horizontal/vertical bounds
  $minLeft = $r.Left + 12.0
  $maxLeft = [Math]::Max($minLeft, $r.Right - $w - 12.0)
  $minTop  = $r.Top + 12.0
  $maxTop  = [Math]::Max($minTop, $r.Bottom - $h - 4.0)

  $window.Left = [Math]::Max($minLeft, [Math]::Min($maxLeft, $targetLeft))
  $window.Top  = [Math]::Max($minTop, [Math]::Min($maxTop, $targetTop))
}

function Capture-CurrentAnchor {
  if ($script:Cfg.followMode -eq 'always' -or $null -eq $script:TargetRectDip) {
    $script:Cfg.freeLeft = [Math]::Round($window.Left, 1)
    $script:Cfg.freeTop  = [Math]::Round($window.Top, 1)
  } else {
    $r = $script:TargetRectDip
    $w = if ($window.ActualWidth -gt 20) { $window.ActualWidth } else { 240.0 }
    $h = if ($window.ActualHeight -gt 10) { $window.ActualHeight } else { 26.0 }
    $centerX = ($r.Left + $r.Right) / 2.0
    $script:Cfg.offsetXFromCenter = [Math]::Round(($window.Left + ($w / 2.0)) - $centerX, 1)
    $script:Cfg.offsetYFromBottom = [Math]::Round($r.Bottom - ($window.Top + $h), 1)
  }
  Save-HudConfig $script:Cfg
}

# Drag, double-click lock, and arrow-key pixel nudge (when unlocked)
$window.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($script:Cfg.locked) { return }
  if ($e.ClickCount -ge 2) {
    $script:Cfg.locked = $true
    Capture-CurrentAnchor
    Apply-HudStyle
    return
  }
  try {
    $window.DragMove()
    Capture-CurrentAnchor
  } catch {}
})

$window.Add_KeyDown({
  param($s, $e)
  if ($script:Cfg.locked) { return }
  $step = if (([System.Windows.Input.Keyboard]::Modifiers -band [System.Windows.Input.ModifierKeys]::Shift) -ne 0) { 10.0 } else { 1.0 }
  $moved = $false
  switch ($e.Key) {
    'Left'  { $window.Left -= $step; $moved = $true }
    'Right' { $window.Left += $step; $moved = $true }
    'Up'    { $window.Top  -= $step; $moved = $true }
    'Down'  { $window.Top  += $step; $moved = $true }
    'Return' {
      $script:Cfg.locked = $true
      Capture-CurrentAnchor
      Apply-HudStyle
    }
    'Escape' {
      $script:Cfg.locked = $true
      Capture-CurrentAnchor
      Apply-HudStyle
    }
  }
  if ($moved) {
    Capture-CurrentAnchor
    $e.Handled = $true
  }
})

# Build crisp vector system tray icon
function New-TrayIcon {
  $bmp = New-Object System.Drawing.Bitmap(16, 16)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 22, 26, 36))
  $g.FillEllipse($bgBrush, 0, 0, 15, 15)
  $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 59, 130, 246), 1.8)
  $g.DrawArc($ringPen, 2, 2, 11, 11, -90, 240)
  $greenPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 52, 211, 153), 1.8)
  $g.DrawArc($greenPen, 2, 2, 11, 11, 150, 120)
  $g.Dispose(); $bgBrush.Dispose(); $ringPen.Dispose(); $greenPen.Dispose()
  $hIcon = $bmp.GetHicon()
  $icon = [System.Drawing.Icon]::FromHandle($hIcon)
  return $icon
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = New-TrayIcon
$tray.Text = Get-Text 'trayTitle'
$tray.Visible = $true

$ctxMenu = New-Object System.Windows.Forms.ContextMenuStrip
$miToggleLock   = New-Object System.Windows.Forms.ToolStripMenuItem
$miToggleVis    = New-Object System.Windows.Forms.ToolStripMenuItem
$miResetPos     = New-Object System.Windows.Forms.ToolStripMenuItem
$miStyleGroup   = New-Object System.Windows.Forms.ToolStripMenuItem
$miStyleSeam    = New-Object System.Windows.Forms.ToolStripMenuItem
$miStylePill    = New-Object System.Windows.Forms.ToolStripMenuItem
$miFollowGroup  = New-Object System.Windows.Forms.ToolStripMenuItem
$miFollowFocus  = New-Object System.Windows.Forms.ToolStripMenuItem
$miFollowAlways = New-Object System.Windows.Forms.ToolStripMenuItem
$miFieldsGroup  = New-Object System.Windows.Forms.ToolStripMenuItem
$miShowCtx      = New-Object System.Windows.Forms.ToolStripMenuItem
$miShowTtft     = New-Object System.Windows.Forms.ToolStripMenuItem
$miThemeGroup   = New-Object System.Windows.Forms.ToolStripMenuItem
$miThemeDark    = New-Object System.Windows.Forms.ToolStripMenuItem
$miThemeLight   = New-Object System.Windows.Forms.ToolStripMenuItem
$miLang         = New-Object System.Windows.Forms.ToolStripMenuItem
$miExit         = New-Object System.Windows.Forms.ToolStripMenuItem

[void]$miStyleGroup.DropDownItems.Add($miStyleSeam)
[void]$miStyleGroup.DropDownItems.Add($miStylePill)
[void]$miFollowGroup.DropDownItems.Add($miFollowFocus)
[void]$miFollowGroup.DropDownItems.Add($miFollowAlways)
[void]$miFieldsGroup.DropDownItems.Add($miShowCtx)
[void]$miFieldsGroup.DropDownItems.Add($miShowTtft)
[void]$miThemeGroup.DropDownItems.Add($miThemeDark)
[void]$miThemeGroup.DropDownItems.Add($miThemeLight)

[void]$ctxMenu.Items.Add($miToggleLock)
[void]$ctxMenu.Items.Add($miToggleVis)
[void]$ctxMenu.Items.Add($miResetPos)
[void]$ctxMenu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$ctxMenu.Items.Add($miStyleGroup)
[void]$ctxMenu.Items.Add($miFollowGroup)
[void]$ctxMenu.Items.Add($miFieldsGroup)
[void]$ctxMenu.Items.Add($miThemeGroup)
[void]$ctxMenu.Items.Add($miLang)
[void]$ctxMenu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$ctxMenu.Items.Add($miExit)
$tray.ContextMenuStrip = $ctxMenu

function Update-TrayMenuChecks {
  $tray.Text           = Get-Text 'trayTitle'
  $miToggleLock.Text   = if ($script:Cfg.locked) { Get-Text 'menuUnlock' } else { Get-Text 'menuLock' }
  $miToggleVis.Text    = if ($script:ManualHidden) { Get-Text 'menuShow' } else { Get-Text 'menuHide' }
  $miResetPos.Text     = Get-Text 'menuResetPos'
  $miStyleGroup.Text   = Get-Text 'menuStyle'
  $miStyleSeam.Text    = Get-Text 'menuStyleSeamless'
  $miStylePill.Text    = Get-Text 'menuStylePill'
  $miFollowGroup.Text  = Get-Text 'menuFollow'
  $miFollowFocus.Text  = Get-Text 'menuFollowFocus'
  $miFollowAlways.Text = Get-Text 'menuFollowAlways'
  $miFieldsGroup.Text  = Get-Text 'menuFields'
  $miShowCtx.Text      = Get-Text 'menuShowCtx'
  $miShowTtft.Text     = Get-Text 'menuShowTtft'
  $miThemeGroup.Text   = Get-Text 'menuTheme'
  $miThemeDark.Text    = Get-Text 'menuThemeDark'
  $miThemeLight.Text   = Get-Text 'menuThemeLight'
  $miLang.Text         = Get-Text 'menuLang'
  $miExit.Text         = Get-Text 'menuExit'

  $miStyleSeam.Checked    = ($script:Cfg.style -ne 'pill')
  $miStylePill.Checked    = ($script:Cfg.style -eq 'pill')
  $miFollowFocus.Checked  = ($script:Cfg.followMode -ne 'always')
  $miFollowAlways.Checked = ($script:Cfg.followMode -eq 'always')
  $miShowCtx.Checked      = [bool]$script:Cfg.showContextPct
  $miShowTtft.Checked     = [bool]$script:Cfg.showTtft
  $miThemeDark.Checked    = ($script:Cfg.theme -ne 'light')
  $miThemeLight.Checked   = ($script:Cfg.theme -eq 'light')
}

$ToggleLockAction = {
  $script:Cfg.locked = -not [bool]$script:Cfg.locked
  Save-HudConfig $script:Cfg
  Apply-HudStyle
  if (-not $script:Cfg.locked) {
    $script:ManualHidden = $false
    $window.Show()
    $window.Activate() | Out-Null
  }
}

$ToggleVisAction = {
  $script:ManualHidden = -not $script:ManualHidden
  if ($script:ManualHidden) { $window.Hide() } else { $window.Show() }
  Update-TrayMenuChecks
}

$miToggleLock.Add_Click($ToggleLockAction)
$tray.Add_DoubleClick($ToggleLockAction)
$miToggleVis.Add_Click($ToggleVisAction)

$miResetPos.Add_Click({
  $script:Cfg.offsetXFromCenter = 70.0
  $script:Cfg.offsetYFromBottom = 38.0
  Save-HudConfig $script:Cfg
  Update-HudPositionFromAnchor
})
$miStyleSeam.Add_Click({ $script:Cfg.style = 'seamless'; Save-HudConfig $script:Cfg; Apply-HudStyle })
$miStylePill.Add_Click({ $script:Cfg.style = 'pill'; Save-HudConfig $script:Cfg; Apply-HudStyle })
$miFollowFocus.Add_Click({ $script:Cfg.followMode = 'antigravity'; Save-HudConfig $script:Cfg; Update-TrayMenuChecks })
$miFollowAlways.Add_Click({
  $script:Cfg.followMode = 'always'
  $script:Cfg.freeLeft = $window.Left
  $script:Cfg.freeTop  = $window.Top
  Save-HudConfig $script:Cfg
  Update-TrayMenuChecks
  $window.Show()
})
$miShowCtx.Add_Click({ $script:Cfg.showContextPct = -not [bool]$script:Cfg.showContextPct; Save-HudConfig $script:Cfg; Apply-HudStyle })
$miShowTtft.Add_Click({ $script:Cfg.showTtft = -not [bool]$script:Cfg.showTtft; Save-HudConfig $script:Cfg; Apply-HudStyle })
$miThemeDark.Add_Click({ $script:Cfg.theme = 'dark'; Save-HudConfig $script:Cfg; Apply-HudStyle; Apply-TelemetrySnap $script:LastSnap })
$miThemeLight.Add_Click({ $script:Cfg.theme = 'light'; Save-HudConfig $script:Cfg; Apply-HudStyle; Apply-TelemetrySnap $script:LastSnap })
$miLang.Add_Click({
  $script:Cfg.lang = if ($script:Cfg.lang -eq 'en') { 'zh' } else { 'en' }
  Save-HudConfig $script:Cfg
  Apply-HudStyle
})

# Start single persistent background Node telemetry watcher
$pipe = New-Object XrayTelemetryPipe
$argParts = @("`"$BridgePath`"", '--watch', '--interval', [string]([Math]::Max(500, $IntervalMs)))
if ($AppData) { $argParts += @('--appdata', "`"$AppData`"") }
if ($ConversationId) { $argParts += @('--conversation', "`"$ConversationId`"") }
$bridgeStarted = $pipe.Start($NodeExe, ($argParts -join ' '))

# Window source initialized: bind Win32 styles & global hotkeys (Ctrl+Alt+X lock/unlock, Ctrl+Alt+H show/hide)
$HOTKEY_LOCK = 9001
$HOTKEY_HIDE = 9002
$hotkeyListener = New-Object XrayHotkeyListener
$script:HotkeyDelegate = [System.Windows.Interop.HwndSourceHook][System.Delegate]::CreateDelegate(
  [System.Windows.Interop.HwndSourceHook],
  $hotkeyListener,
  'WndProc'
)

$window.Add_SourceInitialized({
  $helper = New-Object System.Windows.Interop.WindowInteropHelper($window)
  $script:HudHwnd = $helper.Handle
  $hwndSource = [System.Windows.Interop.HwndSource]::FromHwnd($script:HudHwnd)
  $hwndSource.AddHook($script:HotkeyDelegate)
  [void][XrayHudWin32]::RegisterHotKey($script:HudHwnd, $HOTKEY_LOCK, ([XrayHudWin32]::MOD_CONTROL -bor [XrayHudWin32]::MOD_ALT), 0x58) # X
  [void][XrayHudWin32]::RegisterHotKey($script:HudHwnd, $HOTKEY_HIDE, ([XrayHudWin32]::MOD_CONTROL -bor [XrayHudWin32]::MOD_ALT), 0x48) # H
  Apply-HudStyle
})

# UI-thread tracking & telemetry refresh timer (120ms = crisp window follow, negligible CPU)
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(120)
$timer.Add_Tick({
  # 0. Handle any queued global hotkey presses safely on UI thread
  $hkId = 0
  while ($hotkeyListener.PressedIds.TryDequeue([ref]$hkId)) {
    if ($hkId -eq $HOTKEY_LOCK) { & $ToggleLockAction }
    elseif ($hkId -eq $HOTKEY_HIDE) { & $ToggleVisAction }
  }

  # 1. Drain latest telemetry JSON line from background Node pipe
  $jsonLine = $null
  if ($pipe.TryDequeueLatest([ref]$jsonLine) -and $jsonLine) {
    try {
      $snap = $jsonLine | ConvertFrom-Json
      Apply-TelemetrySnap $snap
    } catch {}
  }

  # 2. Track foreground Antigravity window & auto-show/hide
  if ($script:ManualHidden) {
    if ($window.Visibility -eq [System.Windows.Visibility]::Visible) { $window.Hide() }
    return
  }

  if ($script:Cfg.followMode -eq 'always') {
    if ($window.Visibility -ne [System.Windows.Visibility]::Visible) { $window.Show() }
    return
  }

  $fg = [XrayHudWin32]::GetForegroundWindow()
  $isSelfFg = ($fg -eq $script:HudHwnd)
  if (Test-IsAntigravityWindow $fg) {
    $script:TargetHwnd = $fg
  }

  $hasValidTarget = ($script:TargetHwnd -ne [IntPtr]::Zero -and [XrayHudWin32]::IsWindow($script:TargetHwnd))
  $shouldShow = $false
  if ($hasValidTarget -and -not [XrayHudWin32]::IsIconic($script:TargetHwnd) -and [XrayHudWin32]::IsWindowVisible($script:TargetHwnd)) {
    if ($fg -eq $script:TargetHwnd -or $isSelfFg) {
      $rect = New-Object XrayHudWin32+RECT
      if ([XrayHudWin32]::TryGetVisibleRect($script:TargetHwnd, [ref]$rect)) {
        $dpi = Get-DpiScale
        $script:TargetRectDip = @{
          Left   = $rect.Left * $dpi.X
          Top    = $rect.Top * $dpi.Y
          Right  = $rect.Right * $dpi.X
          Bottom = $rect.Bottom * $dpi.Y
        }
        $shouldShow = $true
      }
    }
  } elseif (-not $script:Cfg.locked) {
    # Keep visible on first launch while user switches to Antigravity for calibration
    $shouldShow = $true
  }

  if ($shouldShow) {
    if ($window.Visibility -ne [System.Windows.Visibility]::Visible) { $window.Show() }
    if ($script:Cfg.locked -or ($null -ne $script:TargetRectDip -and -not $isSelfFg)) {
      Update-HudPositionFromAnchor
    }
  } else {
    if ($window.Visibility -eq [System.Windows.Visibility]::Visible) { $window.Hide() }
  }
})

$CleanupAction = {
  try { $timer.Stop() } catch {}
  try {
    if ($script:HudHwnd -ne [IntPtr]::Zero) {
      [void][XrayHudWin32]::UnregisterHotKey($script:HudHwnd, $HOTKEY_LOCK)
      [void][XrayHudWin32]::UnregisterHotKey($script:HudHwnd, $HOTKEY_HIDE)
    }
  } catch {}
  try { $pipe.Dispose() } catch {}
  try { $tray.Visible = $false; $tray.Dispose() } catch {}
  try { Remove-Item -Path $PidPath -Force -ErrorAction SilentlyContinue } catch {}
  try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
}

$miExit.Add_Click({
  & $CleanupAction
  $window.Close()
})

$window.Add_Closed({
  & $CleanupAction
})

# Show initial balloon tip on first-time unlocked launch
$window.Add_Loaded({
  Apply-HudStyle
  if (-not $script:Cfg.locked) {
    $wa = [System.Windows.SystemParameters]::WorkArea
    $defLeft = [Math]::Max($wa.Left + 24, [Math]::Min($wa.Right - 360, ($wa.Left + $wa.Width / 2.0) - 120))
    $defTop  = [Math]::Max($wa.Top + 24, $wa.Bottom - 96)
    $initL = [double]$script:Cfg.freeLeft
    $initT = [double]$script:Cfg.freeTop
    if ($initL -lt $wa.Left -or $initL -gt ($wa.Right - 140)) { $initL = $defLeft }
    if ($initT -lt $wa.Top  -or $initT -gt ($wa.Bottom - 40)) { $initT = $defTop }
    $window.Left = $initL
    $window.Top  = $initT
    try {
      $tray.ShowBalloonTip(4500, (Get-Text 'balloonTitle'), (Get-Text 'balloonBody'), [System.Windows.Forms.ToolTipIcon]::Info)
    } catch {}
  }
  $timer.Start()
})

# Initial render
Apply-TelemetrySnap $null
[void]$window.ShowDialog()
