import { allowedActions, type AdminAction, type GameState } from '@online-connect/shared';
import { Button, Panel, Select } from './ui';
export function PlayerControls({ state, dispatch, busy }: { state: GameState; dispatch: (action: AdminAction) => Promise<unknown>; busy: boolean }) {
  const wall = state.phase === 'wall' ? state.wall?.current : null;
  const eligible = state.players.filter((p) => p.connected && p.team === wall?.team);
  const check = state.buzzerCheck;
  const connected = state.players.filter((p) => p.connected);
  const complete = connected.length > 0 && connected.every((p) => check?.confirmed.includes(p.id));
  return <Panel title="Players"><div className="adm-stack">
    {wall && <label className="adm-stack">Who controls {state.teams[wall.team].name}’s wall?
      <Select aria-label="Wall player" value={state.wallPlayerId ?? ''} disabled={busy || check?.active} onChange={(e) => void dispatch({ type: 'wall:assignPlayer', playerId: e.target.value || null })}>
        <option value="">Choose a player</option>
        {eligible.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </Select>
      {!eligible.length && <small>No connected players on this team yet.</small>}
    </label>}
    <p>{connected.length} of {state.players.length} players connected</p>
    {state.players.length > 0 && <ul>{state.players.map((p) => <li key={p.id}>
      {p.name} · {state.teams[p.team].name} · {p.connected ? 'connected' : 'offline'}
      {check?.active && (check.confirmed.includes(p.id) ? ' · confirmed ✓' : ' · waiting for a press')}
    </li>)}</ul>}
    {check?.active ? <>
      <p role="status">{complete ? 'All connected players have confirmed.' : 'Ask each player to press their buzzer once.'}</p>
      <Button disabled={busy} onClick={() => void dispatch({ type: 'buzzer:skip' })}>{complete ? 'Finish check and continue' : 'Skip remaining checks'}</Button>
    </> : <Button disabled={busy || !allowedActions(state).includes('buzzer:check')} onClick={() => void dispatch({ type: 'buzzer:check' })}>Check all buzzers</Button>}
  </div></Panel>;
}
