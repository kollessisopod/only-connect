import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeDatabase, migrate, query } from '../db.js';
import { setConfigForTests } from '../config.js';
import { createApp } from '../server.js';
import { PgSessionPersistence } from '../sessions/store.js';
import { createTestDeps, TEST_CONFIG } from './stubs.js';

beforeAll(async () => {
  setConfigForTests({ ...TEST_CONFIG, DATABASE_DRIVER: 'pglite', PGLITE_DIR: 'memory://' });
  await migrate(() => undefined);
}, 60_000);
afterAll(async () => { await closeDatabase(); setConfigForTests(null); });

it('persists independent hosts, password hashes, pack edits and games through the SQL repository', async () => {
  const deps = createTestDeps();
  const persistence = new PgSessionPersistence();
  let app = await createApp({ deps, sessionPersistence: persistence, logLevel: 'silent' });
  try {
    const a = await app.sessions.create('SQL host A', 'password-for-a', 'entry-for-a');
    const b = await app.sessions.create('SQL host B', 'password-for-b', undefined);
    const pack = (await deps.packs.list())[0];
    const teams = [{ id: 'pink' as const, name: 'Pink' }, { id: 'blue' as const, name: 'Blue' }];
    await a.deps.store.newGame(pack.id, teams); await b.deps.store.newGame(pack.id, teams);
    await a.deps.store.dispatch({ type: 'game:adjustScore', team: 'pink', delta: 5 });
    await a.deps.packs.replace(pack.id, { ...pack, name: 'Private edited pack' });
    const rows = await query<{ admin_password: string; state: { phase: string } }>('SELECT admin_password,state FROM hosted_sessions ORDER BY name');
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0].admin_password).not.toBe('password-for-a');
    expect(rows.rows[0].state.phase).toBe('lobby');
    await app.close();
    app = await createApp({ deps, sessionPersistence: new PgSessionPersistence(), logLevel: 'silent' });
    await app.sessions.load();
    const restoredA = app.sessions.get(a.record.id)!;
    const restoredB = app.sessions.get(b.record.id)!;
    expect(restoredA.deps.store.getState()!.teams.pink.score).toBe(5);
    expect(restoredB.deps.store.getState()!.teams.pink.score).toBe(0);
    expect((await restoredA.deps.packs.get(pack.id))!.name).toBe('Private edited pack');
    expect((await restoredB.deps.packs.get(pack.id))!.name).toBe(pack.name);
    const login = await app.inject({ method: 'POST', url: `/api/sessions/${a.record.id}/host`, payload: { password: 'password-for-a' } });
    expect(login.statusCode).toBe(200);
    await app.sessions.close(a.record.id);
    expect((await persistence.list()).map((r) => r.id)).toEqual([b.record.id]);
  } finally { await app.close(); }
}, 60_000);
