import { PlayerControls } from './PlayerControls';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { activeTeams, allowedActions, type AdminAction, type GameState } from '@online-connect/shared';
import { HOTKEYS, TEAM_ACTIONS } from './actions';
import { ActionLog } from './ActionLog';
import { HostView } from './HostView';
import { NextStep } from './NextStep';
import { NewGamePanel } from './NewGamePanel';
import { RoundControls } from './RoundControls';
import { ShowCues } from './ShowCues';
import { StatusBar } from './StatusBar';
import type { AdminStateHook, PacksApi } from './types';
import { Notice, Toast } from './ui';

export interface GameControlProps {
  game: AdminStateHook;
  packs: PacksApi;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function GameControl({ game, packs }: GameControlProps) {
  const { state, loaded, error, lastError, clearLastError, dispatch, log } = game;
  const [pending, setPending] = useState(0);
  const busy = pending > 0;
  const stateRef = useRef<GameState | null>(state);
  stateRef.current = state;

  // `game:undo` is decided by the server's history (state.undoable), not by the engine's allowedActions.
  const allowed = useMemo<ReadonlySet<AdminAction['type']>>(() => {
    if (!state) return new Set<AdminAction['type']>(['game:new']);
    const set = new Set<AdminAction['type']>(allowedActions(state));
    if (state.undoable && !state.buzzerCheck?.active) set.add('game:undo');
    return set;
  }, [state]);
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;

  const send = useCallback(
    async (action: AdminAction) => {
      setPending((n) => n + 1);
      try {
        return await dispatch(action);
      } finally {
        setPending((n) => n - 1);
      }
    },
    [dispatch],
  );
  const sendRef = useRef(send);
  sendRef.current = send;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Keyboard shortcuts for the common judging actions.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (isEditableTarget(e.target)) return;
      const hot = HOTKEYS.find((h) => h.key === e.key.toLowerCase());
      if (!hot) return;
      if (busyRef.current) {
        e.preventDefault();
        return;
      }
      // With three or four teams a steal / "other team" verdict must name the team: those come from the
      // per-team buttons, never from a key (the engine would refuse the bare action with `team_required`).
      const current = stateRef.current;
      const needsTeam = current !== null && activeTeams(current).length > 2;
      const type = hot.candidates.find((c) => allowedRef.current.has(c) && !(needsTeam && TEAM_ACTIONS.has(c)));
      if (!type) return;
      e.preventDefault();
      void sendRef.current({ type } as AdminAction);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="adm-page">
      <Toast message={lastError ? lastError.message : null} onClose={clearLastError} />
      {error && <Notice tone="bad">{error}</Notice>}
      {!loaded && !error && <Notice>Loading game state…</Notice>}
      {loaded && <NextStep state={state} />}
      <div className="adm-grid" style={{ marginTop: 12 }}>
        <div className="adm-col">
          {/* No game yet: creating one is the only thing to do, so it leads. Afterwards it moves to the side column. */}
          {loaded && !state && <NewGamePanel state={state} packs={packs} dispatch={send} busy={busy} allowed={allowed} />}
          {state && <StatusBar state={state} dispatch={send} busy={busy} allowed={allowed} />}
          {state && <RoundControls state={state} dispatch={send} busy={busy} allowed={allowed} />}
        </div>
        <div className="adm-col">
          {state && <HostView state={state} />}
          {state && <PlayerControls state={state} dispatch={send} busy={busy} />}
          {state && <ShowCues state={state} dispatch={send} busy={busy} allowed={allowed} />}
          {loaded && state && <NewGamePanel state={state} packs={packs} dispatch={send} busy={busy} allowed={allowed} />}
          <ActionLog log={log} />
        </div>
      </div>
    </div>
  );
}

export default GameControl;
