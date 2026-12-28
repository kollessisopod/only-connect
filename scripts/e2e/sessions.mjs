/** Multi-host browser regression. Run against a disposable running server with a seeded pack library.
 * BASE_URL=http://127.0.0.1:8097 node scripts/e2e/sessions.mjs
 * PLAYWRIGHT_MODULE may point to an existing Playwright index.mjs; OUT_DIR stores review screenshots.
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = process.env.BASE_URL ?? 'http://127.0.0.1:8097';
const out = process.env.OUT_DIR ?? '/tmp/online-connect-session-review/screenshots';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const errors = [];
const sessions = [];
const page = async (mobile = false) => {
  const context = await browser.newContext({ viewport: mobile ? { width: 430, height: 932 } : { width: 1440, height: 1000 } });
  const p = await context.newPage(); p.on('pageerror', (e) => errors.push(e.message)); return p;
};
async function api(url, method = 'GET', body, session) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Session-Id': session.id, Authorization: `Bearer ${session.token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert(res.ok, `${method} ${url}: ${res.status} ${await (res.ok ? Promise.resolve('') : res.text())}`);
  return res.status === 204 ? null : res.json();
}
const state = (session) => api('/api/admin/state', 'GET', undefined, session);
const act = (session, body) => api('/api/admin/actions', 'POST', body, session);
async function waitFor(fn) {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('Condition timed out');
}
try {
  const host = await page();
  await host.goto(base); await host.getByRole('heading', { name: 'Online Connect', exact: true }).waitFor();
  assert.equal(new URL(host.url()).pathname, '/');
  await host.getByRole('button', { name: 'Start new host' }).click();
  await host.getByLabel('Session name', { exact: true }).fill('Browser private quiz');
  await host.getByLabel('Host password', { exact: false }).fill('review-host-password');
  await host.getByLabel('Player entry password', { exact: false }).fill('review-entry');
  await host.getByRole('button', { name: 'Create session' }).click();
  await host.waitForURL('**/admin?session=*');
  const id = new URL(host.url()).searchParams.get('session');
  const token = await host.evaluate((id) => localStorage.getItem(`oc.admin.token.${id}`), id);
  const a = { id, token }; sessions.push(a);
  await host.getByRole('link', { name: 'Player link' }).waitFor();
  const b = await api('/api/sessions', 'POST', { name: 'Browser open quiz', adminPassword: 'another-host-password' }); sessions.push(b);
  const packs = await api('/api/admin/packs', 'GET', undefined, a);
  const start = { type: 'game:new', packId: packs[0].id, teams: [{ id: 'pink', name: 'Pink team' }, { id: 'blue', name: 'Blue team' }] };
  await act(a, start); await act(b, start);
  const alice = await page(true); const beth = await page(true);
  for (const [p, name] of [[alice, 'Alice'], [beth, 'Beth']]) {
    await p.goto(`${base}/player?session=${id}`);
    await p.getByLabel('Session password').fill('wrong');
    await p.getByRole('button', { name: 'Enter session' }).click();
    await p.getByText('Incorrect password', { exact: true }).waitFor();
    await p.getByLabel('Session password').fill('review-entry');
    await p.getByRole('button', { name: 'Enter session' }).click();
    await p.getByLabel('Your name').fill(name);
    await p.getByRole('radio', { name: /Pink/ }).click();
    await p.getByRole('button', { name: 'Join', exact: true }).click();
    await p.getByRole('heading', { name, exact: true }).waitFor();
  }
  const open = await page(true);
  await open.goto(`${base}/player?session=${b.id}`);
  await open.getByLabel('Your name').waitFor();
  assert.equal(await open.getByLabel('Session password').count(), 0);
  await act(a, { type: 'round:start', round: 'wall', order: ['pink', 'blue'] });
  const wall = await state(a);
  await act(a, { type: 'wall:select', hieroglyph: wall.wall.available[0] });
  const players = (await state(a)).players;
  await host.getByLabel('Wall player').selectOption(players.find((p) => p.name === 'Alice').id);
  await act(a, { type: 'wall:start' });
  await alice.locator('[data-tile-id]').first().waitFor();
  assert.equal(await alice.locator('[data-tile-id]').count(), 16);
  await beth.getByRole('heading', { name: 'Waiting for the wall player' }).waitFor();
  await alice.locator('[data-tile-id="0"]').click();
  await waitFor(async () => (await state(a)).wall.current.selected.includes(0));
  await alice.screenshot({ path: `${out}/player-wall.png` });
  await host.getByLabel('Wall player').selectOption(players.find((p) => p.name === 'Beth').id);
  await alice.getByRole('heading', { name: 'Waiting for the wall player' }).waitFor();
  await beth.locator('[data-tile-id]').first().waitFor();
  assert.equal((await state(b)).phase, 'lobby');
  await act(a, { type: 'wall:abort' }); await act(a, { type: 'game:lobby' });
  await host.getByRole('button', { name: 'Check all buzzers' }).click();
  await alice.getByRole('button', { name: 'Buzz', exact: true }).click();
  await beth.getByRole('button', { name: 'Buzz', exact: true }).click();
  await host.getByText('All connected players have confirmed.', { exact: true }).waitFor();
  await alice.screenshot({ path: `${out}/player-confirmed.png` });
  await host.screenshot({ path: `${out}/host-confirmations.png` });
  await host.getByRole('button', { name: 'Finish check and continue' }).click();
  await act(a, { type: 'round:start', round: 'vowels' });
  await act(a, { type: 'vowels:showClue' });
  await alice.getByRole('button', { name: 'Buzz', exact: true }).click();
  await waitFor(async () => (await state(a)).vowels.buzz?.playerName === 'Alice');
  await alice.reload();
  await alice.getByText('Alice', { exact: true }).waitFor();
  // Host navigation preserves the session query, including a reload in the pack editor/list.
  await host.getByRole('link', { name: /^Packs/ }).click();
  assert.equal(new URL(host.url()).searchParams.get('session'), id);
  await host.reload(); await host.getByRole('link', { name: 'Player link' }).waitFor();
  const login = await page();
  await login.goto(`${base}/admin?session=${id}`);
  assert.equal(await login.getByLabel('Username').count(), 0);
  await login.getByLabel('Host password').fill('review-host-password');
  await login.getByRole('button', { name: 'Log in' }).click();
  await login.getByRole('link', { name: 'Player link' }).waitFor();
  const home = await page(); await home.goto(base);
  await home.getByRole('heading', { name: 'Browser private quiz' }).waitFor();
  await home.getByRole('heading', { name: 'Browser open quiz' }).waitFor();
  await home.screenshot({ path: `${out}/home.png` });
  await api(`/api/sessions/${id}`, 'DELETE', undefined, a);
  await alice.getByText('This session has closed.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: session creation, password entry, independent hosts, assigned wall, buzzer checks, automatic round switch, reconnect, password-only host login, navigation and closure.');
} finally {
  for (const session of sessions) await api(`/api/sessions/${session.id}`, 'DELETE', undefined, session).catch(() => {});
  await browser.close();
}
