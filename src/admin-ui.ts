import { z } from 'zod';
import { gatewayStatus, pairingView } from './control.ts';

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing admin page element: ${id}`);
  return found;
}
const ui = {
  access: element('access', HTMLElement), 'access-form': element('access-form', HTMLFormElement),
  token: element('token', HTMLInputElement), unlock: element('unlock', HTMLButtonElement),
  'access-error': element('access-error', HTMLElement), controls: element('controls', HTMLElement), lock: element('lock', HTMLButtonElement),
  'phone-label': element('phone-label', HTMLElement), phone: element('phone', HTMLInputElement),
  mode: element('mode', HTMLSelectElement), test: element('test', HTMLInputElement),
  scope: element('scope', HTMLElement), pairing: element('pairing', HTMLElement), consent: element('consent', HTMLElement),
  state: element('state', HTMLElement), error: element('error', HTMLElement), code: element('code', HTMLElement),
  result: element('result', HTMLElement), chat: element('chat', HTMLInputElement),
  link: element('link', HTMLButtonElement), unlink: element('unlink', HTMLButtonElement), older: element('older', HTMLButtonElement),
};
const e = <K extends keyof typeof ui>(id: K) => ui[id];
const failure = z.object({ error: z.string() });
type Session = { token: string; refreshing: boolean; verified: boolean };
let session: Session | undefined;
let hosted: boolean | undefined;
const syncMode = () => { e('phone-label').hidden = e('phone').hidden = e('mode').value !== 'code'; };
e('mode').addEventListener('change', syncMode);

function lock(message = '') {
  session = undefined;
  hosted = undefined;
  e('controls').hidden = true;
  e('access').hidden = false;
  e('unlock').disabled = false;
  e('token').value = '';
  e('access-error').textContent = message;
  e('test').checked = false;
  e('phone').value = e('chat').value = '';
  for (const id of ['state', 'error', 'code', 'result'] as const) e(id).textContent = '';
}

async function gatewayRequest(current: Session, path: string, body?: Record<string, unknown>) {
  const headers = new Headers({ Authorization: `Bearer ${current.token}` });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', credentials: 'omit',
  });
  if (session !== current) return;
  if (response.status === 401) {
    lock('The gateway did not accept this token. Enter the current API access token.');
    return;
  }
  return response;
}

async function refresh() {
  const current = session;
  if (!current || current.refreshing) return;
  current.refreshing = true;
  try {
    const response = await gatewayRequest(current, '/api/v1/status');
    if (!response) return;
    if (!response.ok) throw new Error();
    const s = gatewayStatus.parse(await response.json());
    if (session !== current) return;
    if (!current.verified) {
      current.verified = true;
      e('access').hidden = true;
      e('controls').hidden = false;
      for (const id of ['link', 'unlink', 'older'] as const) e(id).disabled = false;
    }
    if (hosted !== s.hosted) e('test').checked = false;
    hosted = s.hosted;
    e('scope').textContent = s.hosted ? 'This stores new DMs and group messages plus any history WhatsApp provides in the configured Supabase project. History sync starts automatically when you link or reconnect, but WhatsApp may not send all history. Titles and display names are saved only for recorded chats when available. No directory sync or replies.' : 'Local mode: link only a spare number with test chats. History WhatsApp provides on linking or reconnect is imported automatically. No replies.';
    e('pairing').textContent = s.hosted ? 'Link WhatsApp for cloud capture' : '1. Link a test number';
    e('consent').textContent = s.hosted ? 'I’m authorized to store new and available past messages from all DMs and groups on this number in this project.' : 'I’m using a spare number and test chats only.';
    e('state').textContent = `Status: ${s.connection} · history batches received: ${s.historyBatches} · write failures: ${s.writeFailures} · group sync failures: ${s.groupSyncFailures} · DM name sync failures: ${s.dmSyncFailures} · media failures: ${s.mediaFailures} · media skipped (queue full): ${s.mediaSkipped}`;
    e('error').textContent = s.lastError ?? '';
    e('code').textContent = '';
    if (s.connection === 'pairing') {
      const response = await gatewayRequest(current, '/api/v1/connection/pairing');
      if (response?.ok) {
        const { code } = pairingView.parse(await response.json());
        if (session === current && code) e('code').textContent = `Pairing code: ${code}. Enter it in WhatsApp under Linked Devices → Link with phone number.`;
      }
    }
  } catch {
    if (session !== current) return;
    if (!current.verified) lock('Could not check the token. Check that the gateway is running and try again.');
    else {
      e('state').textContent = 'Could not read gateway status.';
      e('code').textContent = '';
    }
  } finally { current.refreshing = false; }
}

async function action(button: HTMLButtonElement, path: string, body: Record<string, unknown>, success: string) {
  const current = session;
  if (!current?.verified) return;
  button.disabled = true;
  e('result').textContent = '';
  try {
    const response = await gatewayRequest(current, path, body);
    if (!response) return;
    const result = response.ok ? success : failure.parse(await response.json()).error;
    if (session === current) e('result').textContent = result;
  } catch {
    if (session === current) e('result').textContent = 'The request did not complete.';
  } finally {
    if (session === current) { button.disabled = false; void refresh(); }
  }
}

e('access-form').addEventListener('submit', event => {
  event.preventDefault();
  if (session) return;
  const token = e('token').value.trim();
  if (!token) { lock('Enter the API access token.'); return; }
  session = { token, refreshing: false, verified: false };
  e('token').value = '';
  e('unlock').disabled = true;
  e('access-error').textContent = 'Checking token…';
  void refresh();
});
e('lock').addEventListener('click', () => lock());
window.addEventListener('pagehide', () => lock());
e('link').addEventListener('click', () => action(e('link'), '/api/v1/connection/link', { mode: e('mode').value, ...(e('mode').value === 'code' ? { phone: e('phone').value.trim() } : {}), ...(e('test').checked ? { [hosted ? 'cloudCapture' : 'testOnly']: true } : {}) }, 'Link requested. Follow the status above.'));
e('unlink').addEventListener('click', () => action(e('unlink'), '/api/v1/connection/unlink', {}, 'Stopped and cleared local linking data.'));
e('older').addEventListener('click', () => action(e('older'), '/api/v1/history', { chatId: e('chat').value.trim() }, 'Older history requested. Any text returned will be recorded.'));
syncMode(); setInterval(refresh, 2_000);
