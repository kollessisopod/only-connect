/**
 * "What now?" banner for first-time hosts: reads the game state and says, in plain words, what is happening
 * and what the host should do next, plus a numbered overview of a whole evening while the game is in the lobby.
 */
import { activeTeams, stealCandidates, type GameState, type TeamId } from '@online-connect/shared';
import { Chip } from './ui';

export interface NextStepProps {
  state: GameState | null;
}

interface Guide {
  now: string;
  next: string;
  tone: 'idle' | 'you' | 'team' | 'done';
}

function guideFor(state: GameState | null): Guide {
  if (!state) {
    return { now: 'No game has been created yet.', next: 'Choose a question pack and the number of teams under “New game”, then press Start game.', tone: 'you' };
  }
  const name = (t: TeamId) => state.teams[t].name;
  const check = state.buzzerCheck;
  if (check?.active) {
    return { now: 'Buzzer check in progress.', next: 'Ask every player to press their buzzer once on their phone. Press “Finish check” (in Players) when you are ready, or skip it.', tone: 'you' };
  }
  switch (state.phase) {
    case 'lobby': {
      const finished = state.finishedRounds ?? [];
      const joined = state.players.filter((p) => p.connected).length;
      if (finished.length > 0) {
        return { now: 'Back in the lobby between rounds.', next: 'Start the next round from “Rounds”. Rounds you have already played are marked.', tone: 'you' };
      }
      return {
        now: `Lobby · ${joined} player${joined === 1 ? '' : 's'} connected.`,
        next: 'Share the Player link with the teams, wait until everyone has joined, then start Round 1 (Connections) from “Rounds”.',
        tone: 'you',
      };
    }
    case 'connections':
    case 'sequences': {
      const qs = state.question;
      if (!qs) return { now: 'Round starting.', next: 'Waiting for the first question.', tone: 'idle' };
      switch (qs.stage) {
        case 'selecting':
          return { now: `${name(qs.team)} is choosing a hieroglyph.`, next: 'Click the hieroglyph they call out in the grid below.', tone: 'you' };
        case 'question':
          return qs.timeUp
            ? { now: `Time is up for ${name(qs.team)}.`, next: 'They must answer now. Mark the answer Correct or Incorrect.', tone: 'you' }
            : { now: `${name(qs.team)} is solving the clues (${qs.pointsOnOffer} point${qs.pointsOnOffer === 1 ? '' : 's'} on offer).`, next: 'Reveal clues when they ask for one, and mark the answer Correct or Incorrect when they give it.', tone: 'team' };
        case 'steal': {
          const who = stealCandidates(state, qs).map(name).join(' / ');
          return { now: `${who} may steal.`, next: 'Hear their answer, then press the Steal correct / incorrect button.', tone: 'you' };
        }
        default:
          return { now: 'The answer is on screen.', next: 'Press Next question to carry on, or pick the next round when this one is finished.', tone: 'you' };
      }
    }
    case 'wall': {
      const w = state.wall;
      const play = w?.current;
      if (!w) return { now: 'Connecting Wall starting.', next: 'Waiting for the wall to load.', tone: 'idle' };
      if (!play) {
        if (w.wallsDone >= w.wallsTotal) return { now: 'Every wall has been played.', next: 'Start Missing Vowels from “Rounds”, or show the final scores.', tone: 'you' };
        return { now: `${name(w.team)} is choosing a wall.`, next: 'Click the hieroglyph they chose, then assign which player operates the wall in Players.', tone: 'you' };
      }
      switch (play.stage) {
        case 'ready':
          return { now: `${name(play.team)}'s wall is ready.`, next: 'Check that the assigned player is at their phone, then press Start wall.', tone: 'you' };
        case 'live':
          return { now: `${name(play.team)} is solving the wall.`, next: 'Nothing to do while the clock runs. Use Time up only to stop it early.', tone: 'team' };
        case 'resolving':
          return { now: 'Asking for the connections.', next: 'Ask the team for each group’s connection and mark it Correct or Incorrect.', tone: 'you' };
        default:
          return { now: `${name(play.team)}'s wall is finished.`, next: 'Press Finish wall to award the points, then Clear wall.', tone: 'you' };
      }
    }
    case 'vowels': {
      const v = state.vowels;
      if (!v) return { now: 'Missing Vowels starting.', next: 'Waiting for the first category.', tone: 'idle' };
      switch (v.stage) {
        case 'category':
          return { now: 'The category is on screen.', next: 'Press Show clue to reveal the first clue and open the buzzers.', tone: 'you' };
        case 'clue':
          return { now: 'Buzzers are open.', next: 'Wait for a team to buzz. Nobody buzzing? Press Nobody or Next clue.', tone: 'team' };
        case 'buzzed':
          return { now: `${v.buzz ? name(v.buzz.team) : 'A team'} buzzed first.`, next: 'Hear the answer, then press Correct or Incorrect.', tone: 'you' };
        case 'other':
          return { now: 'The first answer was wrong.', next: 'The other team(s) may answer: press the one who got it right, or Nobody.', tone: 'you' };
        default:
          return { now: 'The answer is on screen.', next: 'Press Next clue to continue.', tone: 'you' };
      }
    }
    default: {
      const teams = activeTeams(state);
      const top = [...teams].sort((a, b) => state.teams[b].score - state.teams[a].score)[0];
      return { now: 'Final scores are on screen.', next: top ? `${name(top)} leads. Press “Back to lobby” (in New game) or start a new game when you are done.` : 'The game is over.', tone: 'done' };
    }
  }
}

const STEPS = [
  ['Share the link', 'Open the Player link (top bar) on a phone or send it to each team. Players choose a team and join.'],
  ['Start a round', 'Under Rounds, press a round, put the teams in turn order, then start it.'],
  ['Run the round', 'Follow the banner above: it always says what is happening and what to press next.'],
  ['Show the scores', 'After the last round press Final scores. Scores can be corrected by hand any time.'],
];

export function NextStep({ state }: NextStepProps) {
  const g = guideFor(state);
  const showSteps = !state || (state.phase === 'lobby' && (state.finishedRounds?.length ?? 0) === 0);
  return (
    <section className={`adm-next adm-next--${g.tone}`} aria-live="polite" data-testid="next-step">
      <div className="adm-next__main">
        <div className="adm-next__label">
          {g.tone === 'you' ? <Chip tone="warn">Your move</Chip> : g.tone === 'team' ? <Chip tone="muted">Waiting for the team</Chip> : g.tone === 'done' ? <Chip tone="good">Finished</Chip> : <Chip tone="muted">Please wait</Chip>}
        </div>
        <div className="adm-next__now">{g.now}</div>
        <div className="adm-next__next">{g.next}</div>
      </div>
      {showSteps && (
        <ol className="adm-next__steps" aria-label="how a game runs">
          {STEPS.map(([title, text], i) => (
            <li key={title}>
              <span className="adm-next__n">{i + 1}</span>
              <span>
                <strong>{title}</strong>
                <small>{text}</small>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export default NextStep;
