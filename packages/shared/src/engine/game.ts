/**
 * Game lifecycle: createGame, the applyAction dispatcher, allowedActions and describeState. SPEC §4, §10.
 */
import {
  CUE_NAMES,
  DEFAULT_TEAM_NAMES,
  HIEROGLYPH_LABELS,
  MAX_PLAYERS,
  MAX_TEAMS,
  MIN_TEAMS,
  QUESTION_SECONDS,
  TEAM_IDS,
  type ActionContext,
  type AdminAction,
  type CueName,
  type GameAction,
  type GameState,
  type Pack,
  type Player,
  type RoundName,
  type Team,
  type TeamId,
} from '../types.js';
import { addScore, fail, finishedRounds, isRoundFinished, nextMediaNonce, withPlayMedia } from './common.js';
import {
  allowedQuestionActions,
  currentAudioClue,
  findQuestion,
  isMidQuestion,
  judgeCorrect as qCorrect,
  judgeIncorrect as qIncorrect,
  judgeStealCorrect,
  judgeStealIncorrect,
  nextQuestion,
  questionClockRunning,
  questionTimeUp,
  revealClue,
  selectHieroglyph,
  startQuestionRound,
  stealCandidates,
  teamForQuestion,
  visibleAudioClues,
  voidQuestion,
} from './questions.js';
import { questionOrder, requireActiveTeam, suggestedRoundOrder, teamStandings, validateRoundOrder } from './teams.js';
import { validatePack } from './validate.js';
import {
  abortWall,
  allowedWallActions,
  clearWall,
  connectionCorrect,
  connectionIncorrect,
  finishWall,
  isMidWall,
  resolveWall,
  selectTile,
  selectWall,
  startWall,
  startWallRound,
  wallTimeUp,
} from './wall.js';
import {
  allowedVowelsActions,
  buzz,
  currentVowelClue,
  currentVowelGroup,
  isLastVowelClue,
  isMidVowels,
  judgeCorrect as vCorrect,
  judgeIncorrect as vIncorrect,
  judgeNobody,
  judgeOtherCorrect,
  nextClue,
  otherAnswerCandidates,
  reopen,
  showClue,
  skipCategory,
  startVowelsRound,
} from './vowels.js';

const ROUNDS: readonly RoundName[] = ['connections', 'sequences', 'wall', 'vowels'];

function cleanName(name: unknown, fallback: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Build a fresh game from a playable pack for 2 to 4 teams (V3.2). `teams` lists the playing teams in the
 * order they were created (`activeTeams`); an empty name falls back to `DEFAULT_TEAM_NAMES`. The idle teams
 * still get a record (default name, score 0) so nothing ever indexes a missing key. Throws `GameError` with
 * `unplayable_pack` when `validatePack(pack)` has problems, `invalid_teams` for a bad team list and
 * `not_enough_walls` when the pack holds fewer walls than teams (every team must play at least one wall).
 */
export function createGame(pack: Pack, teams: ReadonlyArray<{ id: TeamId; name: string }>, ctx: ActionContext): GameState {
  const problems = validatePack(pack);
  if (problems.length > 0) fail(`pack is not playable: ${problems.join('; ')}`, 'unplayable_pack');
  if (!Array.isArray(teams) || teams.length < MIN_TEAMS || teams.length > MAX_TEAMS) {
    fail(`a game needs ${MIN_TEAMS} to ${MAX_TEAMS} teams`, 'invalid_teams');
  }
  const ids = teams.map((t) => (t && typeof t === 'object' ? t.id : (undefined as unknown as TeamId)));
  for (const id of ids) if (!TEAM_IDS.includes(id)) fail(`unknown team "${String(id)}" (one of ${TEAM_IDS.join(', ')})`, 'invalid_teams');
  if (new Set(ids).size !== ids.length) fail('each team can play only once', 'invalid_teams');
  const walls = Array.isArray(pack.walls) ? pack.walls.length : 0;
  if (walls < ids.length) {
    fail(`the pack has ${walls} wall${walls === 1 ? '' : 's'}; a ${ids.length}-team game needs at least ${ids.length}`, 'not_enough_walls');
  }
  const teamRecord = {} as Record<TeamId, Team>;
  for (const id of TEAM_IDS) {
    const given = teams.find((t) => t.id === id);
    teamRecord[id] = { id, name: cleanName(given?.name, DEFAULT_TEAM_NAMES[id]), score: 0 };
  }
  return {
    id: ctx.newId(),
    packId: pack.id,
    pack,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    phase: 'lobby',
    teams: teamRecord,
    activeTeams: ids,
    players: [],
    question: null,
    wall: null,
    vowels: null,
    version: 0,
    playMedia: null,
    cue: null,
    finishedRounds: [],
  };
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** True while something is happening that must not be abandoned (a live question, wall or buzz). */
export function isBusy(state: GameState): boolean {
  return isMidQuestion(state) || isMidWall(state) || isMidVowels(state);
}

export function canStartRound(state: GameState, round: RoundName): boolean {
  if (!ROUNDS.includes(round)) return false;
  if (isRoundFinished(state, round)) return false;
  if (state.phase === round) return false; // already in progress: nothing to start (and nothing to wipe)
  if (isBusy(state)) return false;
  if (round === 'vowels' && state.pack.vowelGroups.length === 0) return false;
  return true;
}

/** True when `round` was left before it finished and `round:start` would resume it where it was. */
export function isRoundSuspended(state: GameState, round: RoundName): boolean {
  return state.suspended?.[round] !== undefined;
}

/**
 * How far the round currently on screen has got, for "are you sure?" prompts: `null` when nothing would be
 * lost by leaving it (nothing played yet, or the round is finished), else a short description.
 */
export function roundProgress(state: GameState): string | null {
  switch (state.phase) {
    case 'connections':
    case 'sequences': {
      const qs = state.question;
      if (!qs || isRoundFinished(state, state.phase) || qs.used.length === 0) return null;
      return `${qs.questionsDone} of ${qs.questionsTotal} questions played`;
    }
    case 'wall': {
      const w = state.wall;
      if (!w || isRoundFinished(state, 'wall')) return null;
      if (w.current) return `${state.teams[w.current.team]?.name ?? DEFAULT_TEAM_NAMES[w.current.team]}'s wall is on screen (${w.current.stage})`;
      if (w.wallsDone > 0) return `${w.wallsDone} of ${w.wallsTotal} walls played`;
      return null;
    }
    case 'vowels': {
      const vs = state.vowels;
      if (!vs || isRoundFinished(state, 'vowels')) return null;
      if (vs.groupIndex === 0 && vs.clueIndex === 0 && vs.stage === 'category') return null;
      return `category ${vs.groupIndex + 1}, clue ${vs.clueIndex + 1}`;
    }
    default:
      return null;
  }
}

/** Progress of the round on screen, stored under `suspended` so `round:start` can bring it back. */
function suspendCurrentRound(state: GameState): GameState {
  if (roundProgress(state) === null) return state;
  const suspended = { ...(state.suspended ?? {}) };
  switch (state.phase) {
    case 'connections':
    case 'sequences':
      if (state.question) suspended[state.phase] = state.question;
      break;
    case 'wall':
      if (state.wall) suspended.wall = state.wall;
      break;
    case 'vowels':
      if (state.vowels) suspended.vowels = state.vowels;
      break;
    default:
      return state;
  }
  return { ...state, suspended };
}

function resumeRound(state: GameState, round: RoundName): GameState | null {
  const saved = state.suspended?.[round];
  if (!saved) return null;
  const suspended = { ...(state.suspended ?? {}) };
  delete suspended[round];
  const base: GameState = withPlayMedia({ ...state, phase: round, question: null, wall: null, vowels: null, suspended }, null);
  switch (round) {
    case 'connections':
    case 'sequences':
      return { ...base, question: saved as GameState['question'] };
    case 'wall':
      return { ...base, wall: saved as GameState['wall'] };
    case 'vowels': {
      const vs = saved as NonNullable<GameState['vowels']>;
      // Buzzers never reopen by themselves: a clue that was live comes back as its category bar.
      return { ...base, vowels: vs.stage === 'clue' ? { ...vs, stage: 'category', buzz: null, result: null, lockedPlayers: [] } : vs };
    }
    default:
      return null;
  }
}

export function canGoFinal(state: GameState): boolean {
  if (state.phase === 'final') return false;
  if (isBusy(state)) return false;
  return state.phase === 'vowels' || finishedRounds(state).length > 0;
}

function roundsThatCanStart(state: GameState): RoundName[] {
  return ROUNDS.filter((r) => canStartRound(state, r));
}

/** Admin action types that are valid right now (used to enable/disable buttons in /admin). */
export function allowedActions(state: GameState): AdminAction['type'][] {
  const out: AdminAction['type'][] = ['game:new', 'game:setTeamName', 'game:adjustScore'];
  if (!isBusy(state)) out.push('buzzer:check');
  if (state.buzzerCheck?.active) out.push('buzzer:skip');
  if (state.phase === 'wall' && state.wall?.current && !state.buzzerCheck?.active) out.push('wall:assignPlayer');
  if (state.players.length > 0) out.push('game:removePlayer');
  // Back to the lobby is a between-questions move (SPEC §3.6): never while a question, a wall or a buzz is
  // live — a suspended question would otherwise come back with its 40 s clock already run down (and a live
  // wall with its 2:30 gone). The escapes for a stuck stage are q:void / wall:abort / the vowels judgements.
  if (state.phase !== 'lobby' && !isBusy(state)) out.push('game:lobby');
  if (roundsThatCanStart(state).length > 0) out.push('round:start');
  out.push(...allowedQuestionActions(state));
  out.push(...allowedWallActions(state));
  out.push(...allowedVowelsActions(state));
  if (canGoFinal(state)) out.push('round:final');
  if (currentAudioClue(state)) out.push('media:play');
  if (state.playMedia !== null) out.push('media:stop');
  // Show cues can be fired in any phase (the host plays the titles before the game starts, SPEC §4).
  out.push('cue:play');
  if ((state.cue ?? null) !== null) out.push('cue:stop');
  return state.buzzerCheck?.active ? out.filter((type) => type.startsWith('game:') || type.startsWith('cue:') || type.startsWith('buzzer:')) : out;
}

// ---------------------------------------------------------------------------
// Simple reducers (players, scores, lobby, final, media)
// ---------------------------------------------------------------------------

/**
 * Join or rejoin. An existing id is only accepted with the secret it was created with (the id is public,
 * the secret is not); an unknown id creates the player (the host has no say in ids, so a phone keeps its
 * id across games). Ids removed by the host are refused, the player cap is enforced, and a player cannot
 * switch teams while Missing Vowels is being played. Only a playing team can be joined (`team_inactive`).
 */
function joinPlayer(state: GameState, playerId: string, name: string, team: TeamId, secret: string | undefined, ctx: ActionContext): GameState {
  if (typeof playerId !== 'string' || playerId.length === 0) fail('playerId is required');
  // Only a playing team can be joined (V3.2, `team_inactive`): the idle teams exist in the record only.
  requireActiveTeam(state, team);
  const cleaned = cleanName(name, '');
  if (!cleaned) fail('name is required');
  if ((state.removedPlayers ?? []).includes(playerId)) fail('the host removed you from the game', 'player_removed');
  const existing = state.players.find((p) => p.id === playerId);
  if (existing) {
    if (existing.secret !== undefined && existing.secret !== secret) fail('that player belongs to another device', 'not_owner');
    if (state.phase === 'vowels' && existing.team !== team) fail('teams cannot be changed during Missing Vowels', 'team_locked');
    const players = state.players.map((p) => {
      if (p.id !== playerId) return p;
      const next: Player = { ...p, name: cleaned, team, connected: true };
      if (p.secret === undefined && secret !== undefined) next.secret = secret;
      return next;
    });
    return { ...state, players };
  }
  if (state.players.length >= MAX_PLAYERS) fail(`the game is full (${MAX_PLAYERS} players)`, 'game_full');
  const player: Player = { id: playerId, name: cleaned, team, connected: true, joinedAt: ctx.now };
  if (secret !== undefined) player.secret = secret;
  return { ...state, players: [...state.players, player] };
}

function removePlayer(state: GameState, playerId: string): GameState {
  if (!state.players.some((p) => p.id === playerId)) fail('unknown player', 'unknown_player');
  return { ...state, players: state.players.filter((p) => p.id !== playerId) };
}

/** The host kicked the player: remembered so a reconnecting phone does not silently re-create it. */
function kickPlayer(state: GameState, playerId: string): GameState {
  const next = removePlayer(state, playerId);
  const removed = next.removedPlayers ?? [];
  return { ...next, removedPlayers: removed.includes(playerId) ? removed : [...removed, playerId] };
}

function setConnected(state: GameState, playerId: string, connected: boolean): GameState {
  if (!state.players.some((p) => p.id === playerId)) fail('unknown player', 'unknown_player');
  return { ...state, players: state.players.map((p) => (p.id === playerId ? { ...p, connected } : p)) };
}

/** Renames a playing team (an idle team keeps its default name: `team_inactive`). */
function setTeamName(state: GameState, team: TeamId, name: string): GameState {
  requireActiveTeam(state, team);
  const cleaned = cleanName(name, '');
  if (!cleaned) fail('team name must not be empty');
  const current = state.teams[team] ?? { id: team, name: DEFAULT_TEAM_NAMES[team], score: 0 };
  return { ...state, teams: { ...state.teams, [team]: { ...current, name: cleaned } } };
}

/** Adjusts a playing team's score (an idle team never scores: `team_inactive`). */
function adjustScore(state: GameState, team: TeamId, delta: number): GameState {
  requireActiveTeam(state, team);
  if (!Number.isInteger(delta)) fail('delta must be an integer');
  return addScore(state, team, delta);
}

function goLobby(state: GameState): GameState {
  if (state.phase === 'lobby') fail('already in the lobby');
  if (isBusy(state)) fail('finish the current question first (void it, abort the wall or judge the buzz to leave now)');
  const kept = suspendCurrentRound(state);
  return withPlayMedia({ ...kept, phase: 'lobby', question: null, wall: null, vowels: null }, null);
}

/**
 * Starts a round with the turn order the host chose (V3.2): `order` must be a permutation of the active
 * teams (`invalid_order`); when omitted it is `suggestedRoundOrder(state)` — computed before the round on
 * screen is suspended, so "the previous round" is the one the host is coming from. A suspended round is
 * resumed with the order it was started with and `order` is ignored.
 */
function startRound(state: GameState, round: RoundName, order: TeamId[] | undefined): GameState {
  if (!ROUNDS.includes(round)) fail(`unknown round "${String(round)}"`);
  if (isRoundFinished(state, round)) fail(`the ${round} round has already been played`);
  if (state.phase === round) fail(`the ${round} round is already in progress`);
  if (isBusy(state)) fail('finish the current question first');
  if (isRoundSuspended(state, round)) {
    const kept = suspendCurrentRound(state);
    const resumed = resumeRound(kept, round);
    if (resumed) return resumed;
  }
  const chosen = order === undefined ? suggestedRoundOrder(state) : validateRoundOrder(state, order);
  const kept = suspendCurrentRound(state);
  switch (round) {
    case 'connections':
    case 'sequences':
      return startQuestionRound(kept, round, chosen);
    case 'wall':
      return startWallRound(kept, chosen);
    case 'vowels':
      return startVowelsRound(kept, chosen);
    default:
      return fail('unknown round');
  }
}

function goFinal(state: GameState): GameState {
  if (!canGoFinal(state)) fail('the final cannot be shown yet');
  const kept = suspendCurrentRound(state);
  return withPlayMedia({ ...kept, phase: 'final', question: null, wall: null, vowels: null }, null);
}

function playMedia(state: GameState, clueIndex: number | undefined): GameState {
  const visible = visibleAudioClues(state);
  const pick = clueIndex === undefined ? visible[visible.length - 1] : visible.find((v) => v.index === clueIndex);
  if (!pick || !pick.clue.media) fail(clueIndex === undefined ? 'no audio clue is on screen' : `clue ${clueIndex + 1} is not a visible audio clue`);
  return withPlayMedia(state, pick.clue.media.key);
}

function stopMedia(state: GameState): GameState {
  if (state.playMedia === null) fail('nothing is playing');
  return withPlayMedia(state, null);
}

/**
 * Queue a show cue on the monitor (SPEC §4). The nonce is the version this action will get, exactly like
 * `playMedia`, so repeating the same cue still re-triggers it and the monitor can ignore a cue it has seen.
 */
function playCue(state: GameState, cue: CueName): GameState {
  if (!CUE_NAMES.includes(cue)) fail(`unknown cue "${String(cue)}"`);
  return { ...state, cue: { name: cue, nonce: nextMediaNonce(state) } };
}

function stopCue(state: GameState): GameState {
  if ((state.cue ?? null) === null) fail('no cue is playing');
  return { ...state, cue: null };
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

function reduce(state: GameState, action: GameAction, ctx: ActionContext): GameState {
  switch (action.type) {
    case 'wall:assignPlayer': {
      const wall = state.phase === 'wall' ? state.wall?.current : null;
      if (!wall) return fail('Choose a wall first');
      const player = state.players.find((p) => p.id === action.playerId);
      if (action.playerId !== null && (!wall || !player || !player.connected || player.team !== wall.team)) {
        return fail('Choose a connected player from the team playing this wall', 'invalid_wall_player');
      }
      return { ...state, wallPlayerId: action.playerId };
    }
    case 'buzzer:check':
      if (isBusy(state)) return fail('Finish the live question or wall before checking buzzers');
      return { ...state, buzzerCheck: { active: true, confirmed: [] } };
    case 'buzzer:skip':
      if (!state.buzzerCheck?.active) return fail('No buzzer check is running');
      return { ...state, buzzerCheck: { active: false, confirmed: state.buzzerCheck?.confirmed ?? [] } };
    case 'game:new':
      return fail('game:new is handled by the host (createGame)');
    case 'game:setTeamName':
      return setTeamName(state, action.team, action.name);
    case 'game:adjustScore':
      return adjustScore(state, action.team, action.delta);
    case 'game:removePlayer':
      return kickPlayer(state, action.playerId);
    case 'game:lobby':
      return goLobby(state);
    case 'game:undo':
      return fail('game:undo is handled by the host');
    case 'round:start':
      return startRound(state, action.round, action.order);
    case 'q:select':
      return selectHieroglyph(state, action.hieroglyph, ctx);
    case 'q:reveal':
      return revealClue(state);
    case 'q:correct':
      return qCorrect(state);
    case 'q:incorrect':
      return qIncorrect(state);
    case 'q:stealCorrect':
      return judgeStealCorrect(state, action.team);
    case 'q:stealIncorrect':
      return judgeStealIncorrect(state);
    case 'q:void':
      return voidQuestion(state);
    case 'q:timeUp':
      return questionTimeUp(state, ctx);
    case 'q:next':
      return nextQuestion(state);
    case 'wall:select':
      // Two actions share this type: the admin chooses a wall by glyph, a phone taps a tile (SPEC §10).
      if ('hieroglyph' in action) return selectWall(state, action.hieroglyph, ctx);
      if ('tileId' in action) return selectTile(state, action.tileId, ctx);
      return fail('wall:select needs a hieroglyph (choose a wall) or a tileId (tap a tile)');
    case 'wall:start':
      return startWall(state, ctx);
    case 'wall:timeUp':
      return wallTimeUp(state, ctx);
    case 'wall:abort':
      return abortWall(state);
    case 'wall:resolve':
      return resolveWall(state);
    case 'wall:connectionCorrect':
      return connectionCorrect(state);
    case 'wall:connectionIncorrect':
      return connectionIncorrect(state);
    case 'wall:finish':
      return finishWall(state);
    case 'wall:clear':
      return clearWall(state);
    case 'vowels:showClue':
      return showClue(state);
    case 'vowels:correct':
      return vCorrect(state);
    case 'vowels:incorrect':
      return vIncorrect(state);
    case 'vowels:otherCorrect':
      return judgeOtherCorrect(state, action.team);
    case 'vowels:nobody':
      return judgeNobody(state);
    case 'vowels:reopen':
      return reopen(state);
    case 'vowels:next':
      return nextClue(state);
    case 'vowels:skipCategory':
      return skipCategory(state);
    case 'round:final':
      return goFinal(state);
    case 'media:play':
      return playMedia(state, action.clueIndex);
    case 'media:stop':
      return stopMedia(state);
    case 'cue:play':
      return playCue(state, action.cue);
    case 'cue:stop':
      return stopCue(state);
    case 'player:join':
      return joinPlayer(state, action.playerId, action.name, action.team, action.secret, ctx);
    case 'player:leave':
      return removePlayer(state, action.playerId);
    case 'player:connected':
      return setConnected(state, action.playerId, action.connected);
    case 'player:buzz':
      if (state.buzzerCheck?.active) {
        if (!state.players.some((p) => p.id === action.playerId && p.connected)) return fail('Join the game first', 'unknown_player');
        return { ...state, buzzerCheck: { active: true, confirmed: [...new Set([...state.buzzerCheck.confirmed, action.playerId])] } };
      }
      return buzz(state, action.playerId, ctx);
    default:
      return fail(`unknown action "${String((action as { type?: unknown }).type)}"`);
  }
}

/**
 * Apply any action except `game:new`. Throws GameError when the action is not allowed in the current state.
 * Always bumps `version` and sets `updatedAt = ctx.now`. Never mutates `state`.
 */
export function applyAction(state: GameState, action: GameAction, ctx: ActionContext): GameState {
  if (!action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') {
    fail('malformed action');
  }
  if (state.buzzerCheck?.active && action.type !== 'buzzer:skip' && action.type !== 'buzzer:check'
      && !action.type.startsWith('player:') && !action.type.startsWith('game:') && !action.type.startsWith('cue:')) {
    return fail('Finish or skip the buzzer check before continuing', 'buzzer_check_active');
  }
  let next = reduce(state, action, ctx);
  if (next.wall?.current?.wallId !== state.wall?.current?.wallId || next.phase !== 'wall') next = { ...next, wallPlayerId: null };
  return { ...next, version: state.version + 1, updatedAt: ctx.now };
}

// ---------------------------------------------------------------------------
// describeState
// ---------------------------------------------------------------------------

const ROUND_TITLES: Record<RoundName, string> = {
  connections: 'Connections',
  sequences: 'Sequences',
  wall: 'Connecting Wall',
  vowels: 'Missing Vowels',
};

function pluralPoints(n: number): string {
  return `${n} point${n === 1 ? '' : 's'}`;
}

function secondsLabel(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** "A, B or C" for a list of team names. */
function listNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** Human readable description of the current state for the admin console. */
export function describeState(state: GameState): string {
  const name = (t: TeamId) => state.teams[t]?.name ?? DEFAULT_TEAM_NAMES[t];
  switch (state.phase) {
    case 'lobby': {
      const played = finishedRounds(state);
      const paused = ROUNDS.filter((r) => isRoundSuspended(state, r));
      const parts: string[] = [];
      if (played.length > 0) parts.push(`played: ${played.map((r) => ROUND_TITLES[r]).join(', ')}`);
      if (paused.length > 0) parts.push(`paused: ${paused.map((r) => ROUND_TITLES[r]).join(', ')}`);
      return parts.length === 0 ? 'Lobby — waiting to start' : `Lobby — ${parts.join('; ')}`;
    }
    case 'connections':
    case 'sequences': {
      const qs = state.question;
      const title = ROUND_TITLES[state.phase];
      if (!qs) return title;
      const q = findQuestion(state, qs.questionId);
      const label = q ? `Q${qs.questionsDone + 1} (${q.hieroglyph})` : `Q${qs.questionsDone + 1}`;
      switch (qs.stage) {
        case 'selecting':
          if (qs.questionsDone >= qs.questionsTotal) return `${title} — round over (last question voided); start the next round`;
          return `${title} — ${name(qs.team)} to pick (${qs.questionsDone}/${qs.questionsTotal} done)`;
        case 'question': {
          // The console cannot show seconds left without a clock of its own; it says which state the clock is in
          // ("running" from the pick: the intro before `startedAt` is the screens' business, `questionIntroPhase`).
          const clock = qs.timeUp === true ? "; time's up — they must answer" : questionClockRunning(qs) ? ` (${QUESTION_SECONDS} s clock running)` : '';
          return `${title} — ${label}: ${name(qs.team)} answering, ${qs.revealed} clue${qs.revealed === 1 ? '' : 's'} shown, ${pluralPoints(qs.pointsOnOffer)} on offer${clock}`;
        }
        case 'steal': {
          // With more than two teams the host names the stealer, so the console lists who may.
          const candidates = stealCandidates(state, qs);
          const who = candidates.length === 1 ? `${name(candidates[0])} may steal` : `${listNames(candidates.map(name))} may steal (name the team)`;
          return `${title} — ${label}: ${who} for 1 point`;
        }
        case 'answer': {
          const r = qs.result;
          const outcome =
            r && r.winner
              ? `${name(r.winner)} +${r.points}${r.viaSteal ? ' (steal)' : ''}`
              : 'no points';
          if (qs.questionsDone >= qs.questionsTotal) return `${title} — round over (${outcome}); start the next round`;
          return `${title} — ${label} answer shown: ${outcome}; next up ${name(teamForQuestion(questionOrder(state, qs), qs.questionsDone + 1))}`;
        }
        default:
          return title;
      }
    }
    case 'wall': {
      const w = state.wall;
      if (!w) return ROUND_TITLES.wall;
      const play = w.current;
      const number = `wall ${Math.min(w.wallsDone + 1, w.wallsTotal)} of ${w.wallsTotal}`;
      if (!play) {
        if (w.used.length >= w.wallsTotal) return 'Connecting Wall — all walls played; start the next round';
        return `Connecting Wall — ${number}: ${name(w.team)} to choose`;
      }
      const glyph = state.pack.walls.find((x) => x.id === play.wallId)?.hieroglyph;
      const who = `${name(play.team)} (${number}${glyph ? `, ${HIEROGLYPH_LABELS[glyph]}` : ''})`;
      switch (play.stage) {
        case 'ready':
          return `Connecting Wall — ${who}: wall on screen, waiting to start`;
        case 'live': {
          const found = play.groups.filter((g) => g.foundByTeam).length;
          const lives = play.lives === null ? '' : `, ${play.lives} lives`;
          const left = play.endsAt !== null && play.startedAt !== null ? ` (${secondsLabel(play.endsAt - play.startedAt)} total)` : '';
          return `Connecting Wall — ${who} playing: ${found}/4 groups${lives}${left}`;
        }
        case 'frozen': {
          const found = play.groups.filter((g) => g.foundByTeam).length;
          const why = play.endReason === 'complete' ? 'wall complete' : play.endReason === 'lives' ? 'out of lives' : "time's up";
          return `Connecting Wall — ${who}: ${why}, ${found}/4 groups found; resolve the wall`;
        }
        case 'resolving':
          return play.resolvingGroup === null
            ? `Connecting Wall — ${who}: all connections judged; finish to award points`
            : `Connecting Wall — ${who}: asking connection ${play.resolvingGroup + 1}/4`;
        case 'done':
          return `Connecting Wall — ${who} scored ${play.awarded?.total ?? 0}; clear the wall`;
        default:
          return ROUND_TITLES.wall;
      }
    }
    case 'vowels': {
      const vs = state.vowels;
      if (!vs) return ROUND_TITLES.vowels;
      const group = currentVowelGroup(state);
      const clue = currentVowelClue(state);
      const where = `${group?.category ?? '?'} (${vs.groupIndex + 1}/${state.pack.vowelGroups.length}), clue ${vs.clueIndex + 1}/${group?.clues.length ?? 0}`;
      switch (vs.stage) {
        case 'category':
          return `Missing Vowels — ${where}: category shown`;
        case 'clue':
          return `Missing Vowels — ${where}: buzzers open`;
        case 'buzzed':
          return `Missing Vowels — ${where}: ${vs.buzz?.playerName ?? '?'} (${vs.buzz ? name(vs.buzz.team) : '?'}) buzzed — answer is "${clue?.answer ?? ''}"`;
        case 'other': {
          const candidates = otherAnswerCandidates(state, vs);
          const who = candidates.length === 1 ? name(candidates[0]) : `${listNames(candidates.map(name))} (name the team)`;
          return `Missing Vowels — ${where}: ${who} may answer — "${clue?.answer ?? ''}"`;
        }
        case 'answer':
          return isLastVowelClue(state)
            ? `Missing Vowels — last clue done; show the final scores`
            : `Missing Vowels — ${where}: answer shown`;
        default:
          return ROUND_TITLES.vowels;
      }
    }
    case 'final': {
      const ranked = teamStandings(state);
      const score = (t: TeamId) => state.teams[t]?.score ?? 0;
      const top = score(ranked[0]);
      const leaders = ranked.filter((t) => score(t) === top);
      if (leaders.length > 1) {
        // Two teams: the show's "tie at N"; more: say who shares the top score.
        return leaders.length === ranked.length ? `Final — tie at ${top}` : `Final — tie at ${top} between ${leaders.map(name).join(' and ')}`;
      }
      const rest = ranked.slice(1);
      if (rest.length === 1) return `Final — ${name(ranked[0])} win ${top}–${score(rest[0])}`;
      return `Final — ${name(ranked[0])} win with ${top} (${rest.map((t) => `${name(t)} ${score(t)}`).join(', ')})`;
    }
    default:
      return String(state.phase);
  }
}

/** Winner of the game among the playing teams (null when the top score is shared). */
export function winningTeam(state: GameState): TeamId | null {
  const ranked = teamStandings(state);
  const score = (t: TeamId) => state.teams[t]?.score ?? 0;
  if (ranked.length > 1 && score(ranked[0]) === score(ranked[1])) return null;
  return ranked[0] ?? null;
}

/** Re-exported here so the host's game-lifecycle imports stay in one place (see `teams.ts`). */
export { activeTeams, normalizeGameState, previousRoundOrder, suggestedRoundOrder, teamStandings, validateRoundOrder } from './teams.js';
