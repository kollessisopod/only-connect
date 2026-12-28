import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Server } from 'socket.io';
import type { GameState, Pack } from '@online-connect/shared';
import { query } from '../db.js';
import type { AppDeps } from '../deps.js';
import { GameStore, type StoreLogger } from '../game/store.js';
import { GameTimer } from '../game/timers.js';
import { normalisePackInput, type PackRepository } from '../packs/repo.js';
import type { PackInput } from '../packs/schema.js';
import { attachSockets, type AttachedSockets } from '../sockets/index.js';
import { verifySessionAccess } from '../auth.js';

const deriveKey = promisify(scrypt);
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(password, salt, 64) as Buffer;
  return `${salt}:${key.toString('hex')}`;
}
export async function matchesPassword(password: string, encoded: string): Promise<boolean> {
  const [salt, hex] = encoded.split(':');
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = await deriveKey(password, salt, 64) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface SessionRecord {
  id: string;
  name: string;
  adminPassword: string;
  entryPassword: string | null;
  createdAt: string;
  closed: boolean;
  state: GameState | null;
  packs: Pack[];
}
export interface SessionPersistence {
  list(): Promise<SessionRecord[]>;
  insert(record: SessionRecord): Promise<void>;
  saveState(id: string, state: GameState): Promise<void>;
  savePacks(id: string, packs: Pack[]): Promise<void>;
  close(id: string): Promise<void>;
}
export class PgSessionPersistence implements SessionPersistence {
  async list(): Promise<SessionRecord[]> {
    const res = await query<SessionRecord>(`SELECT id, name, admin_password AS "adminPassword", entry_password AS "entryPassword",
      created_at::text AS "createdAt", closed, state, packs FROM hosted_sessions WHERE NOT closed ORDER BY created_at`);
    return res.rows;
  }
  async insert(r: SessionRecord): Promise<void> {
    await query(`INSERT INTO hosted_sessions (id,name,admin_password,entry_password,created_at,packs)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb)`, [r.id,r.name,r.adminPassword,r.entryPassword,r.createdAt,JSON.stringify(r.packs)]);
  }
  async saveState(id: string, state: GameState): Promise<void> {
    await query('UPDATE hosted_sessions SET state=$2::jsonb WHERE id=$1', [id, JSON.stringify(state)]);
  }
  async savePacks(id: string, packs: Pack[]): Promise<void> {
    await query('UPDATE hosted_sessions SET packs=$2::jsonb WHERE id=$1', [id, JSON.stringify(packs)]);
  }
  async close(id: string): Promise<void> { await query('UPDATE hosted_sessions SET closed=true WHERE id=$1', [id]); }
}
export class MemorySessionPersistence implements SessionPersistence {
  readonly records = new Map<string, SessionRecord>();
  async list() { return structuredClone([...this.records.values()].filter((r) => !r.closed)); }
  async insert(r: SessionRecord) { this.records.set(r.id, structuredClone(r)); }
  async saveState(id: string, state: GameState) { this.records.get(id)!.state = structuredClone(state); }
  async savePacks(id: string, packs: Pack[]) { this.records.get(id)!.packs = structuredClone(packs); }
  async close(id: string) { this.records.get(id)!.closed = true; }
}

/** Serialize pack edits; commit the in-memory library only after durable storage succeeds. */
class SessionPacks implements PackRepository {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private packs: Pack[], private save: (packs: Pack[]) => Promise<void>) {}
  async list() { return structuredClone(this.packs); }
  async count() { return this.packs.length; }
  async get(id: string) { return structuredClone(this.packs.find((p) => p.id === id) ?? null); }
  private edit<T>(fn: (packs: Pack[]) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const copy = structuredClone(this.packs);
      const result = fn(copy);
      await this.save(copy);
      this.packs = copy;
      return structuredClone(result);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
  insert(pack: Pack) { return this.edit((packs) => { if (packs.some((p) => p.id === pack.id)) throw new Error('Duplicate pack'); packs.push(pack); return pack; }); }
  replace(id: string, input: PackInput) {
    return this.edit((packs) => {
      const index = packs.findIndex((p) => p.id === id);
      if (index < 0) return null;
      return packs[index] = normalisePackInput(id, input, { createdAt: packs[index].createdAt, updatedAt: new Date().toISOString() });
    });
  }
  delete(id: string) { return this.edit((packs) => { const i = packs.findIndex((p) => p.id === id); if (i < 0) return false; packs.splice(i, 1); return true; }); }
}
export interface HostedSession {
  record: SessionRecord;
  deps: AppDeps;
  timer?: GameTimer;
  sockets?: AttachedSockets;
  unsubscribe?: () => void;
}
export class SessionRegistry {
  private sessions = new Map<string, HostedSession>();
  private listeners = new Set<() => void>();
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify() { for (const listener of this.listeners) listener(); }
  active() { return [...this.sessions.values()]; }
  constructor(private persistence: SessionPersistence, private base: AppDeps, private io: Server, private log: StoreLogger) {}
  get(id: string) { return this.sessions.get(id); }
  list() {
    return [...this.sessions.values()].map(({ record: r, deps }) => ({
      id: r.id, name: r.name, passwordRequired: r.entryPassword !== null, createdAt: r.createdAt,
      phase: deps.store.getState()?.phase ?? 'waiting', players: deps.store.getState()?.players.filter((p) => p.connected).length ?? 0,
    }));
  }
  async load() { for (const record of await this.persistence.list()) await this.activate(record); }
  async create(name: string, adminPassword: string, entryPassword: string | undefined) {
    if (this.sessions.size >= 100) throw Object.assign(new Error('Too many active sessions'), { statusCode: 429 });
    const record: SessionRecord = {
      id: randomUUID(), name, adminPassword: await hashPassword(adminPassword),
      entryPassword: entryPassword ? await hashPassword(entryPassword) : null,
      createdAt: new Date().toISOString(), closed: false, state: null, packs: await this.base.packs.list(),
    };
    await this.persistence.insert(record);
    return this.activate(record);
  }
  private async activate(record: SessionRecord) {
    const packs = new SessionPacks(record.packs, (values) => this.persistence.savePacks(record.id, values));
    const store = new GameStore({
      loadLatest: async () => record.state,
      save: async (state) => { await this.persistence.saveState(record.id, state); record.state = state; },
      loadPack: (id) => packs.get(id),
    }, { log: this.log });
    await store.load();
    this.base.preserveMedia = true;
    const deps = { ...this.base, store, packs };
    const session: HostedSession = { record, deps };
    const namespace = `/sessions/${record.id}`;
    session.sockets = attachSockets(this.io, store, this.log, {
      namespace, sessionId: record.id,
      authorize: (token) => this.sessions.has(record.id) && (!record.entryPassword || verifySessionAccess(token, record.id)),
    });
    session.timer = new GameTimer(store, { log: this.log });
    session.timer.start();
    this.sessions.set(record.id, session);
    session.unsubscribe = store.subscribe(() => this.notify());
    for (const ns of [this.io.of(namespace), this.io.of(`${namespace}/admin`)]) ns.on('connection', (socket) => {
      this.notify(); socket.on('disconnect', () => this.notify());
    });
    this.notify();
    return session;
  }
  async close(id: string) {
    const session = this.get(id);
    if (!session) return;
    await this.persistence.close(id);
    this.sessions.delete(id);
    session.timer?.stop();
    session.sockets?.detach();
    session.unsubscribe?.();
    this.io.of(`/sessions/${id}`).disconnectSockets(true);
    this.io.of(`/sessions/${id}/admin`).disconnectSockets(true);
    await session.deps.store.idle();
    this.notify();
  }
  async stop() {
    for (const session of this.sessions.values()) {
      session.timer?.stop();
      session.sockets?.detach();
      session.unsubscribe?.();
      await session.deps.store.idle();
    }
  }
}
