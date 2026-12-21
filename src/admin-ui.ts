import { z } from 'zod';
import { gatewayStatus, pairingView } from './control.ts';

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing admin page element: ${id}`);
  return found;
}
const ui = {
  'phone-label': element('phone-label', HTMLElement), phone: element('phone', HTMLInputElement),
  mode: element('mode', HTMLSelectElement), test: element('test', HTMLInputElement),
  scope: element('scope', HTMLElement), pairing: element('pairing', HTMLElement), consent: element('consent', HTMLElement),
  state: element('state', HTMLElement), error: element('error', HTMLElement), code: element('code', HTMLElement),
  result: element('result', HTMLElement), chat: element('chat', HTMLInputElement),
  link: element('link', HTMLButtonElement), unlink: element('unlink', HTMLButtonElement), older: element('older', HTMLButtonElement),
};
const e = <K extends keyof typeof ui>(id: K) => ui[id];
const failure = z.object({ error: z.string() });
let refreshing = false;
let hosted: boolean | undefined;
const syncMode = () => { e('phone-label').hidden = e('phone').hidden = e('mode').value !== 'code'; };
e('mode').addEventListener('change', syncMode);
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const response = await fetch('/api/v1/status');
    if (!response.ok) throw new Error();
    const s = gatewayStatus.parse(await response.json());
    if (hosted !== s.hosted) e('test').checked = false;
    hosted = s.hosted;
    e('scope').textContent = s.hosted ? 'This stores new DMs and group messages plus any history WhatsApp provides in the configured Supabase project. History sync starts automatically when you link or reconnect, but WhatsApp may not send all history. Titles and display names are saved only for recorded chats when available. No directory sync or replies.' : 'Local mode: link only a spare number with test chats. History WhatsApp provides on linking or reconnect is imported automatically. No replies.';
    e('pairing').textContent = s.hosted ? 'Link WhatsApp for cloud capture' : '1. Link a test number';
    e('consent').textContent = s.hosted ? 'I’m authorized to store new and available past messages from all DMs and groups on this number in this project.' : 'I’m using a spare number and test chats only.';
    e('link').disabled = false;
    e('state').textContent = `Status: ${s.connection} · history batches received: ${s.historyBatches} · write failures: ${s.writeFailures} · group sync failures: ${s.groupSyncFailures} · DM name sync failures: ${s.dmSyncFailures} · media failures: ${s.mediaFailures} · media skipped (queue full): ${s.mediaSkipped}`;
    e('error').textContent = s.lastError ?? '';
    e('code').textContent = '';
    if (s.connection === 'pairing') {
      const response = await fetch('/api/v1/connection/pairing');
      if (response.ok) {
        const { code } = pairingView.parse(await response.json());
        if (code) e('code').textContent = `Pairing code: ${code}. Enter it in WhatsApp under Linked Devices → Link with phone number.`;
      }
    }
  } catch { e('state').textContent = 'Could not read gateway status.'; }
  finally { refreshing = false; }
}
async function action(button: HTMLButtonElement, path: string, body: Record<string, unknown>, success: string) {
  button.disabled = true;
  e('result').textContent = '';
  try {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    e('result').textContent = response.ok ? success : failure.parse(await response.json()).error;
  } catch { e('result').textContent = 'The request did not complete.'; }
  finally { button.disabled = false; refresh(); }
}
e('link').addEventListener('click', () => action(e('link'), '/api/v1/connection/link', { mode: e('mode').value, ...(e('mode').value === 'code' ? { phone: e('phone').value.trim() } : {}), ...(e('test').checked ? { [hosted ? 'cloudCapture' : 'testOnly']: true } : {}) }, 'Link requested. Follow the status above.'));
e('unlink').addEventListener('click', () => action(e('unlink'), '/api/v1/connection/unlink', {}, 'Stopped and cleared local linking data.'));
e('older').addEventListener('click', () => action(e('older'), '/api/v1/history', { chatId: e('chat').value.trim() }, 'Older history requested. Any text returned will be recorded.'));
syncMode(); refresh(); setInterval(refresh, 2_000);
