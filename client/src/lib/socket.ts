import { sessionId, entryToken, ENTRY_UNAUTHORIZED } from './session';
import { io, type Socket } from 'socket.io-client';
import type { Ack, ClientToServerEvents, ServerToClientEvents, TeamId } from '@online-connect/shared';

export type PublicSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let socket: PublicSocket | null = null;

export type ScreenRole = 'monitor' | 'wall' | 'button' | 'player';

/** The public screen a path belongs to (`/monitor`, `/wall`, `/button`); null for the admin and anything else. */
export function screenFromPath(pathname: string): ScreenRole | null {
  const first = pathname.split('/').filter(Boolean)[0];
  return first === 'monitor' || first === 'wall' || first === 'button' || first === 'player' ? first : null;
}

/**
 * Lazily-created singleton for the public namespace "/". Reconnects forever with backoff.
 * The URL is relative so the same build works behind nginx (prod) and the Vite proxy (dev). The screen
 * identifies itself in the handshake (`auth.screen`) so the desktop window can count monitors, walls and
 * buzzers; the server uses it for statistics only.
 */
export function getSocket(): PublicSocket {
  if (!socket) {
    socket = io(sessionId ? `/sessions/${sessionId}` : '/', {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5_000,
      randomizationFactor: 0.3,
      timeout: 10_000,
      autoConnect: true,
      auth: (callback) => callback({ screen: screenFromPath(window.location.pathname), token: entryToken() }),
    });
    socket.on('disconnect', (reason) => { if (reason === 'io server disconnect' && sessionId) window.dispatchEvent(new Event(ENTRY_UNAUTHORIZED)); });
    socket.on('connect_error', (err) => { if (err.message === 'unauthorized') window.dispatchEvent(new Event(ENTRY_UNAUTHORIZED)); });
  }
  return socket;
}

const ACK_TIMEOUT_MS = 6_000;

function unwrap<T>(err: Error | null, res: Ack<T> | undefined): Ack<T> {
  if (err) return { ok: false, error: err.message || 'timeout' };
  if (!res) return { ok: false, error: 'no response' };
  return res;
}

/**
 * Join (or re-join with a stored id + secret) the player lobby. Resolves with the server-assigned playerId
 * and the secret that proves ownership of it on later joins.
 */
export function joinPlayer(payload: {
  playerId: string | null;
  secret?: string | null;
  name: string;
  team: TeamId;
}): Promise<Ack<{ playerId: string; secret: string }>> {
  return new Promise((resolve) => {
    getSocket()
      .timeout(ACK_TIMEOUT_MS)
      .emit('player:join', payload, (err, res) => resolve(unwrap(err, res)));
  });
}

export function leavePlayer(playerId: string): Promise<Ack> {
  return new Promise((resolve) => {
    getSocket()
      .timeout(ACK_TIMEOUT_MS)
      .emit('player:leave', { playerId }, (err, res) => resolve(unwrap(err, res)));
  });
}

/** Missing Vowels buzzer. `data.won` tells whether this buzz was the first the server received. */
export function buzz(playerId: string): Promise<Ack<{ won: boolean }>> {
  return new Promise((resolve) => {
    getSocket()
      .timeout(ACK_TIMEOUT_MS)
      .emit('player:buzz', { playerId }, (err, res) => resolve(unwrap(err, res)));
  });
}

/** Connecting Wall tile tap from the /wall panel. */
export function selectWallTile(tileId: number): Promise<Ack> {
  return new Promise((resolve) => {
    getSocket()
      .timeout(ACK_TIMEOUT_MS)
      .emit('wall:select', { tileId }, (err, res) => resolve(unwrap(err, res)));
  });
}
