import { useEffect, useState, type FormEvent } from 'react';
import { sessionPath } from '../../lib/session';
import './home.css';
export interface SessionSummary { id: string; name: string; passwordRequired: boolean; phase: string; players: number; }
export async function sessionRequest<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Request failed');
  return data as T;
}
export function HomeScreen() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [entry, setEntry] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => sessionRequest<SessionSummary[]>('/api/sessions').then((rows) => { if (alive) { setSessions(rows); setLoaded(true); } }).catch((e) => { if (alive) setError(e.message); });
    void load(); const timer = window.setInterval(load, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const create = async (event: FormEvent) => {
    event.preventDefault(); if (busy) return; setBusy(true); setError('');
    try {
      const result = await sessionRequest<{ id: string; token: string }>('/api/sessions', { name, adminPassword: password, entryPassword: entry });
      localStorage.setItem(`oc.admin.token.${result.id}`, result.token);
      window.location.assign(sessionPath('/admin', result.id));
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return <main className="home">
    <header className="home-header"><p className="home-eyebrow">YOUR TEAMS. YOUR CONNECTIONS.</p><h1>Online Connect</h1><p>Host a quiz or join a session already in play.</p></header>
    {error && <p role="alert" className="home-error">{error}</p>}
    <section className="home-panel">
      <div className="home-section-heading"><h2>Host a game</h2><button onClick={() => setCreating(!creating)}>{creating ? 'Cancel' : 'Start new host'}</button></div>
      {creating && <form className="home-form" onSubmit={create}>
        <label>Session name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required autoFocus /></label>
        <label>Host password<input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} maxLength={200} required /><small>At least 8 characters. Use this to return to your host console.</small></label>
        <label>Player entry password <span>(optional)</span><input type="password" autoComplete="new-password" value={entry} onChange={(e) => setEntry(e.target.value)} maxLength={200} /><small>Leave blank to let anyone join.</small></label>
        <button disabled={busy} type="submit">{busy ? 'Creating…' : 'Create session'}</button>
      </form>}
    </section>
    <section className="home-panel"><h2>Active sessions</h2>
      {!loaded && !error && <p>Loading sessions…</p>}
      {loaded && sessions.length === 0 && <p>No active sessions yet. Start the first one above.</p>}
      <div className="home-sessions">{sessions.map((s) => <article className="home-session" key={s.id}>
        <div><h3>{s.name}</h3><p>{s.passwordRequired ? 'Password required' : 'Open to everyone'} · {s.players} connected · {s.phase}</p></div>
        <div className="home-session-actions"><a className="home-primary" href={sessionPath('/player', s.id)}>Join game</a><a href={sessionPath('/monitor', s.id)}>Watch</a><a href={sessionPath('/admin', s.id)}>Host login</a></div>
      </article>)}</div>
    </section>
  </main>;
}
export default HomeScreen;
