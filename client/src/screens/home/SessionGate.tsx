import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { sessionId, entryToken, sessionKey, ENTRY_UNAUTHORIZED } from '../../lib/session';
import { getSocket } from '../../lib/socket';
import { sessionRequest, type SessionSummary } from './HomeScreen';
export function SessionGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    void sessionRequest<SessionSummary[]>('/api/sessions').then(async (sessions) => {
      const found = sessions.find((s) => s.id === sessionId);
      if (!alive) return;
      if (!found) { setError('This session has closed.'); setClosed(true); return; }
      setSession(found);
      if (entryToken()) setReady(true);
      else if (!found.passwordRequired) {
        const result = await sessionRequest<{ token: string }>(`/api/sessions/${sessionId}/join`, { password: '' });
        if (alive) { localStorage.setItem(sessionKey('oc.entry.token'), result.token); setReady(true); }
      }
    }).catch((e) => { if (alive) setError(e.message); });
    const expired = () => {
      setReady(false); setError('Please enter the session password again.'); getSocket().disconnect();
      void sessionRequest<SessionSummary[]>('/api/sessions').then((rows) => {
        if (alive && !rows.some((row) => row.id === sessionId)) { setClosed(true); setError('This session has closed.'); }
      }).catch(() => undefined);
    };
    window.addEventListener(ENTRY_UNAUTHORIZED, expired);
    return () => { alive = false; window.removeEventListener(ENTRY_UNAUTHORIZED, expired); };
  }, []);
  const join = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const result = await sessionRequest<{ token: string }>(`/api/sessions/${sessionId}/join`, { password });
      // An expired host token must not override a freshly issued entry token.
      localStorage.removeItem(sessionKey('oc.admin.token'));
      localStorage.setItem(sessionKey('oc.entry.token'), result.token);
      setReady(true); getSocket().connect();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  if (ready) return <>{children}</>;
  return <main className="home"><section className="home-panel"><a href="/">← All sessions</a><h1>{session?.name ?? 'Join a session'}</h1>
    {error && <p role="alert" className="home-error">{error}</p>}
    {!sessionId ? <p>Choose an active session from the home screen.</p> : session && !closed ? <form className="home-form" onSubmit={join}>
      {session.passwordRequired && <label>Session password<input type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} required maxLength={200} /></label>}
      <button disabled={busy}>{busy ? 'Joining…' : 'Enter session'}</button>
    </form> : !error && <p>Loading…</p>}
  </section></main>;
}
