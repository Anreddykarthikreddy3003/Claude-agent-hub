/**
 * Minimal Telegram Bot API client. Plain HTTPS to api.telegram.org: no extra packages.
 * Node's fetch first; if it cannot connect (antivirus HTTPS scanning, IPv6 trouble), the same request again
 * over node:https on IPv4 with the system certificates.
 */
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';

const HOST = 'api.telegram.org';
// Tests only: a local fake Bot API (http://127.0.0.1:port). Never set in normal use.
const BASE = process.env.CAM_TG_API || `https://${HOST}`;
let preferHttps = false;

function caBundle() {
  const all = new Set(tls.rootCertificates);
  try { for (const c of tls.getCACertificates?.('system') || []) all.add(c); } catch {}
  return [...all];
}

function httpsJson(pathname, payload, timeoutMs) {
  const data = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = https.request({ host: HOST, port: 443, path: pathname, method: 'POST', family: 4, ca: caBundle(), timeout: timeoutMs, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (s += d));
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch { reject(new Error(`Telegram answered ${res.statusCode}`)); } });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(data);
  });
}

export class TelegramError extends Error {
  constructor(j) { super(j?.description || 'Telegram error'); this.code = j?.error_code; this.retryAfter = j?.parameters?.retry_after; }
}

/** Call a Bot API method with a JSON body. */
export async function call(token, method, params = {}, { timeoutMs = 30000 } = {}) {
  const pathname = `/bot${token}/${method}`;
  let j;
  if (!preferHttps || process.env.CAM_TG_API) {
    try {
      const r = await fetch(`${BASE}${pathname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(timeoutMs) });
      j = await r.json();
    } catch (e) {
      if (e?.name === 'TimeoutError') throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      if (process.env.CAM_TG_API) throw e;
      preferHttps = true; // fetch can't connect on this computer: use the fallback from now on
    }
  }
  if (!j) j = await httpsJson(pathname, params, timeoutMs);
  if (!j.ok) throw new TelegramError(j);
  return j.result;
}

/** Send a photo or a document from a local file (multipart). */
export async function sendFile(token, { chatId, threadId, file, caption, asPhoto = true, replyMarkup }) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (threadId) form.append('message_thread_id', String(threadId));
  if (caption) { form.append('caption', caption.slice(0, 1000)); form.append('parse_mode', 'HTML'); }
  if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
  const blob = new Blob([fs.readFileSync(file)]);
  form.append(asPhoto ? 'photo' : 'document', blob, path.basename(file));
  const r = await fetch(`${BASE}/bot${token}/${asPhoto ? 'sendPhoto' : 'sendDocument'}`, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
  const j = await r.json();
  if (!j.ok) throw new TelegramError(j);
  return j.result;
}

/** Telegram HTML: only <, > and & need escaping. */
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Split long text at line breaks into Telegram-sized pieces (limit 4096; keep room for a header). */
export function chunks(text, size = 3800) {
  const out = [];
  let s = String(text || '');
  while (s.length > size) {
    let cut = s.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    out.push(s.slice(0, cut));
    s = s.slice(cut).replace(/^\n/, '');
  }
  if (s.trim() || !out.length) out.push(s);
  return out;
}
