/** Windows desktop notification (balloon / toast) with no extra dependencies. */
import { spawn } from 'node:child_process';
import { loadConfig, appendLog } from './store.mjs';

/**
 * The title and text never become part of the PowerShell command: they are passed as environment variables and
 * read as plain data ($env:...), so text from chats (titles, messages) cannot run anything, whatever quotes or
 * other characters it holds.
 */
const SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$n = New-Object System.Windows.Forms.NotifyIcon',
  '$n.Icon = [System.Drawing.SystemIcons]::Information',
  '$n.BalloonTipTitle = $env:CAM_NOTIFY_TITLE',
  '$n.BalloonTipText = $env:CAM_NOTIFY_TEXT',
  '$n.Visible = $true',
  '$n.ShowBalloonTip(10000)',
  'Start-Sleep -Seconds 11',
  '$n.Dispose()',
].join('; ');

// Windows balloon limits: title 63, text 255 characters. Control characters are dropped.
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);

export function notify(title, message) {
  appendLog('notify', { title, message });
  if (process.env.CAM_NO_NOTIFY || !loadConfig().notifications) return;
  if (process.platform !== 'win32') return;
  try {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SCRIPT], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, CAM_NOTIFY_TITLE: clean(title, 63) || ' ', CAM_NOTIFY_TEXT: clean(message, 255) || ' ' },
    }).unref();
  } catch {}
}
