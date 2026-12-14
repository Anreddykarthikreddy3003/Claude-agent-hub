# Agent Hub window helper (Windows): find the IDE window for a folder, bring it to the front, press keys in it
# (only when it really is in front), and take screenshots. Output: one line of JSON.
param(
  [Parameter(Mandatory = $true)][ValidateSet('list', 'front', 'key', 'shot', 'screen')][string]$Action,
  [string]$Folder = '',
  [string]$Keys = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
if (-not ('AgentHubWin' -as [type])) {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentHubWin {
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  public class Win { public long Hwnd; public int Pid; public string Proc; public string Title; }

  public static List<Win> IdeWindows() {
    var list = new List<Win>();
    EnumWindows((h, p) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
      string t = sb.ToString(); if (t.Length == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string name = "";
      try { name = Process.GetProcessById((int)pid).ProcessName; } catch { return true; }
      if (name.StartsWith("Antigravity", StringComparison.OrdinalIgnoreCase) || name == "Code" || name == "Code - Insiders" || name == "Cursor" || name == "Windsurf")
        list.Add(new Win { Hwnd = h.ToInt64(), Pid = (int)pid, Proc = name, Title = t });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static bool Front(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    if (GetForegroundWindow() == h) return true;
    // Take the foreground by sharing input with the current foreground thread. No key presses: an ALT tap
    // (the usual trick) opens the IDE's menu bar, which then swallows the next key.
    uint pid; uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint me = GetCurrentThreadId();
    bool att = fg != 0 && fg != me && AttachThreadInput(me, fg, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    if (att) AttachThreadInput(me, fg, false);
    for (int i = 0; i < 20 && GetForegroundWindow() != h; i++) System.Threading.Thread.Sleep(50);
    return GetForegroundWindow() == h;
  }

  public static bool Shot(IntPtr h, string file) {
    if (IsIconic(h)) { ShowWindow(h, 9); System.Threading.Thread.Sleep(400); }
    RECT r; GetWindowRect(h, out r);
    int w = r.R - r.L, ht = r.B - r.T; if (w <= 0 || ht <= 0) return false;
    using (var bmp = new Bitmap(w, ht, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) { IntPtr dc = g.GetHdc(); bool ok = PrintWindow(h, dc, 2); g.ReleaseHdc(dc); if (!ok) return false; }
      bmp.Save(file, ImageFormat.Png);
    }
    return true;
  }
}
'@
}

# Real pixels: without this, display scaling (125 %, 150 %) shrinks window sizes and screenshots are cut off.
[void][AgentHubWin]::SetProcessDPIAware()

function Find-Ide([string]$folder) {
  $all = [AgentHubWin]::IdeWindows()
  if (-not $folder) { return $all }
  # Antigravity: "<folder> - Antigravity IDE - <tab>"; VS Code: "<tab> - <folder> - Visual Studio Code"
  return @($all | Where-Object { ($_.Title -split ' - ') -contains $folder })
}
function Say($obj) { $obj | ConvertTo-Json -Compress -Depth 4 }

try {
  switch ($Action) {
    'list' { Say @{ ok = $true; windows = @(Find-Ide '') } }
    'screen' {
      $b = [System.Windows.Forms.SystemInformation]::VirtualScreen # DPI-aware above, so these are real pixels
      $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
      Say @{ ok = $true }
    }
    default {
      $w = @(Find-Ide $Folder)
      if ($w.Count -eq 0) { Say @{ ok = $false; error = "No IDE window is open for the folder '$Folder'." }; break }
      $h = [IntPtr]$w[0].Hwnd
      if ($Action -eq 'shot') {
        if ([AgentHubWin]::Shot($h, $Out)) { Say @{ ok = $true; title = $w[0].Title } } else { Say @{ ok = $false; error = 'Windows could not capture the window (is the screen locked?).' } }
        break
      }
      $front = [AgentHubWin]::Front($h)
      if (-not $front) { Say @{ ok = $false; error = 'The window could not be brought to the front (is the screen locked?).' }; break }
      if ($Action -eq 'key') {
        Start-Sleep -Milliseconds 250
        # Never type into another window: re-check right before pressing.
        if ([AgentHubWin]::GetForegroundWindow() -ne $h) { Say @{ ok = $false; error = 'Another window took the focus.' }; break }
        [System.Windows.Forms.SendKeys]::SendWait($Keys)
      }
      Say @{ ok = $true; title = $w[0].Title }
    }
  }
} catch {
  Say @{ ok = $false; error = $_.Exception.Message }
}
