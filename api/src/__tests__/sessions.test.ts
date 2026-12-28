import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { io, type Socket } from 'socket.io-client';
import { setConfigForTests } from '../config.js';
import { createApp } from '../server.js';
import { MemorySessionPersistence } from '../sessions/store.js';
import { handleJoin, handleSelect } from '../sockets/index.js';
import { resetRateLimitsForTests } from '../ratelimit.js';
import { TEST_CONFIG, createTestDeps } from './stubs.js';

let app: FastifyInstance;
const deps = createTestDeps();
const persistence = new MemorySessionPersistence();
let a: { id: string; token: string };
let b: { id: string; token: string };
let entry = '';
const sockets: Socket[] = [];
const headers = (session = a, token = session.token) => ({ 'x-session-id': session.id, authorization: `Bearer ${token}` });
const action = (payload: unknown, session = a) => app.inject({ method: 'POST', url: '/api/admin/actions', headers: headers(session), payload });

beforeAll(async () => {
  setConfigForTests(TEST_CONFIG); resetRateLimitsForTests();
  app = await createApp({ deps, sessionPersistence: persistence, logLevel: 'silent' });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const create = async (name: string, entryPassword = '') => {
    const res = await app.inject({ method: 'POST', url: '/api/sessions', payload: { name, adminPassword: 'host-passphrase', entryPassword } });
    expect(res.statusCode).toBe(201);
    return res.json();
  };
  a = await create('Private quiz', 'players-only');
  b = await create('Open quiz');
});
afterAll(async () => { sockets.forEach((s) => s.disconnect()); await app.close(); setConfigForTests(null); });

describe('hosted sessions', () => {
  it('lists safe summaries and stores salted password hashes', async () => {
    const res = await app.inject('/api/sessions');
    expect(res.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, name: 'Private quiz', passwordRequired: true }),
      expect.objectContaining({ id: b.id, passwordRequired: false }),
    ]));
    expect(res.body).not.toMatch(/host-passphrase|players-only|adminPassword|entryPassword|token/);
    const saved = persistence.records.get(a.id)!;
    expect(saved.adminPassword).not.toBe('host-passphrase');
    expect(saved.entryPassword).not.toBe('players-only');
    expect(saved.adminPassword).not.toBe(persistence.records.get(b.id)!.adminPassword);
  });
  it('logs hosts in with only a password, gates entry, and permits passwordless sessions', async () => {
    const host = await app.inject({ method: 'POST', url: `/api/sessions/${a.id}/host`, payload: { password: 'host-passphrase' } });
    expect(host.statusCode).toBe(200);
    const denied = await app.inject({ method: 'POST', url: `/api/sessions/${a.id}/join`, payload: { password: 'wrong' } });
    expect(denied.statusCode).toBe(401);
    const joined = await app.inject({ method: 'POST', url: `/api/sessions/${a.id}/join`, payload: { password: 'players-only' } });
    expect(joined.statusCode).toBe(200); entry = joined.json().token;
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${b.id}/join`, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/state', headers: { 'x-session-id': a.id } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/state', headers: headers(a, entry) })).statusCode).toBe(200);
  });
  it('rejects cross-session host tokens, player tokens and unknown sessions', async () => {
    for (const auth of [headers(b, a.token), headers(a, entry)]) {
      expect((await app.inject({ url: '/api/admin/state', headers: auth })).statusCode).toBe(401);
    }
    expect((await app.inject({ url: '/api/admin/state', headers: { authorization: `Bearer ${a.token}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/state', headers: { 'x-session-id': 'missing' } })).statusCode).toBe(404);
  });
  it('isolates game actions and pack edits between simultaneous hosts', async () => {
    const pack = (await deps.packs.list())[0];
    const start = { type: 'game:new', packId: pack.id, teams: [{ id: 'pink', name: 'Pink' }, { id: 'blue', name: 'Blue' }] };
    expect((await action(start)).statusCode).toBe(200);
    expect((await action(start, b)).statusCode).toBe(200);
    await action({ type: 'game:adjustScore', team: 'pink', delta: 7 });
    expect(app.sessions.get(a.id)!.deps.store.getState()!.teams.pink.score).toBe(7);
    expect(app.sessions.get(b.id)!.deps.store.getState()!.teams.pink.score).toBe(0);
    await app.inject({ method: 'DELETE', url: `/api/admin/packs/${pack.id}`, headers: headers() });
    expect(await app.sessions.get(a.id)!.deps.packs.get(pack.id)).toBeNull();
    expect(await app.sessions.get(b.id)!.deps.packs.get(pack.id)).not.toBeNull();
  });
  it('accepts wall taps only from the assigned connected teammate, including queued revocation', async () => {
    const store = app.sessions.get(a.id)!.deps.store;
    const first = await handleJoin(store, { name: 'Alice', team: 'pink' }, 'test');
    const second = await handleJoin(store, { name: 'Beth', team: 'pink' }, 'test');
    const opponent = await handleJoin(store, { name: 'Chris', team: 'blue' }, 'test');
    await action({ type: 'round:start', round: 'wall', order: ['pink', 'blue'] });
    const glyph = store.getState()!.wall!.available[0];
    await action({ type: 'wall:select', hieroglyph: glyph });
    expect((await action({ type: 'wall:assignPlayer', playerId: opponent.player!.id })).statusCode).toBe(400);
    expect((await action({ type: 'wall:assignPlayer', playerId: first.player!.id })).statusCode).toBe(200);
    await action({ type: 'wall:start' });
    expect((await handleSelect(store, { tileId: 0 }, 'test', undefined, null)).ok).toBe(false);
    expect((await handleSelect(store, { tileId: 0 }, 'test', undefined, second.player!.id)).ok).toBe(false);
    expect((await handleSelect(store, { tileId: 0 }, 'test', undefined, first.player!.id)).ok).toBe(true);
    const reassign = store.dispatch({ type: 'wall:assignPlayer', playerId: second.player!.id });
    const lateTap = handleSelect(store, { tileId: 1 }, 'test', undefined, first.player!.id);
    await reassign;
    expect((await lateTap).ok).toBe(false);
    expect((await handleSelect(store, { tileId: 1 }, 'test', undefined, second.player!.id)).ok).toBe(true);
    await action({ type: 'wall:abort' });
  });
  it('confirms every player once without a buzz race or score changes, then allows skipping', async () => {
    const store = app.sessions.get(b.id)!.deps.store;
    const one = await handleJoin(store, { name: 'One', team: 'pink' }, 'test');
    const two = await handleJoin(store, { name: 'Two', team: 'blue' }, 'test');
    await action({ type: 'game:adjustScore', team: 'blue', delta: 0 }, b);
    expect((await action({ type: 'buzzer:check' }, b)).statusCode).toBe(200);
    expect((await action({ type: 'game:undo' }, b)).json().code).toBe('buzzer_check_active');
    for (const playerId of [one.player!.id, one.player!.id, two.player!.id]) await store.dispatch({ type: 'player:buzz', playerId });
    expect(store.getState()!.buzzerCheck?.confirmed).toEqual([one.player!.id, two.player!.id]);
    expect(store.getState()!.teams.pink.score).toBe(0);
    expect((await action({ type: 'round:start', round: 'vowels' }, b)).statusCode).toBe(400);
    await action({ type: 'buzzer:skip' }, b);
    expect((await action({ type: 'round:start', round: 'vowels' }, b)).statusCode).toBe(200);
    await action({ type: 'buzzer:check' }, b);
    expect(store.getState()!.buzzerCheck?.confirmed).toEqual([]);
    expect((await action({ type: 'buzzer:skip' }, b)).statusCode).toBe(200);
  });
  it('isolates live socket namespaces and rejects cross-session admin access', async () => {
    const address = app.server.address();
    const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const connect = (namespace: string, token?: string) => {
      const socket = io(`${base}${namespace}`, { auth: { token, screen: 'player' }, transports: ['websocket'], forceNew: true, reconnection: false });
      sockets.push(socket); return socket;
    };
    const denied = connect(`/sessions/${a.id}`, b.token);
    expect(await new Promise<string>((resolve) => denied.once('connect_error', (e) => resolve(e.message)))).toBe('unauthorized');
    const badHost = connect(`/sessions/${b.id}/admin`, a.token);
    expect(await new Promise<string>((resolve) => badHost.once('connect_error', (e) => resolve(e.message)))).toBe('unauthorized');
    const publicA = connect(`/sessions/${a.id}`, entry);
    const first = await new Promise<{ id: string }>((resolve) => publicA.once('state', resolve));
    expect(first.id).toBe(app.sessions.get(a.id)!.deps.store.getState()!.id);
    let received = 0; publicA.on('state', () => received++);
    await action({ type: 'game:adjustScore', team: 'blue', delta: 2 }, b);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(received).toBe(0);
  });
  it('restores all sessions, credentials, pack libraries and games after a server restart', async () => {
    sockets.forEach((s) => s.disconnect()); await app.close();
    app = await createApp({ deps, sessionPersistence: persistence, logLevel: 'silent' });
    await app.sessions.load(); await app.ready();
    expect(app.sessions.list()).toHaveLength(2);
    expect(app.sessions.get(a.id)!.deps.store.getState()!.teams.pink.score).toBe(7);
    expect(app.sessions.get(a.id)!.deps.store.getState()!.players.every((p) => !p.connected)).toBe(true);
    expect(await app.sessions.get(a.id)!.deps.packs.count()).toBe(0);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${a.id}/host`, payload: { password: 'host-passphrase' } })).statusCode).toBe(200);
  });
  it('only lets the owning host close a session and removes it from discovery and API access', async () => {
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${a.id}`, headers: headers(b) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${a.id}`, headers: headers() })).statusCode).toBe(204);
    expect((await app.inject('/api/sessions')).json()).toHaveLength(1);
    expect((await app.inject({ url: '/api/admin/state', headers: headers() })).statusCode).toBe(404);
    expect(persistence.records.get(a.id)!.closed).toBe(true);
  });
});
