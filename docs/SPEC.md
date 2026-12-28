# Online Connect — Build Specification

This document is the single source of truth for the architecture, game rules, visual design tokens, and the
contract between services. Every agent working on this repository must follow it. The TypeScript contract in
`packages/shared/src/types.ts` is normative — if this document and the types disagree, the types win and this
document must be fixed.

## Hosted sessions and unified players

This section supersedes the single-game and separate wall/button routing described in the older sections below.

- `/` is session discovery and creation; it does not redirect. `/admin`, `/monitor` and `/player` carry a
  `?session=<uuid>` query. Host login uses only the password chosen at session creation. An optional,
  separate entry password gates player and spectator state. `/button` and `/wall` redirect to `/player`.
- `hosted_sessions` (migration `003_hosted_sessions.sql`) stores session metadata, salted scrypt password
  hashes, the game snapshot, and an isolated JSON pack library. A new library copies the installation’s
  template packs; subsequent edits affect only that host. Closed sessions are excluded from discovery
  and restore. The global legacy game API remains for older integrations, isolated from session games.
- `SessionRegistry` owns one `GameStore`, FIFO action queue, `GameTimer`, and pair of socket namespaces per
  session (`/sessions/<id>` and `/sessions/<id>/admin`). Startup restores every open session and marks
  saved players disconnected. Host and entry JWTs are scoped to one session; entry tokens cannot control games.
- REST adds `GET/POST /api/sessions`, `POST /api/sessions/:id/host`, `POST /api/sessions/:id/join`, and
  owner-authorized `DELETE /api/sessions/:id`. Existing state and admin endpoints take `X-Session-Id`.
  Authentication and dependency selection happen per request, without a mutable process-wide selection.
- `wall:assignPlayer {playerId}` chooses a connected player on the current wall’s team; null revokes the
  assignment. The public projection includes `wallPlayerId`. Socket tile taps verify the socket’s joined
  identity, assignment and team inside the store queue. A new wall clears the assignment. Disconnects
  disable taps; the host may reassign at any time while no buzzer check is active.
- `buzzer:check` begins a readiness check between live questions/walls. While active, `player:buzz` adds
  that joined player to a deduplicated `buzzerCheck.confirmed` list without scoring or taking a live buzz.
  `buzzer:skip` finishes the check, including when some players have not confirmed. Normal round actions
  wait until the host finishes/skips. Restarting a check clears confirmations.
- `/player` keeps one session-scoped identity. It displays waiting/team status, the assigned wall, or the
  buzzer during Missing Vowels and readiness checks. Session-specific storage prevents identities/tokens
  from crossing hosts. Multiple tabs for one player retain the existing last-socket presence semantics.
- Media URLs remain object-key based. Session pack libraries share existing assets, so automatic global
  orphan deletion is disabled once a hosted session is loaded/created, avoiding cross-session data loss.
- The desktop launcher opens session discovery; connection statistics aggregate the active namespaces.

## 1. Goals

* A self-hosted connections quiz called "Online Connect" that runs with a single `docker compose up` — or,
  since V4, from a single portable Windows executable with no Docker on the machine (§2, §11).
* Screens (all served by the `client` container, behind one port, default `80`):
  * `/monitor` — public big screen the audience and the teams watch. No auth.
  * `/wall` — touch panel for the Connecting Wall; the playing team taps tiles here. No auth, but it is inert until
    the admin starts a wall.
  * `/button` — phone screen for the Missing Vowels buzzer. Players enter a name and pick one of the game's
    teams (2 to 4 of pink, blue, green, orange — V3.2), then get a big buzzer.
  * `/admin` — game master console. Username/password login (`admin` / `12346789`, from `.env`). Drives the
    game, and contains the question-pack editor (with image/audio uploads to the bucket).
  * `/` — redirects to `/monitor`.
* Credentials for everything are `admin` / `12346789`. They live in the root `.env` (tracked on purpose; `.env.example`
  is the committed template and `docker-compose.yml` carries the same defaults so a fresh clone starts without
  it). The API warns at boot for every default password it finds.
* The owner will later run this on a GCP VM, so the app must work with any host/IP: all URLs are relative, and
  media is served through the API (never by a direct bucket URL).

## 2. Architecture

Two deployments of the same code (V4): the **Docker compose stack** for a server / VM, and the **Windows app**,
one portable executable with no Docker and no Node on the machine. Both serve the same screens on one port;
players always connect over the network (LAN or a VPN such as Hamachi / NetBird / Tailscale).

```
Docker compose:
browser ──:80──> client (nginx) ──/api, /socket.io──> api (Node 22 + Fastify + socket.io)
                                                         ├──> db (Postgres 16)
                                                         └──> minio (S3-compatible bucket "media")

Windows app (OnlineConnect-<version>.exe, Electron; docs/DESKTOP.md):
browser ──:80──> Electron main process
                   ├── Fastify API + socket.io (api/src bundled by esbuild, started with startEmbedded())
                   │     ├── serves client/dist itself (SERVE_CLIENT_DIR)
                   │     ├── PGlite — Postgres 17 in WASM, files in OnlineConnect-data/db/ (DATABASE_DRIVER=pglite)
                   │     └── media files in OnlineConnect-data/media/ (STORAGE_DRIVER=fs)
                   └── control window (status, addresses, links, statistics, settings, log) ── IPC
```

* **Drivers (V4).** `api/src/config.ts` selects, per variable, which implementation the API uses; the SQL, the
  migrations, the routes and the screens are the same for every combination. Compose keeps the first column
  (its `.env` has no driver variables; they are listed commented in `.env.example`), the exe sets the second
  itself.

  | piece        | `pg` / `s3` / nginx (compose)                      | `pglite` / `fs` / `SERVE_CLIENT_DIR` (Windows app) | variables |
  |--------------|----------------------------------------------------|----------------------------------------------------|-----------|
  | database     | `api/src/db/pg.ts`, Postgres at `DATABASE_URL`      | `api/src/db/pglite.ts`, `@electric-sql/pglite` with its data in `PGLITE_DIR` (`memory://` for tests) | `DATABASE_DRIVER` (`pg`), `DATABASE_URL` / `PGLITE_DIR` |
  | media store  | `api/src/storage/s3.ts`, bucket `S3_BUCKET`          | `api/src/storage/fs.ts`, `<MEDIA_DIR>/objects/<key>` + `<MEDIA_DIR>/meta/<key>.json`, same Range semantics | `STORAGE_DRIVER` (`s3`), `S3_*` / `MEDIA_DIR` |
  | client files | nginx (`client/nginx/default.conf`), proxies `/api/` and `/socket.io/` | `@fastify/static` on `SERVE_CLIENT_DIR` with a SPA fallback and the same headers as nginx (CSP, `X-Frame-Options: DENY`, nosniff, `Referrer-Policy: same-origin`, cache rules for `/assets/` and `/fonts/`) | `SERVE_CLIENT_DIR` (unset) |

  `db.ts` and `storage.ts` are facades (`query` / `withTransaction` / `migrate` / `closeDatabase`;
  `ObjectStore` / `defaultObjectStore` / `ensureStorage`) so no repository or route knows the driver.
  `MAX_IMPORT_BYTES` (512 MiB) caps a pack-bundle upload (§5). `configWarnings()` only reports the drivers in
  use.
* **Monorepo with npm workspaces**: `packages/shared`, `api`, `client`, `desktop` (V4). Node 22, TypeScript
  everywhere, ESM.
* **`packages/shared`** — types (`src/types.ts`), the pure game engine (`src/engine/*`: reducers and selectors,
  no I/O), the public-state projection, and vitest unit tests. Both api and client import it as
  `@online-connect/shared`.
* **`api`** — Fastify 4 + socket.io 4 + `pg` + `@aws-sdk/client-s3` + `@fastify/multipart` + `jsonwebtoken` +
  `zod` (V4 adds `@electric-sql/pglite`, `@fastify/static`, `yazl` / `yauzl` for the pack bundle). Holds the
  authoritative in-memory `GameState`, persists every change to the database (`games.state` JSONB),
  and broadcasts projections over socket.io. Runs SQL migrations from `api/migrations/*.sql` on boot and seeds a
  demo pack if the `packs` table is empty. `api/src/embed.ts` exports `startEmbedded()` (§11) so the desktop
  app can run the same boot sequence in-process; the CLI `start()` and `startEmbedded()` share one `boot()`.
* **`client`** — Vite 5 + React 18 + react-router 6 + socket.io-client. Plain CSS with custom properties (no UI
  framework). Built to static files and served by nginx, which proxies `/api/` and `/socket.io/` to `api:3000`.
* **`db`** — `postgres:16-alpine`, user `admin`, password `12346789`, db `onlineconnect`, named volume.
* **`minio`** — `minio/minio`, root user `admin` / `12346789`, named volume. A one-shot `minio-init` service
  (`minio/mc`) creates the `media` bucket. Console published on `9001` **on the loopback interface only**
  (`MINIO_CONSOLE_BIND`, default `127.0.0.1`).
* Only the `client` port is published on all interfaces (`APP_PORT`, default `80`). Container logs are rotated
  (json-file, 3 × 10 MB).

### 2.1 Repository layout

```
.
├── docker-compose.yml
├── .env / .env.example          # all credentials and ports (edit .env in place)
├── package.json                 # workspaces root, scripts: build, test, typecheck
├── tsconfig.base.json
├── docs/SPEC.md                 # this file
├── docs/DESKTOP.md              # V4 design record: drivers, embedded start, pack bundle, the Windows app
├── packages/shared/
│   ├── package.json  tsconfig.json  vitest.config.ts
│   └── src/
│       ├── index.ts             # re-exports
│       ├── types.ts             # THE CONTRACT
│       ├── engine/              # pure reducers: game.ts, questions.ts, wall.ts, vowels.ts, project.ts
│       └── engine/__tests__/
├── api/
│   ├── Dockerfile  package.json  tsconfig.json
│   ├── migrations/001_init.sql  002_hieroglyphs.sql
│   └── src/ (server.ts, config.ts, db.ts, storage.ts, auth.ts, game/, routes/, sockets/, seed/,
│             db/pg.ts db/pglite.ts, storage/s3.ts storage/fs.ts,   # V4 drivers behind the facades
│             embed.ts)                                             # V4 startEmbedded() for the desktop app
├── desktop/                     # V4 Electron app (Windows exe), workspace @online-connect/desktop
│   ├── package.json  electron-builder.yml  esbuild.mjs  build/icon.ico
│   ├── src/shared/ipc.ts        # the IPC contract (types only)
│   ├── src/main/                # main.ts, settings.ts, server.ts, addresses.ts, firewall.ts, logs.ts
│   ├── src/preload/preload.ts   # contextBridge → window.oc
│   ├── src/renderer/            # index.html, app.ts, styles.css (no framework)
│   └── test/                    # vitest: addresses, settings, url building
├── scripts/                     # dockernpm.sh, smoke.sh, e2e/, dist-win.sh, desktop-smoke.sh, standalone-e2e.sh
├── client/
│   ├── Dockerfile  package.json  tsconfig.json  vite.config.ts  index.html
│   ├── nginx/default.conf
│   ├── public/
│   │   ├── fonts/               # Titillium Web woff2 (OFL)
│   │   └── assets/              # hieroglyph SVGs, gramophone.svg, picture.svg
│   └── src/
│       ├── main.tsx  App.tsx    # router
│       ├── styles/              # tokens.css, base.css
│       ├── lib/                 # socket.ts, api.ts, hooks
│       ├── components/          # Tile, Background, PointsBadge, TeamBar, ScoreStrip, Hieroglyph, ...
│       └── screens/ monitor/ wall/ button/ admin/
└── screenshots/                 # reference frames from the real show (do not modify)
```

### 2.2 Dev / build commands

* Node is **not** installed on the host — everything runs in Docker. For local iteration use
  `docker run --rm -v "$PWD":/app -w /app node:22-alpine sh -c "npm ci && npm run build && npm test"`.
* Root scripts: `npm run build` (shared → api → client), `npm test` (shared + api), `npm run typecheck`.
  `scripts/dockernpm.sh "<cmd>"` runs any of them in `node:22-alpine` against a throwaway copy of the tree.
* `docker compose up --build` must bring the full stack up with no manual steps.
* Desktop (V4, workspace `desktop`, after the root build): `npm run build -w desktop` (esbuild bundle of
  `api/src/embed.ts` → `dist/server/api.mjs`, copies `api/migrations` and `client/dist`, compiles main /
  preload / renderer), `npm start -w desktop` (`electron .`, development), `npm run dist:win -w desktop`
  (`electron-builder --win portable --x64` → `desktop/release/OnlineConnect-<version>.exe`),
  `npm test -w desktop` (vitest), `npm run typecheck -w desktop`.
* Verification scripts (V4, all Docker-only): `scripts/dist-win.sh` (the exe, built in
  `electronuserland/builder:22-wine`), `scripts/desktop-smoke.sh` (the real Electron app headless under xvfb in the
  Playwright image: health, SPA, clipboard, screenshot, stop), `scripts/standalone-e2e.sh` (the API under plain
  Node with `pglite` + `fs` + `SERVE_CLIENT_DIR` on port 8089, then `scripts/e2e/run.sh` for `demo`, `big` and
  `teams4` with `RESTART=skip`; output in `$WORK/standalone-<scenario>/`). On Windows with Node 22 the exe is
  built with `npm ci && npm run build && npm run build -w desktop && npm run dist:win -w desktop`.

## 3. Game rules (as implemented)

**Teams (V3.2).** Four team ids exist (`TEAM_IDS`: `pink`, `blue` — the show's — plus `green`, `orange`; names are
editable, defaults in `DEFAULT_TEAM_NAMES`). A game plays **2 to 4** of them (`MIN_TEAMS` / `MAX_TEAMS`): `game:new
{packId, teams: [{id, name}]}` lists the playing teams in creation order, kept in `GameState.activeTeams`. `teams`
stays a full `Record<TeamId, Team>` so nothing ever indexes a missing key: the idle teams keep their default
name and score 0, cannot be renamed, scored (`game:setTeamName` / `game:adjustScore` → `team_inactive`) or joined
(`player:join` → `team_inactive`), and no screen shows them. The default is two teams (pink, blue); a game
persisted before V3.2 is read as one (`DEFAULT_TEAM_IDS`, see `normalizeGameState` in §10). Scores are
integers, can go negative.

**Turn order (V3.2).** The host chooses the order the teams play in **at the start of every round**:
`round:start {round, order?}` takes a permutation of `activeTeams` (`invalid_order` otherwise; the admin console
opens an order picker on every round button). Without one the engine uses `suggestedRoundOrder(state)`: the
teams by ascending score — the team furthest behind opens — ties keeping the order of the round the host is
coming from (on screen, else the most recently suspended), else the creation order. The chosen order is stored
on the round state (`question.order`, `wall.order`, `vowels.order`) and resolved in the public projection;
resuming a suspended round keeps the order it was started with (`order` is ignored). Connections and
Sequences give question k to `order[k % n]`; the wall round lets `order[k % n]` choose wall k; Missing Vowels is
a buzzer round, so its order only sets the display order of the teams. There is no "picks first" choice at
`game:new` any more (`firstTeam` is kept only to read old states).

### 3.1 Round 1 — Connections
* A pack holds **1 to 12** questions for this round (`MIN_QUESTIONS_PER_ROUND` / `MAX_QUESTIONS_PER_ROUND`),
  each tagged with a different one of the twelve hieroglyphs, in grid order: `twoReeds`, `lion`, `twistedFlax`,
  `hornedViper`, `water`, `eyeOfHorus` (the show's six), then `ankh`, `scarab`, `feather`, `owl`, `cobra`, `sun`
  (used only when a round has more than six questions). The round has exactly as many questions as the pack
  holds for it; `QuestionRoundState.available` lists the round's hieroglyphs in `HIEROGLYPHS` order and
  `questionsTotal` their count.
* The hieroglyph grid (monitor and admin) shows only `available`: 3 columns when there are up to 6 glyphs,
  4 columns for 7–12 (at most 3 rows).
* The teams take turns in the round's `order` (chosen by the host at `round:start`, see the top of §3):
  question k goes to `order[k % n]`, so with two teams they alternate and with four every team picks every
  fourth question (`teamForQuestion`). The team "picks" a hieroglyph (the admin clicks it on their behalf);
  used hieroglyphs are shown dark/unavailable.
* A question has 4 clues; each clue is text, image, or audio (with a text caption used on reveal).
* Clue 1 is shown immediately. The admin reveals clues one at a time. Points available: 5 after 1 clue, 3 after
  2, 2 after 3, 1 after 4. The monitor shows a "N Points" badge.
* **40-second clock (V3; announced ahead since V3.1).** `q:select` arms a `QUESTION_SECONDS = 40` clock
  (`QuestionRoundState.startedAt` / `endsAt`, server timestamps) with `startedAt = pick + QUESTION_INTRO_MS`
  (5 300 ms, the length of the pick-to-question intro below) and `endsAt = startedAt + 40 000`. Nothing counts
  before `startedAt`: the screens play the intro until then, and at `startedAt` the question layout cuts in
  and the seconds start (`questionClockStarted`; `questionSecondsRemaining` is clamped to 40 meanwhile). The
  clock runs while the team is buying clues (stage `question`); the monitor shows it in the points pill (next
  bullet), the admin console shows the countdown in seconds. When it runs out the server fires `q:timeUp` at
  `endsAt` (the host may also press it early): `timeUp = true`, `q:reveal` is no longer allowed and the team
  must answer for the points on offer (the host then judges correct / incorrect as usual). A judgement
  (`steal` / `answer`) clears the clock; the steal has no clock. The monitor plays the time-up sting and stops
  the question's thinking music.
* **The points pill is the timer (V3.1).** On the monitor the "N Points" pill above the active clue *is* the
  40 s clock, as on the show (reference frames `screenshots/Screenshot From 2026-10-13 09-25-54.png` and
  `09-24-04.png`): two flat tones, the light blue being the time remaining — anchored at the pill's **right**
  end and shrinking towards it as the navy part grows from the left, so early in a question the pill is mostly
  light blue and late it is mostly navy. Not much of a gradient: only the subtle top-light / bottom-shadow
  overlay of the badge is kept, and the text stays "N Points". There is **no** separate timer bar under the
  tiles. When a clue is revealed the pill glides (~400 ms ease) to the column above the newly revealed clue
  instead of jumping, and its fill keeps running while it moves; the newly revealed tile itself unfolds in
  its column from the column's bottom edge with a skew that straightens as it lands (~120 ms, the same move
  as the first clue in the intro; it never crosses the neighbouring tile). At time up
  the pill is fully navy and the monitor still shows the words in a small discreet red **"Time's up"** caption
  at the right end of the team-bar row (test id `question-timeup`): the host relies on the words, not on the
  fill.
* **Only revealed clues are drawn (V3.1).** The question layout holds the pill and the revealed clue tiles
  only: unrevealed clues get **no** tile at all (no dark placeholder; the reference frame
  `screenshots/Screenshot From 2026-10-13 09-25-54.png` shows two tiles after the second reveal). Sequences
  keeps its "?" fourth tile as before. The answer stage shows all four as today.
* **Pick-to-question intro (V3.1, reference `screenshots/select-anim.mp4`).** After the pick the monitor
  keeps the hieroglyph grid (no team bar / caption) and plays, timed from the pick
  (`pickAt = startedAt - QUESTION_INTRO_MS`, boundaries in `QUESTION_INTRO_PHASES`):
  1. **0 → 3 600 ms, `pulse`**: the chosen tile lights within ~200 ms and then pulses between a light cyan
     (~`#8fd3ea`) and a darker teal (~`#1a8fb0`): two full cycles of ~1.8 s (peaks at ~0.85 s and ~2.65 s,
     troughs at 1.8 s and 3.6 s, a faster rise than fall), so the whoosh leaves from the dark trough —
     light-dark-light-dark-whoosh; the other tiles stay as they are (navy, white glyphs).
  2. **3 600 → 3 950 ms, `empty`**: the chosen tile whooshes out — in ~120 ms it leans to the right and folds
     up in height into its own top edge, a thin bright band then a faint streak, never leaving its slot
     horizontally — then the slot stays empty (just background) for ~0.35 s.
  3. **3 950 → 5 300 ms, `clue`**: the first clue tile (light blue, with the clue text / picture / gramophone)
     unfolds inside that same slot from the slot's bottom edge, leaning right, overshooting its top a little
     and settling (~120 ms; it never comes in from the left across the neighbour), and holds there in the
     grid for ~1.3 s.
  4. **5 300 ms = `startedAt`**: hard cut to the question layout — the "N Points" pill above tile 1 and only
     the first clue tile (see the previous bullet) — and the 40 s clock starts counting.

  The intro is a pure function of the server clock (`questionIntroPhase(qs, now)`, §10), so every screen
  agrees and a reload or reconnect lands in the right phase; nothing is derived from "the previous state was
  `selecting`". The monitor marks the chosen slot with `data-testid="intro-tile"` and
  `data-intro-phase="pulse" | "whoosh" | "empty" | "clue"` (the e2e asserts the sequence). An early `q:timeUp`
  during the intro ends it (phase `none`: the question layout with "Time's up"). The thinking music is armed
  on the pick and starts at `startedAt`, with the clock; an audio first clue is requested on the pick too and
  the monitor holds it until its tile is in the slot (3 950 ms), any clue revealed during the intro until the
  cut. The admin console shows "intro · clock in N s" until `startedAt`.
* **Big picture (V3).** While a question is being played (`question` / `steal`), the most recently revealed
  picture clue is also shown large above the clue row (in the free upper part of the frame) so the players can
  see it clearly the first time it appears. It is hidden on the answer reveal (the tiles show the captions).
* Admin judges: **correct** → award the current points, reveal all remaining clues and the answer.
  **incorrect / pass** → reveal all clues; the other teams get one steal attempt worth **1** point
  (`stealCandidates`: every team of the order but the answering one). With two teams the other team steals
  (`q:stealCorrect`); with three or four the host **names the team that stole** (`q:stealCorrect {team}`,
  `team_required` without it, `invalid_team` for the answering team or a team not playing) —
  `q:stealIncorrect` means nobody stole. Admin judges the steal, then the answer is shown. **next** → back to
  hieroglyph selection for the next team in the order.
  **void** (`q:void`, from `question` or `steal`) → the question is abandoned without revealing anything and
  without a steal: no points, the hieroglyph stays used, it counts towards the round's total (for a broken clue).
* When a judgement reveals several clues at once, the first newly revealed audio clue is queued on the monitor
  (as on `q:reveal`); every visible audio clue can be replayed individually (`media:play {clueIndex}`).
* Round ends when all of the round's questions (`questionsTotal`) have been played. When the count is not a
  multiple of the team count the teams at the front of the order play one question more (12 questions with
  four teams: three each; 6 with four: two each for the first two).

### 3.2 Round 2 — Sequences
* Same as Connections except: only the first **3** clues can be revealed; the 4th tile is a `?`. The team must
  name the 4th item (and, implicitly, the sequence). Points: 5 after 1 clue, 3 after 2, 2 after 3. On answer
  reveal the 4th tile shows the real 4th clue.
* Steal worth 1 point, as above.

### 3.3 Round 3 — Connecting Wall
* A pack has exactly **2 or 4** walls (`MIN_WALLS = 2`, `MAX_WALLS = 4`). The round plays
  `wallsTotal = floor(packWalls / teams) * teams` of them (`wallsTotalFor`) so **every team plays the same
  number**: 2 teams play 2 or 4, 3 teams play 3 of 4 (one glyph stays on the grid unchosen), 4 teams play 4;
  `game:new` refuses a pack with fewer walls than teams (`not_enough_walls` — the two-wall Demo pack is a
  two-team pack). Each wall is tagged with a **hieroglyph** (`Wall.hieroglyph`, unique among the pack's walls, any
  of the twelve). The demo pack's walls are `lion` and `water` (the show's two wall glyphs); the editor gives a
  new wall the first unused glyph in the order lion, water, then the rest of `HIEROGLYPHS`
  (`WALL_HIEROGLYPH_ORDER`, `nextWallHieroglyph`).
* Walls are chosen **by hieroglyph, exactly like questions**. `round:start` of `wall` shows the wall grid
  (`WallRoundState.available` = the pack's wall glyphs in `HIEROGLYPHS` order, `wallsTotal` as above) in stage
  `selecting`, with `team = order[0]` — the order the host chose at `round:start` (the suggestion puts the team
  furthest behind first, as the show does). The admin clicks the glyph the team chooses (`wall:select
  {hieroglyph}`): the wall goes on screen in stage `ready` for that team, the glyph joins `used` and the round
  is in stage `playing`.
* After the wall is scored and cleared (`wall:clear`) `wallsDone` goes up by one and the **next team in the
  order** chooses from the glyphs left (used ones are shown dark): wall k is chosen by `order[k % n]`
  (`teamForWall`) — A, B with 2 teams and 2 walls; A, B, A, B with 4 walls; A, B, C, D with four teams. When
  one glyph remains the grid still shows it (lit, the rest dark) and the admin selects it; a glyph the round
  does not play (3 teams, 4 walls) stays lit but `wall:select` refuses it once `used.length === wallsTotal`.
* The round is finished when every wall of the round has been chosen and scored (`used.length === wallsTotal`
  and the last wall is `done`); after its `wall:clear` the round sits on the empty grid
  (`wallsDone === wallsTotal`) and `allowedActions` offers the next round.
* 16 tiles, 4 hidden groups of 4. The tiles are shuffled when the wall is chosen (deterministically from a seed
  stored in state so every client sees the same layout).
* Choosing a wall puts it in stage `ready` **without showing its tiles anywhere** (V3): the public projection
  sends `tiles: []` while `ready`, the monitor keeps the glyph grid up with a "get ready" bar and the `/wall` panel
  shows a "get ready" screen. `wall:start` makes the panel live and starts a **2 minute 30 second**
  (`WALL_SECONDS = 150`) timer (server `endsAt` timestamp); the tiles reach the monitor and the panel in the
  same broadcast, so the wall appears on both at the same time.
* The team taps tiles to select up to 4. Tapping a selected tile deselects it. When 4 are selected the server
  checks them: if they form a group, they lock in (they move to the next free row and take the group colour,
  in solve order); otherwise the selection flashes and clears.
* After 2 groups are found the team has **3 lives**; each further wrong guess costs one. At 0 lives the wall
  freezes. When 3 groups are found the 4th locks automatically.
* The wall ends when: all 4 found, lives reach 0, or time is up. The wall panel is then frozen. The admin's
  "time up" asks for a confirmation in the console.
* **Abort** (`wall:abort`, from `ready` / `live` / `frozen` / `resolving`): the wall is **handed back** — it goes
  off screen, nothing is awarded, its glyph is removed from `used` and the **same** team chooses again (stage
  `selecting`), so the wall can be chosen again (freshly shuffled) or another one picked instead.
* **Resolution** (admin driven, shown on the monitor): any unfound groups are revealed one by one (all tiles end
  up grouped and coloured). For each group, in order, the admin asks the team for the connection and marks it
  correct or incorrect; the group's connection text is then revealed on the monitor.
* Scoring: 1 point per group found by the team + 1 point per connection correctly identified; if all 8
  (4 groups + 4 connections) → bonus 2 → max 10. Points are added when the admin finishes the wall.
* Group colours (in solve order): 1 `#4daee9` (light blue), 2 `#5db85d` (green), 3 `#b16ed6` (purple),
  4 `#1d4f9e` (dark blue). Text on all group tiles is white.

### 3.4 Round 4 — Missing Vowels
* The pack has N vowel groups (categories), each with 4 clues: a `answer` (the full text) and a `display`
  string (the answer with vowels removed and re-spaced, e.g. `PL RCC P` for `POLE ARC CAP`). `display` is
  auto-generated from the answer in the editor but can be edited.
* All players are on `/button`. The monitor shows the category bar and then each clue in turn.
* Buzzing: the first `player:buzz` the server receives after the clue goes live wins (server receipt order is
  authoritative). The buzzer locks for everyone; the monitor shows which team (and player) buzzed. Latency is
  mitigated by sending the clue to the monitor and buttons in the same broadcast and by measuring buzzes with
  server receipt time; no client-side timestamps are trusted.
* Admin judges: **correct** → +1 to that team. **incorrect** → −1 to that team, and the other teams may answer
  (no buzz needed; `otherAnswerCandidates`): admin marks **other team correct** (+1) or **nobody**. With two
  teams the other team is implied (`vowels:otherCorrect`); with three or four the host **names the team that
  answered** (`vowels:otherCorrect {team}`, `team_required` without it, `invalid_team` for the buzzing team or
  a team not playing). Then the answer is revealed. `result.delta` covers all four ids (0 for the rest).
* The round's `order` (chosen at `round:start`) is a display order only: the buzzers decide who answers.
* **next** moves to the next clue (or next category); the admin can end the round any time.
* Players cannot change team during this round (`team_locked`). Lock-outs are per player (SPEC §10).

### 3.5 Final
* The monitor shows the playing teams with their scores (`teamStandings`: highest first, equal scores in
  creation order) and declares the winner — `winningTeam`, null when the top score is shared (a draw between
  the leaders; the console says who shares it).

### 3.6 Scores, undo, leaving rounds
* The admin can adjust any playing team's score by ±1 / ±5 at any time (for corrections); idle teams refuse
  (`team_inactive`).
* **Undo** (`game:undo`): the host (API store, not the engine) keeps the states that preceded the last 20 admin
  actions and restores the previous one; player presence (`players`, `removedPlayers`) and the show cue (`cue`)
  are carried over from the current state (an undo never replays or cuts the titles / clip on the monitor),
  `version` is bumped. `GameState.undoable` names the action the next undo would revert (`null`
  when none). Player, timer, show-cue and `game:new` actions are not undoable; the history is in memory only.
* **Leaving a round**: `round:start` of another round, `game:lobby` and `round:final` are allowed between
  questions (not while a question / live wall / buzz is being played). A round left with progress is stored in
  `suspended[round]` and `round:start` of that round **resumes** it (used hieroglyphs, `questionsDone`,
  used walls / `wallsDone` and the next chooser, vowels position; a live clue comes back at its category bar). A round in progress cannot be
  restarted from its own `round:start`; a finished round never can.

## 4. Realtime and state model

* The API holds one **current game** (`GameState`) in memory, persisted to `games` on every mutation. On boot
  it reloads the most recent game. The admin can start a new game at any time (old ones stay in the DB).
* `GameState` is reduced by a pure function `applyAction(state, action, ctx): GameState` in `packages/shared`.
  `ctx` provides `now` (ms) and a random seed so the engine stays deterministic/testable. Invalid actions throw
  `GameError` (never crash the server — the API returns 400 with the message).
* Two projections are broadcast by socket.io:
  * namespace `/` event `state` → `PublicGameState` (answers, unrevealed clues, wall group membership and
    connections are stripped until revealed). Monitor, wall and button screens consume this.
  * namespace `/admin` (handshake `auth.token` = JWT) event `state` → full `GameState`.
* Client → server socket events (namespace `/`): `player:join`, `player:leave`, `player:buzz`, `wall:select`.
  Each uses an ack callback. See `ClientToServerEvents` in the types. The tile tap (`wall:select {tileId}`,
  a `PlayerAction`) shares its type name with the admin's wall pick (`wall:select {hieroglyph}`, an
  `AdminAction`); the engine tells them apart by the payload. The server must build the tile action itself from
  the validated `{ tileId }` (never forward a socket payload as an action), and the admin zod schema accepts only
  the `hieroglyph` form, so a phone can never choose a wall.
* **Identity**: a socket acts only as the player it joined as. `player:join` with `playerId: null` creates a
  player (fresh uuid + a random `secret`, both in the ack; the phone stores them); a join with an existing id
  must carry that secret (`not_owner` otherwise); an unknown id is kept as is (a phone keeps its identity
  across games). `player:buzz` / `player:leave` ignore the payload id and use the socket's own player
  (`not_joined` when none). Ids removed by the host are refused (`player_removed`), the game holds at most
  `MAX_PLAYERS` (40, `game_full`). The secret is in the full state only, never in the public projection.
* Rate limits (in memory): `/api/admin/login` 5 wrong guesses per client then 1 per 12 s and 60 per minute
  overall (429 + `Retry-After`; a correct password costs nothing); per socket 6 join/leave (refill 1 per 4 s) and
  15 buzz/tap (refill 8/s); 40 joins per client address (refill 1/s). Browser origins other than the app's own
  host (and `ALLOWED_ORIGINS`) are refused by CORS and by the socket handshake.
* The engine's `ctx.now` is the time the action was **received** by the store, not the time the FIFO queue
  applied it, so a slow database write before a wall tap or a buzz does not change its outcome or timestamp.
* Presence-only changes (`player:join`, `player:connected`) are coalesced into one broadcast after ~40 ms; every
  other change is broadcast immediately. On `game:new` the server re-joins every connected phone itself (the
  phone only joins on connect).
* Admin actions go through REST `POST /api/admin/actions` with `Authorization: Bearer <jwt>`; body is an
  `AdminAction`. The server applies it, persists, broadcasts both projections, and returns the full state.
* Timers: the wall `endsAt` is set by the engine from `ctx.now`; the API schedules a `wall:timeUp` action at
  that instant (and re-arms it on boot if a wall is live). Clients render countdowns from `endsAt` and the
  server-provided `serverNow` in each broadcast (so phone clocks don't matter).
* Audio clues: the monitor plays the clue audio when a clue of type `audio` is revealed, and re-plays it when the
  admin sends `media:play`. The monitor has a one-time "tap to enable sound" overlay because browsers require a
  gesture for audio.
* **Show cues (V3).** `cue:play {cue}` sets `GameState.cue = { name, nonce }` (`CUE_NAMES`: `openingTitles` =
  the opening titles music, `introClip` = the opening title clip shown full screen with its own sound);
  `cue:stop` sets it to null. The files are static client assets (`client/public/assets/sfx/`,
  `client/public/assets/clips/opening.mp4`), not bucket media. Both are allowed in any phase (the host plays
  them from the admin console before the game starts); `cue:play` is always allowed, `cue:stop` while a cue is
  set. The monitor acts on a changed nonce (like `playMedia`), hides the clip when it ends, and ignores a cue
  that was already set when the page loaded.
* **Sound effects (V3, mapping revised in V3.1).** The monitor derives sound effects client-side from state
  changes (no server field):
  * `ocFlurry` when a round starts / the final scores come up;
  * `solving45` (49 s) — the thinking music of Connections and Sequences: played once from the start of a
    question (the state reaches stage `question`), stopped when the question leaves that stage (judged / void)
    or when `timeUp` becomes true (the `timeUp` sting still plays); ducked under an audio clue;
  * `gameplayBedLong` — the thinking bed, now for the **wall only**: loops while `wall.current.stage === 'live'`
    (ducked under an audio clue, stopped when the wall freezes);
  * `solveClue` on a correct answer / a group found; `incorrectGroup` on an incorrect judgement / a wrong
    group; `loseLife` when a wrong group costs a life; `timeUp` when a clock runs out;
  * `wallBtnClick` when a tile is selected (also played locally by the `/wall` panel; the fourth tap of a
    guess resolves it in the same broadcast and still clicks);
  * `correctVowel` / `nextVowelGame` in Missing Vowels (`nextVowelGame` on a new category or a resume, not on
    the round start itself, which already has the flurry);
  * `buzzerBlue` / `buzzerPink` — the team buzzers of Missing Vowels: on the monitor when a buzz is accepted
    (`vowels.stage` → `buzzed`, the file chosen by `buzz.team`), and on the phone that pressed (`/button`, on
    its own winning buzz ack, see §8) for instant feedback; a lost buzz, a lockout or an error stays silent.
    Only two files exist, so the two extra teams (V3.2) reuse them at another pitch: `green` → `buzzerBlue` at
    `playbackRate 1.15`, `orange` → `buzzerPink` at `playbackRate 0.85` (one map, `BUZZER_SOUNDS[team]` /
    `buzzerSound(team)` in `client/src/lib/sfx.ts`; `playBuzzer` / `primeBuzzer` apply the rate with
    `preservesPitch = false`, so it is a pitch shift, shared by the monitor and the phone).

  The first state after a page load *or a socket reconnect* is only recorded, never diffed, so transitions
  missed while offline do not play late. See `client/src/lib/sfx.ts`.
* Players (`/button`) get a `playerId` + `secret` stored in `localStorage` so a reload rejoins the same player.
  The server keeps `players` in the game state (name, team, connected, secret).
* **Screen roles (V4, statistics only).** The three public screens identify themselves when they open the `/`
  socket: `io(url, { auth: { screen } })` with `screen` ∈ `monitor` | `wall` | `button`. The server keeps it in
  `SocketData.screen` (`'monitor' | 'wall' | 'button' | null`; any other value → `null`) and uses it only to
  count connected screens for the desktop window's statistics (`EmbeddedStats.connections`, §11). It grants
  nothing: authorisation is unchanged (public namespace open, `/admin` by JWT).

## 5. HTTP API (all JSON unless noted)

Public:
* `GET  /api/health` → `{ ok: true }`
* `GET  /api/state` → `PublicGameState` (initial load before the socket connects)
* `GET  /api/media/:key` → streams the object from the bucket with its content-type (cache headers OK), with
  `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox` so an object
  opened as a document can never run script in the app's origin. nginx adds a CSP / `X-Frame-Options: DENY` /
  nosniff to the app pages.
* With `SERVE_CLIENT_DIR` set (V4, the Windows app and `scripts/standalone-e2e.sh`) the API also serves the
  built client: files from that directory, `index.html` for any other `GET` / `HEAD` path that is not under
  `/api/` or `/socket.io/` (SPA fallback; `/api/*` keeps its JSON 404), with the headers of
  `client/nginx/default.conf` (the same CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: same-origin`, `Cache-Control: no-cache` on HTML, `public, max-age=604800` under `/assets/`,
  `public, max-age=2592000, immutable` under `/fonts/`).

Admin (`Authorization: Bearer <jwt>`; obtained from `POST /api/admin/login {username, password}` → `{ token }`;
JWT secret from `.env`, 12 h expiry):
* `GET  /api/admin/state` → `GameState`
* `POST /api/admin/actions` body `AdminAction` → `GameState` (400 `{ error }` on `GameError`)
* `GET  /api/admin/packs` → `PackSummary[]`
* `POST /api/admin/packs` body `{ name }` → `Pack`
* `GET  /api/admin/packs/:id` → `Pack` (full, with questions, walls, vowel groups)
* `PUT  /api/admin/packs/:id` body `Pack` (full replace; validated with zod) → `Pack`
* `DELETE /api/admin/packs/:id`
* `POST /api/admin/media` multipart (`file`) → `MediaRef` (`{ key, url, mime, name }`); images and audio only
  (no SVG), max 25 MB. Objects are stored under `uploads/<uuid>.<ext>`.
* `POST /api/admin/packs/:id/duplicate` → `Pack`
* `GET  /api/admin/packs/:id/export` → the `Pack` JSON as a download; `POST /api/admin/packs/import` body `Pack`
  (same schema as PUT) → `Pack` (new ids). Media is referenced by key, not copied.
* **Pack bundle (V4).** `GET /api/admin/packs/:id/export.zip` → `application/zip`,
  `Content-Disposition: attachment; filename="<safe name>.online-connect.zip"`, streamed (yazl) with the media
  read from the object store. Zip layout (store or deflate, no directory entries required):
  `manifest.json` `{ "format": "online-connect-pack", "version": 1, "exportedAt": "<ISO>", "name": "<pack name>",
  "warnings"?: ["media uploads/x not found", …] }` (a missing object is skipped and listed there), `pack.json`
  (exactly the JSON export), `media.json` `[{ "key", "mime", "size", "originalName" }, …]` and one `media/<key>`
  entry per key the pack references (`mediaKeysOf`, `seed/` keys included when referenced).
  `POST /api/admin/packs/import` keeps the JSON body **and** accepts `multipart/form-data` with a `file` field
  holding a `.online-connect.json` or a `.online-connect.zip` (sniffed by content: `PK\x03\x04` → zip, else JSON;
  multipart limit `MAX_IMPORT_BYTES`, per-entry limit `MAX_UPLOAD_BYTES`, read from the temp file with yauzl,
  never fully in memory). Zip import validates `manifest.json` (`format`, `version === 1`) and `pack.json`
  (`packInputSchema`), creates the pack with a new id, then for every `media/<key>` entry whose key passes the
  §6 key rule and is referenced by the pack: skip when the object already exists (keys are content-unique
  uuids), else write it and insert the `media` row (`mime` from `media.json`, sniffed when missing; only
  `image/*` and `audio/*`, others skipped with a warning). Entry names are normalised (`\` → `/`); `..`,
  absolute paths and entries outside `media/` are ignored. **Responses**: the JSON import (body or multipart
  `.json`) stays the bare `Pack` (201) for compatibility; the zip import answers
  `201 { pack: Pack, imported: number, skipped: number, warnings: string[] }`; an invalid manifest or pack is
  `400 { error }`, a body over the limit `413`. The admin Packs page offers "Export JSON", "Export with media
  (.zip)" and one *Import…* that takes both files and reports "Imported "<name>" (N media files)".
* `DELETE /api/admin/packs/:id` also deletes the `uploads/` objects only that pack referenced.
  `GET /api/admin/media/orphans` lists unreferenced uploads older than an hour, `POST /api/admin/media/sweep`
  deletes them → `{ removed, keys }`.
* `POST /api/admin/login` answers `429` + `Retry-After` while throttled (see §4).

Validation: a pack is **playable** when it has 1–12 connections questions and 1–12 sequences questions (within
a round each hieroglyph at most once, positions `0..n-1` each used once, 4 valid clues and an answer each),
exactly 2 or 4 walls (each with a known hieroglyph unique among the pack's walls, 4 groups × 4 clues, no clue
twice in a wall), and ≥1 vowel group with ≥1 clue.
`GET /api/admin/packs` returns `playable` + `problems: string[]` per pack. `game:new` rejects unplayable packs
(`unplayable_pack`), a team list that is not 2..4 distinct known ids (`invalid_teams`) and a pack with fewer
walls than teams (`not_enough_walls`, V3.2). The demo pack keeps 6 + 6 questions and 2 walls (two teams).
The zod schema of `POST /api/admin/actions` accepts `game:new {packId, teams: [{id, name}]}` (2..4 entries),
`round:start {round, order?}`, `q:stealCorrect {team?}` and `vowels:otherCorrect {team?}`; the store runs
`normalizeGameState` on the state it loads at boot and on every state it hands out (REST responses, both
socket projections), so no client ever sees a state without `activeTeams` or a round `order`.

Hard caps on `PUT /api/admin/packs/:id` and `POST /api/admin/packs/import` (`400 validation` instead of a saved
draft): more than `MAX_QUESTIONS_PER_ROUND` (12) questions in one round and more than `MAX_WALLS` (4) walls.
Every lower bound (at least one question per round, 2 or 4 walls, a unique hieroglyph per wall, 4 clues, …) is
a soft playability problem so the editor can save drafts. On save the server renumbers `position` to `0..n-1`
per round (questions) and per pack (walls, vowel groups), ordered by the positions sent (payload order for
ties); a wall sent without `hieroglyph` is given the first free one (`nextWallHieroglyph`: lion, water, then
the rest of `HIEROGLYPHS`), while duplicate wall glyphs are stored and reported as problems.

## 6. Database

```sql
packs(id uuid pk, name text, created_at, updated_at)
questions(id uuid pk, pack_id fk cascade, round text check in ('connections','sequences'),
          hieroglyph text, position int, clues jsonb, answer text, note text)
walls(id uuid pk, pack_id fk cascade, position int, hieroglyph text, groups jsonb)   -- WallGroup[4]
vowel_groups(id uuid pk, pack_id fk cascade, position int, category text, clues jsonb)
games(id uuid pk, pack_id fk, state jsonb, created_at, updated_at)
media(key text pk, mime text, size bigint, original_name text, created_at)
```
Migrations are plain SQL files applied in order and recorded in `schema_migrations`.
`002_hieroglyphs.sql` widens the `questions.hieroglyph` CHECK to the twelve glyphs, adds `walls.hieroglyph`
(CHECK over the same twelve; existing walls are backfilled per pack in position order: lion, water, then the
rest of `HIEROGLYPHS`) and an index on `walls(pack_id, position)`.

A persisted game whose state predates this contract (pack walls without `hieroglyph`, question state without
`available` / `questionsTotal`, wall state with `assignment` / `completed`) is **not resumed** on boot: the API
logs a warning and starts without a game; the host starts a new one.

**Database drivers (V4).** `api/src/db.ts` is a facade over two drivers selected by `DATABASE_DRIVER`:

```ts
interface QueryResult<T> { rows: T[]; rowCount: number | null }
interface Queryable { query<T>(text: string, params?: readonly unknown[]): Promise<QueryResult<T>> }
interface Database extends Queryable {
  withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  migrate(log?: (msg: string) => void): Promise<MigrationResult>;   // api/migrations/*.sql in filename order
  close(): Promise<void>;
}
```

* `pg` (`db/pg.ts`): the `pg` pool at `DATABASE_URL`, as before; the migration runner takes an advisory lock so
  several API replicas do not race.
* `pglite` (`db/pglite.ts`): `@electric-sql/pglite`, a real Postgres 17 compiled to WASM running inside the
  API process, single connection, no server. `PGLITE_DIR` is its data directory (`memory://` keeps everything in
  memory, tests only); it is created on first boot and holds PGlite's own Postgres cluster files (`base/`,
  `global/`, `pg_wal/`, `PG_VERSION`, …) — opaque, backed up by copying the whole directory with the server
  stopped, never shared between two running processes. The migration runner skips the advisory lock
  (single-process). The Windows app puts it at `OnlineConnect-data/db/`.
* **Same migrations, same rows**: the very same `api/migrations/*.sql` files run on both drivers (recorded in
  `schema_migrations`); the migrations directory is overridable (`setMigrationsDir(dir)`) because the desktop
  bundle ships the `.sql` files next to the bundled API. Both drivers return identical row shapes — `jsonb`
  parsed, `timestamptz` as `Date`, `uuid` as string, `count(*)::text` as string — which
  `api/src/__tests__/standalone.test.ts` proves against the real repositories (`PGLITE_DIR=memory://`). Module
  callers keep `query()`, `withTransaction()`, `migrate()`, `waitForDatabase()`; `closePool()` / `closeDatabase()`
  close whichever driver is open.

**Media store drivers (V4)** follow the same pattern in `api/src/storage.ts`: `s3` (`storage/s3.ts`, MinIO or
any S3 bucket) and `fs` (`storage/fs.ts`): `<MEDIA_DIR>/objects/<key>` holds the bytes and
`<MEDIA_DIR>/meta/<key>.json` holds `{ mime, size, createdAt }`. Keys are validated before any disk access
(`^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$`, no `..` segment, at most 200 chars; anything
else is `StorageNotFoundError`), writes go to a temp file in the same directory then `rename`, `Range` requests
behave exactly like S3 (206, `contentRange`, `StorageRangeError` when unsatisfiable), `etag` is
`"<size>-<mtimeMs>"`. `ensureStorage()` creates the bucket or the directories at boot.

## 7. Visual design — exact tokens

The look must match the reference screenshots in `screenshots/`. Colours below were sampled from them.

Font: **Titillium Web** (closest match to the show's graphics; self-hosted woff2 in `client/public/fonts`,
weights 400, 600, 700). All text uses it. Clue/answer text is weight 600; team bars 600; headings 700.

```css
:root {
  /* backgrounds */
  --oc-bg-blue-deep:   #000044;   /* outer field of the blue ring background */
  --oc-bg-blue-glow:   #0a118c;   /* centre glow of the ring background */
  --oc-bg-blue-ring:   #1d2471;   /* ring segment highlight */
  --oc-bg-blue-bright: #0037eb;   /* flat blue zone (blue team) */
  --oc-bg-purple:      #a100e0;   /* purple/pink zone (pink team) */
  --oc-bg-purple-deep: #59007b;
  --oc-panel-grey:     #e1e5e4;   /* lower grey panel on answer reveal & final scores */
  --oc-strip-grey:     #dee5e3;   /* contestant name strip */

  /* light clue tile: vertical gradient with a glossy upper half */
  --oc-tile-top:       #bee5fb;
  --oc-tile-bottom:    #aeddf9;
  --oc-tile-edge:      #6fa3d3;   /* 1-2px darker rim */
  --oc-tile-text:      #001b3a;   /* navy text on light tiles */

  /* dark (selected / used / unknown) tile */
  --oc-dark-top:       #043366;
  --oc-dark-bottom:    #042d5b;
  --oc-dark-edge:      #022351;
  --oc-dark-text:      #ffffff;

  /* bars and badges */
  --oc-bar-navy:       #043061;   /* team-name bar under clues, category bar */
  --oc-bar-navy-top:   #134686;
  --oc-badge-navy:     #052e60;   /* "N Points" badge: elapsed time, grows from the left */
  --oc-badge-blue:     #4679b7;   /* "N Points" badge: time remaining, anchored on the right */
  --oc-score-blue-top: #2975dc;   /* final score team bar */
  --oc-score-blue:     #1462d0;
  --oc-score-blue-bot: #0c42a9;
  --oc-score-tile-top: #b9e1fc;   /* final score number tile */
  --oc-score-tile-bot: #9acdf1;
  --oc-score-text:     #000000;

  /* wall */
  --oc-timer-fill:     #052b55;   /* elapsed part of the wall timer bar */
  --oc-timer-rest:     #3471bf;   /* remaining part */
  --oc-group-1: #4daee9;  --oc-group-2: #5db85d;  --oc-group-3: #b16ed6;  --oc-group-4: #1d4f9e;

  /* icons */
  --oc-icon-navy:      #0b2a5a;   /* gramophone / picture silhouettes */
  --oc-team-pink:      #d02ac8;   /* UI accent for pink team (buttons, lobby) */
  --oc-team-blue:      #0037eb;
  /* the two extra teams (V3.2): accents with lighter / darker companions where a gradient is drawn */
  --oc-team-green:        #15a24e;
  --oc-team-green-light:  #35c46c;
  --oc-team-green-deep:   #0b6f33;
  --oc-team-orange:       #f28c00;
  --oc-team-orange-light: #ffab3a;
  --oc-team-orange-deep:  #b85f00;
  /* final score bars of the two extra teams (pink's bar is the show's purple, --oc-score-pink-*) */
  --oc-score-green-top:   #1fb75a;  --oc-score-green:  #128a42;  --oc-score-green-bot:  #0a5a2a;
  --oc-score-orange-top:  #ff9d1f;  --oc-score-orange: #e07a00;  --oc-score-orange-bot: #9c4f00;
  /* monitor background zones of the two extra teams (the ring background's team variants, see below) */
  --oc-bg-green:          #0f8a44;  --oc-bg-green-deep:  #03381c;
  --oc-bg-orange:         #d06f00;  --oc-bg-orange-deep: #4d2500;
  /* winner captions on the dark final-scores backdrop */
  --oc-winner-pink: #ff7af3;  --oc-winner-blue: #7fa8ff;  --oc-winner-green: #6ef0a0;  --oc-winner-orange: #ffc46e;
}
```

**Team colours (V3.2).** Every team-coloured element — the score strip chips, the final score bars, the lobby
chips, the team bars, the buzz banners, the join form's team buttons, the admin chips — takes its colour from
the team id through one shared map, `client/src/components/teamColours.ts` (`TEAM_TONES[id] = { label, chip: {light, mid, deep}, bar: {top, mid,
bottom}, background, text }`, all `var(--oc-…)` references to the tokens above; `teamToneStyle(id)` sets them
as `--oc-tone-*` / `--oc-bar-*` custom properties so a component needs one CSS rule, not one per team), never
from a `'pink'` / `'blue'` literal. Pink and blue keep the show's looks (the pink team is drawn on
the purple variant, as on the show); green and orange use the tokens above. The ring background has four team
variants: `blue`, `purple` (pink), `green` and `orange` (`Background.css`: the backdrop picture is blue, so the
green tint is laid on as opaque as the purple one, rgba(0, 110, 50, 0.52) → rgba(0, 45, 20, 0.78), and the
orange one — the picture's complement — thicker still, rgba(190, 95, 0, 0.62) → rgba(80, 38, 0, 0.84), or the
mix goes grey), chosen by the team in control (§8).

Tile geometry: rounded corners ~10px at 1080p, two flat bands (`--oc-tile-top` for the upper third,
`--oc-tile-bottom` below, no white wash), a soft darker fade along the top edge and a dark inner bottom rim, 2px
rim in `--oc-tile-edge`, subtle drop shadow. Clue text is centred, navy, wraps to 2 lines, ~49px at 1080p
(`clamp()` with `vw`); clues longer than ~45 characters are shrunk to fit (`Tile.textFit`). 4 clue tiles span
~82% of the width with 8px gaps. The "N Points" badge sits centred above the **last revealed** tile (5 points →
tile 1, 3 → 2, 2 → 3, 1 → 4) and glides there (~400 ms) on a reveal; it is the 40 s question timer (§3.1): two
flat tones under its top-light / bottom-shadow overlay, `--oc-badge-navy` growing from the left over
`--oc-badge-blue`, the remaining time anchored on the right, fully navy at time up (a plain two-tone badge
when no clock runs: steal / answer). Nothing sits between the tiles and the team-name bar — the team-name bar
sits directly below the tiles, full tile row width, ~92px tall with the name at ~62px; the small red "Time's
up" caption sits at the right end of that row. The hieroglyph grid is 3×2 tiles centred on the blue ring
background. The wall is a 4×4 grid on the right ~half with the timer bar below it: a bar of *remaining* time
anchored to the grid's right edge that shrinks towards it, with a dark navy cap on its left end and no track
for the elapsed part; wall tile text ~39px at 1080p, single words over 11 letters shrunk to fit. Missing
vowels: a navy category bar (white text) above a light answer bar
(navy text, letter-spaced, uppercase), both ~75% width near the bottom. Final: grey panel with the blue team bar
(white uppercase name) and the light score tile (black number). Pink team variant of the score bar uses
`--oc-bg-purple`→`--oc-bg-purple-deep`. The hieroglyph grid shows only the round's `available` glyphs: 3 columns
(up to 2 rows) for 1–6 glyphs, 4 columns (up to 3 rows) for 7–12, centred on the ring background.

The blue "ring" background is drawn in CSS/SVG: a narrow bright centre glow (`#1728f5`) falling to
`--oc-bg-blue-glow` within ~17% of the width and to flat `--oc-bg-blue-deep` at the frame edges, overlaid with
a big ring of trapezoid segments (concentric rings, ~18–22 segments each) in a slightly lighter blue at **low**
opacity (~0.1: the segments are barely lighter than the gaps in the reference frames; the glow is the feature). When the pink team is "in
control" the monitor uses the purple variant for the connections/sequences rounds (as in the Nightwearers
screenshot); the blue team uses the blue variant, the green and orange teams their tinted variants (V3.2).

Assets (SVG, in `client/public/assets/`): `hieroglyph-two-reeds.svg`, `hieroglyph-lion.svg`,
`hieroglyph-twisted-flax.svg`, `hieroglyph-horned-viper.svg`, `hieroglyph-water.svg`, `hieroglyph-eye-of-horus.svg`,
and for rounds with more than six questions `hieroglyph-ankh.svg`, `hieroglyph-scarab.svg`,
`hieroglyph-feather.svg`, `hieroglyph-owl.svg`, `hieroglyph-cobra.svg`, `hieroglyph-sun.svg`
(white strokes, `stroke: #fff`, `fill: none` outline style like the show, drawn in a 200×120 viewBox),
`gramophone.svg` (solid navy silhouette, horn pointing up-left, box base), `picture.svg` (navy framed-photo
silhouette), `question-mark.svg` (optional — the `?` can be text).

## 8. Screens

### /monitor
States rendered from `PublicGameState.phase`:
* `lobby` — blue ring background, title "ONLINE CONNECT", the playing teams' names (`activeTeams`, 2 to 4 chips
  in creation order, each in its team colour), connected player count.
* `connections` / `sequences`:
  * `selecting` — the hieroglyph grid of the round's `available` glyphs (3 columns up to 6, 4 columns for
    7–12); used ones dark; a small bar "<Team> to choose".
  * `question`, before `startedAt` (`questionIntroPhase(q, serverNow) !== 'none'`) — the **pick-to-question
    intro (V3.1, §3.1)**: the hieroglyph grid stays on screen without a team bar; the chosen slot carries
    `data-testid="intro-tile"` and `data-intro-phase`: `pulse` (0–3.6 s after the pick: the glyph tile pulses
    light cyan ↔ teal, two ~1.8 s cycles ending dark), `whoosh` (~120 ms: it leans right and folds up into
    its top edge, in place) then `empty` (the bare slot, until 3.95 s), `clue` (the first clue tile unfolds in
    the slot from its bottom edge, ~120 ms, and holds). At `startedAt` the screen cuts to the layout below. Rendered from the server clock
    alone, so a page load or reconnect mid-intro joins the right phase.
  * `question`, from `startedAt` — the revealed clue tiles only (no tile for an unrevealed clue; sequences'
    4th = `?`), points pill, team bar with the answering team's name; background in the team's colour
    variant. A newly revealed tile unfolds in its column from the bottom edge with a skew (~120 ms). **Question
    clock (V3.1)**: the "N Points" pill above the active clue is the clock (test id `question-timer`,
    `data-time-up="false" | "true"`): its light-blue part is the time remaining, anchored at the pill's right
    end and shrinking towards it while the navy part grows from the left (rendered from `startedAt` / `endsAt`
    and the server clock); it glides to the column above a newly revealed clue (~400 ms) with the fill still
    running; at `timeUp` it is fully navy and a small red "Time's up" caption (test id `question-timeup`)
    sits at the right end of the team-bar row. There is no timer bar under the tiles and nothing with
    `role="progressbar"` on this screen. In `steal` / `answer` (clock fields null) the pill carries no clock.
    **Big picture (V3)**: in `question` / `steal` the most recently revealed picture clue is also drawn large
    in the free upper part of the frame above the clue row (test id `big-image`, at least ~30 %
    of the frame height), hidden at `answer`.
  * `steal` — all 4 tiles revealed, badge "1 Point", team bar shows the stealing team (no clock); with three or
    four teams the bar names the candidates ("<Team> or <Team> to steal", from the round's `order`) until the
    host names the stealer.
  * `answer` — all clues (captions for media) + answer in the team bar; grey lower panel like the screenshot
    (no outcome caption: the show says it aloud; the text is kept for screen readers only).
* `wall`:
  * `selecting` — the hieroglyph grid with **only** the walls' glyphs (`wall.available`: 2 or 4 large tiles,
    centred; `wall.used` ones dark, the rest lit — including a single last one) and a team bar caption
    "<Team> to choose a wall" (`wall.team`). Once `wallsDone === wallsTotal` the round is over (no caption).
  * `playing`, `current.stage === 'ready'` (V3) — the glyph grid stays up (the chosen glyph dark) with a
    "<Team> — get ready" bar; **no tiles** are drawn (the projection sends `tiles: []`).
  * `playing`, from `live` — spectator wall mirror (tiles, colours, timer bar for the 2:30 clock, lives dots);
    the tiles appear with the `wall:start` broadcast, at the same moment as on `/wall`; resolution shows the
    connection text.
* `vowels` — category bar + answer bar; buzz banner (team colour) with player name; score strip in the round's
  `order`. After a wrong buzz the "to answer" banner names the other team, or with three or four teams the
  candidates, until the host names who answered.
* `final` — one score bar per playing team (`.oc-final__row--<id>`, highest score first, the winner's row
  marked and larger; `teamStandings`); winner banner "<Team> win!" or "It's a draw!".
* Persistent small score strip in a corner (one chip per playing team, `.oc-scorestrip__chip--<id>`, in the
  round's `order` where one is on screen, else creation order) except on lobby/final. Idle teams never appear
  on any screen. The strip carries `data-count` (2..4): three- and four-team strips use smaller chips and
  shorter name caps (9em / 7em instead of 14em), and the monitor caps the strip at 54% of the width, so four
  40-character names never reach the round tag on the same row; a name that still does not fit ellipsises.
* **Sound (V3)**: one "tap to enable sound" overlay unlocks audio for clue playback, the sound effects and the
  cues. Effects are derived client-side from state changes (`MonitorSfx`, mapping in §4; files in
  `client/src/lib/sfx.ts`); `solving45` plays once per question from the pick (through the intro and the 40 s
  clock, stopped by the judgement, a void or time up), the bed loops while the wall clock runs, both ducked
  under an audio clue; the
  team buzzer (`buzzerBlue` / `buzzerPink`, by `buzz.team`) plays when a Missing Vowels buzz is accepted.
  **Cues**: on a changed `cue.nonce` the monitor plays the opening titles music or shows
  the opening clip full screen (`<video>` with its own sound), hides the clip when it ends or on `cue:stop`, and
  ignores a cue that was already set when the page loaded (the same UNSEEN-nonce pattern as `playMedia`).

### /wall
* Inert "Waiting for the game master…" when no wall is on screen (including while a wall is being chosen,
  stage `selecting`).
* `ready` (V3): a "Get ready — <Team>" screen; the panel reads no tiles in this stage (the public projection
  sends `tiles: []`, see §10) and the board is not mounted.
* Live (from the `wall:start` broadcast): 4×4 tiles filling the screen, large touch targets, timer bar and
  m:ss countdown for the 2:30 clock (`WALL_SECONDS`, rendered from `endsAt` and the server clock), lives,
  team name. Wrong guess shake. Every accepted tap plays `wallBtnClick` locally (the panel is touched, so
  audio is unlocked; the file is preloaded on mount) — the monitor plays the same click when the broadcast
  lands. Taps are refused client-side once `now >= endsAt`, before the server's `wall:timeUp` arrives.
* Frozen after the wall ends (shows "Time's up" / "Wall complete" / "No lives left").

### /button
* Join form: name + team choice over the **playing teams only** (`activeTeams` from the public state: 2 to 4
  buttons `.join__team--<id>` in team colours with the colour word and the team name), saved in localStorage.
  Joins via socket on submit; a join refused with `team_inactive` (the stored team is not playing this game)
  shows "<Colour> team is not playing this game. Pick one of the teams below." and offers the form again (the
  identity stays prefilled); a joined phone whose team is missing from a new game's `activeTeams` falls back
  to the form the same way.
* Buzzer: a giant round button in the team colour; disabled/grey when buzzers are not live; shows "You buzzed!"
  or "<name> (<team>) buzzed first" and the clue's category. Vibrates on buzz where supported. **Buzzer sound
  (V3.1)**: on its own winning buzz (the server's ack says it won) the phone plays its team's buzzer
  (`buzzerBlue` / `buzzerPink`, preloaded once the join is confirmed; the press is the gesture that unlocks
  audio) — never on a lost buzz, a lockout or an error. The monitor plays the same sound from the broadcast.
* Reconnects automatically (socket.io) and rejoins with the stored playerId.

### /admin
* Login page. Token in localStorage. Full `GameState` via `/admin` socket.
* **Game tab**: new game (pick pack, **team count 2–4** — `#adm-new-teams` — and one name field per team,
  `#adm-new-<teamId>`; the pack must hold at least one wall per team, the panel says so; there is no "who starts"
  choice any more), phase controls, the full action set with buttons
  that are only enabled when the action is valid for the current state (use `allowedActions(state)` from the
  engine; `game:undo` when `state.undoable`), score ±1/±5, live preview of what the monitor shows (text summary
  is fine), player list, and the current question's answer/clues visible to the host. Destructive one-click
  actions ask for an inline confirmation: leaving a round with progress (round buttons, *Back to lobby*), the
  wall's *Time up*, *Abort wall*, starting a new game over one in progress.
* **Game tab, order picker (V3.2)**: every round button (*1. Connections* … *4. Missing Vowels*) opens an
  inline panel (`data-testid="round-order-picker"`, `data-round`) headed with the round's name: one row per
  playing team (`data-testid="order-row-<id>"`, `data-team`, the team chip and its score) pre-filled with
  `suggestedRoundOrder(state)`, *up* / *down* buttons (`order-up-<id>` / `order-down-<id>`) to rearrange them,
  a *Suggested order* reset, a *Start <Round>* button (`order-start`) that sends `round:start {round, order}`
  and *Cancel*. A suspended round shows its saved order instead of the rows (`order-resume`) and *Resume
  <Round>* sends `round:start {round}`. A suspended round's button resumes it directly (the order cannot change on a resume); the "round
  under way" confirmation of §3.6 is folded into the same panel. The round sections then show the order
  ("next up …" from `describeState`).
* **Game tab, question rounds (V3)**: the 40 s countdown next to the clue controls (`questionSecondsRemaining`)
  and a *Time up* button (`q:timeUp`, enabled while the clock runs) for calling time early; after time up
  *Reveal next clue* is disabled and the judgement buttons stay. The wall's *Start wall* button is labelled
  with the clock length, "Start wall (2:30)". **Naming the team (V3.2)**: in stage `steal` with three or four
  teams the single *Steal correct* button becomes one button per candidate team (`stealCandidates`, labelled
  with the team's name, "<Team> stole it", sending `q:stealCorrect {team}`, next to *Nobody stole* for
  `q:stealIncorrect`; the group is `data-testid="steal-buttons"`); likewise *Other team correct* in Missing
  Vowels stage `other` becomes one "<Team> correct" button per candidate (`otherAnswerCandidates`,
  `vowels:otherCorrect {team}`) next to *Nobody*. With two teams the single buttons stay, and the C hotkey
  only sends the bare action with two teams (with more it would be refused with `team_required`).
* **Show cues panel (V3)**: *Opening titles (music)* and *Opening clip (video)* (`cue:play {cue}`, labels from
  `CUE_LABELS`, enabled in every phase) plus *Stop* (`cue:stop`, enabled while a cue is set); shows which cue
  is set and when it was fired ("cue set: …"), never "playing" — the monitor ends a clip / the music on its own
  without a state change. Playback happens on the monitor only.
* **Game tab, wall round**: a status line "Wall N of M — <Team> to choose" (`wallsDone + 1`, `wallsTotal`,
  `wall.team`) and a glyph picker for `wall:select` over `wall.available` (used glyphs disabled; enabled only in
  stage `selecting` and while `used.length < wallsTotal`, see `selectableWallHieroglyphs(state)`), each glyph
  showing its wall's four connections for the host; while a wall is on screen the usual start / time up /
  abort / resolve / connection / finish / clear controls.
* **Status bar**: the playing teams only (chips, scores, ±1 / ±5, rename), 2 to 4 of them.
* **Packs tab**: list, create, duplicate, export/import, delete; editor with sections for Connections (1–12
  questions, hieroglyph picker over the twelve glyphs), Sequences (1–12), Walls (2 or 4 × 4 groups × 4 clues +
  connection, each with a hieroglyph picker — unique per wall, default per `nextWallHieroglyph`), Missing Vowels (categories + clues with auto-generated vowel-stripped display). Clue media: upload image/audio to the bucket, preview, remove.
  Shows the pack's `problems` list until it is playable.

## 9. Non-functional

* Everything must survive an API restart: the game state reloads from DB, players reconnect.
* No external network at runtime (fonts and assets are vendored).
* Keep dependencies modest and pinned. No Tailwind, no component libraries.
* Tests: `packages/shared` engine has vitest coverage for scoring, turn order, wall mechanics (groups, lives,
  time-up), vowels buzz/lock/judging, and projection (no leaks of answers). `api` has a smoke test for auth and
  the actions route (can use `vitest` with the engine and an in-memory repository mock).

## 10. Engine API (`@online-connect/shared`, `src/engine/index.ts`)

All pure, synchronous, deterministic. Never mutate inputs; return new state objects.

```ts
/** Build a fresh game from a playable pack for 2..4 teams (V3.2; `teams` in creation order = `activeTeams`,
 *  an empty name → DEFAULT_TEAM_NAMES, idle teams still get a record). Throws GameError `unplayable_pack`
 *  (validatePack(pack) has problems), `invalid_teams` (not 2..4 distinct known ids) or `not_enough_walls`
 *  (fewer walls than teams). No `firstTeam` is set. */
export function createGame(pack: Pack, teams: ReadonlyArray<{ id: TeamId; name: string }>, ctx: ActionContext): GameState;

/** Teams and turn orders (V3.2, `src/engine/teams.ts`). */
/** The playing teams in creation order (a copy; DEFAULT_TEAM_IDS for a state persisted before V3.2). */
export function activeTeams(state: GameState): TeamId[];
export function isActiveTeam(state: GameState, team: TeamId): boolean;
/** The turn order of a round state, resolved for old states too (connections: [firstTeam, other]; sequences:
 *  [other, firstTeam]; wall: [team, other] when wallsDone is even, else [other, team]; vowels: [firstTeam, other]). */
export function questionOrder(state: GameState, qs: QuestionRoundState): TeamId[];
export function wallOrder(state: GameState, w: WallRoundState): TeamId[];
export function vowelsOrder(state: GameState, vs: VowelsRoundState): TeamId[];
/** The order of the round on screen, else of the most recently suspended one (vowels > wall > sequences >
 *  connections), else null. */
export function previousRoundOrder(state: GameState): TeamId[] | null;
/** The default `round:start` order: active teams by ascending score, ties keeping previousRoundOrder, else
 *  creation order (stable sort). */
export function suggestedRoundOrder(state: GameState): TeamId[];
/** A host-given order: a permutation of the active teams, else GameError `invalid_order`. */
export function validateRoundOrder(state: GameState, order: unknown): TeamId[];
/** Active teams by score, highest first; equal scores keep the creation order (the final screen). */
export function teamStandings(state: GameState): TeamId[];
/** Fills what a state persisted before V3.2 lacks — `activeTeams` (pink, blue), the two missing team records
 *  (default name, score 0), the `order` of every round state present (on screen and in `suspended`) from the
 *  resolvers above. Returns the same object when nothing was missing. The API runs it on load and on every
 *  state it hands out. */
export function normalizeGameState(state: GameState): GameState;
/** Question k of a round goes to order[k % n]; wall k is chosen by order[k % n]. */
export function teamForQuestion(order: readonly TeamId[], questionsDone: number): TeamId;
export function teamForWall(order: readonly TeamId[], wallsDone: number): TeamId;
/** floor(packWallCount / teamCount) * teamCount: the walls a round plays so every team plays the same number. */
export function wallsTotalFor(packWallCount: number, teamCount: number): number;
/** The teams that may steal the current question / answer after a wrong buzz: the order minus the answering /
 *  buzzing team. One candidate → `q:stealCorrect` / `vowels:otherCorrect` may omit `team`. */
export function stealCandidates(state: GameState, qs: QuestionRoundState): TeamId[];
export function otherAnswerCandidates(state: GameState, vs: VowelsRoundState): TeamId[];
/** A score delta over all four ids (0 where not given). */
export function deltaRecord(partial: Partial<Record<TeamId, number>>): Record<TeamId, number>;
/** Winner among the playing teams; null when the top score is shared. */
export function winningTeam(state: GameState): TeamId | null;

/** Apply any action except `game:new` and `game:undo` (the host handles those). Throws GameError when the action
 *  is not allowed in the current state. Always bumps `version` and sets `updatedAt = ctx.now`. */
export function applyAction(state: GameState, action: GameAction, ctx: ActionContext): GameState;

/** Whether `round` was left before it finished (its `round:start` resumes it). */
export function isRoundSuspended(state: GameState, round: RoundName): boolean;

/** What would be lost by leaving the round on screen (null when nothing), for confirmation prompts. */
export function roundProgress(state: GameState): string | null;

/** Admin action types that are valid right now (used to enable/disable buttons in /admin). */
export function allowedActions(state: GameState): AdminAction['type'][];

/** Strip everything the audience must not see. `now` becomes `serverNow`. */
export function projectPublic(state: GameState, now: number): PublicGameState;

/** Problems that make a pack unplayable (empty array = playable). */
export function validatePack(pack: Pack): string[];

/** "POLE ARC CAP" -> "PL RCC P" style display: uppercase, remove AEIOU, collapse whitespace, re-space into
 *  chunks that do not reveal word boundaries (deterministic from the answer). */
export function stripVowels(answer: string): string;

/** Deterministic Fisher–Yates using a seeded PRNG (mulberry32). */
export function shuffleWithSeed<T>(items: readonly T[], seed: number): T[];

/** Seconds left on a live wall (0 when ended or not started). */
export function wallSecondsRemaining(play: PublicWallPlay | WallPlay, now: number): number;

/** The question clock (V3). QUESTION_MS = QUESTION_SECONDS * 1000 (40 000); WALL_MS = WALL_SECONDS * 1000 (150 000). */
export const QUESTION_MS: number;
export const WALL_MS: number;
export type QuestionClock = Pick<PublicQuestionRoundState, 'startedAt' | 'endsAt' | 'timeUp'>;
/** Seconds left on a running question clock: 0 when there is no clock or once timeUp, clamped to
 *  QUESTION_SECONDS before `startedAt` (V3.1: the clock is announced QUESTION_INTRO_MS ahead). Works on the
 *  full or the public question state, or any `{ stage?, startedAt?, endsAt?, timeUp? }`. */
export function questionSecondsRemaining(
  qs: { stage?: string; startedAt?: number | null; endsAt?: number | null; timeUp?: boolean },
  now: number,
): number;
/** True iff stage === 'question', endsAt is set and !timeUp (safe on states persisted before V3). True from
 *  the pick — the clock is *armed* (the server timer fires at endsAt regardless of the intro); use
 *  questionClockStarted where "the seconds are counting" is meant. */
export function questionClockRunning(qs: { stage?: string; startedAt?: number | null; endsAt?: number | null; timeUp?: boolean }): boolean;
/** V3.1: questionClockRunning(qs) && now >= startedAt — the intro is over, the question layout is up and the
 *  seconds count down. */
export function questionClockStarted(qs: { stage?: string; startedAt?: number | null; endsAt?: number | null; timeUp?: boolean }, now: number): boolean;
/** V3.1: the pick-to-question intro (§3.1) as a pure function of the server clock, from
 *  `sincePick = now - (startedAt - QUESTION_INTRO_MS)`: 'pulse' below QUESTION_INTRO_PHASES.pulseUntil (3 600),
 *  'empty' below emptyUntil (3 950; the whoosh is its first ~120 ms), 'clue' below QUESTION_INTRO_MS (5 300),
 *  'none' from startedAt on — and 'none' whenever stage !== 'question', there is no startedAt (pre-V3 state)
 *  or timeUp is already true (an early time-up cuts straight to the question layout). */
export type QuestionIntroPhase = 'none' | 'pulse' | 'empty' | 'clue';
export function questionIntroPhase(qs: { stage?: string; startedAt?: number | null; endsAt?: number | null; timeUp?: boolean }, now: number): QuestionIntroPhase;

/** Human readable description of the current state for the admin console, e.g. "Connections — Blue to pick". */
export function describeState(state: GameState): string;
```

Behavioural details the engine must implement (in addition to §3):
* `round:start` with `connections` is allowed from `lobby`; `sequences` after connections finished (or from lobby
  for flexibility, as long as no round is mid-question); `wall` and `vowels` likewise. A round that is already
  finished cannot be restarted, nor can the round currently on screen (`canStartRound` is false for
  `state.phase`). Leaving a round with progress (`roundProgress(state) !== null`) stores it in `suspended` and
  the next `round:start` of that round restores it instead of building a fresh round state (§3.6). **Order
  (V3.2):** `round:start {round, order?}` validates `order` (`validateRoundOrder`, `invalid_order`) or takes
  `suggestedRoundOrder(state)` — computed *before* the round on screen is suspended, so "the previous round"
  is the one the host is coming from — and stores it on the new round state; a resume ignores `order`. The
  team picking first is `order[0]` and question k goes to `order[k % n]` (`teamForQuestion`).
* `round:start` of `connections` / `sequences` builds the round from the pack: `available` = the hieroglyphs of
  the pack's questions for that round in `HIEROGLYPHS` order, `questionsTotal = available.length` (1..12).
* `q:select` of an already used hieroglyph, or of one not in `available`, throws. The question is the pack
  question with that round and hieroglyph.
* **Question clock (V3; V3.1 timing).** `q:select` sets `question.startedAt = ctx.now + QUESTION_INTRO_MS`
  (5 300), `endsAt = startedAt + QUESTION_MS` (so `endsAt - startedAt` is still 40 000 and the API's timer
  fires `q:timeUp` 45 300 ms after the pick), `timeUp = false`. `q:reveal` leaves the clock alone. `q:timeUp` (fired by the API's timer at `endsAt`, or by
  the host early) sets `timeUp = true` and keeps `startedAt` / `endsAt` (clients still know when it ran); a repeated
  `q:timeUp` is a no-op (like `wall:timeUp`), and `q:reveal` after it throws `GameError` with code
  `question_time_up`. `q:correct` / `q:incorrect` / `q:void` / `q:next` and the steal judgements reset all three
  fields (`null` / `null` / `false`); the steal has no clock. `allowedActions` in stage `question` lists
  `q:timeUp` while `!timeUp`, drops `q:reveal` once `timeUp`, and always offers `q:correct` / `q:incorrect` /
  `q:void`. `describeState` ends with ` (40 s clock running)` or `; time's up — they must answer`. The public
  projection always carries the three fields (`null` / `false` for pre-V3 states). The API's `GameTimer`
  (alias `WallTimer`) arms the next deadline — `nextDeadline(state)`: `wall:timeUp` for a live wall,
  `q:timeUp` for a running question clock (`questionClockEndsAt(state)`) — re-arms on every state change and
  on boot, and ignores stale deadlines (type + `endsAt` compared — checked again when the queue applies the
  action, `GameStore.dispatchIf`, so a time-up queued behind a slow save never hits the next question); a
  timer-fired `q:timeUp` (`who: 'timer'`) never enters the undo history, the host's early press does.
* `q:reveal` is allowed while `revealed < max` (4 for connections, 3 for sequences) and the clock has not run
  out. `pointsOnOffer` = `CLUE_POINTS[revealed]`.
* `q:correct` awards `pointsOnOffer` to `team`, sets `revealed = 4`, stage `answer`, result `{winner: team, points, viaSteal: false}`.
* `q:incorrect` sets `revealed = 4`, stage `steal`, `pointsOnOffer = 1`. `q:stealCorrect {team?}` awards 1 to
  the stealing team → `answer` (result `viaSteal: true`): `team` must be one of `stealCandidates` — the order
  minus the answering team — and may be omitted only when there is exactly one candidate (two teams);
  otherwise `team_required` (missing) / `invalid_team` (the answering team, or a team not in the order).
  `q:stealIncorrect` → `answer` with winner null (nobody stole). `q:correct` / `q:incorrect` set `playMedia` to
  the first audio clue they newly reveal (none → unchanged). `q:void` (from `question` / `steal`) behaves like
  `q:next` without a result: nothing is revealed, `questionsDone + 1`, the next team picks (or the round ends).
* `q:next` → `questionsDone + 1`; once `questionsDone = questionsTotal` the round state stays with stage `answer`
  and `allowedActions` offers only `round:start` (next round) / `game:lobby`; otherwise stage `selecting` with
  `team = order[questionsDone % n]`. The resolved `order` is written back on every advance, so a state persisted
  before V3.2 carries it from then on.
* `round:start` of `wall` builds `WallRoundState` `{ stage: 'selecting', order, team: order[0], available:
  wallHieroglyphs(pack), used: [], current: null, wallsDone: 0, wallsTotal: wallsTotalFor(available.length,
  order.length) }` with the order the host chose (the suggestion puts the team furthest behind first).
* `wall:select {hieroglyph}` (admin) is allowed only in stage `selecting`, while `used.length < wallsTotal`, for
  a glyph in `available` that is not in `used` (the engine exports `selectableWallHieroglyphs(state)` for the
  picker — empty once the round's walls are all chosen, even if the pack has a glyph left); it builds `WallPlay` for
  `team` from the wall with that glyph (`wallByHieroglyph`), tiles shuffled via `shuffleWithSeed` (seed from
  `ctx.seed`), stage `ready`, pushes the glyph to `used` and sets stage `playing`. `allowedActions` lists
  `wall:select` while a glyph can be chosen. `wall:select {tileId}` (player) is the tile tap, see below.
  `wall:start` sets `startedAt = now`, `endsAt = now + WALL_MS` (150 000), `live`.
* **Projection of a ready wall (V3).** `projectPublic` sends `PublicWallPlay.tiles = []` while
  `current.stage === 'ready'` (the full state keeps the shuffled tiles); `groups` are still 4 entries with
  nothing revealed. The 16 tiles are first sent in the `wall:start` broadcast, so the monitor and the `/wall`
  panel show them at the same time. Clients must not read tiles in stage `ready`.
* `wall:select` (player action) only in `live` and while `now < endsAt`; toggles selection; on the 4th selection
  resolves immediately: correct → group `solvedOrder = next`, `foundByTeam = true`, tiles re-ordered so solved
  groups occupy the top rows in solve order; after the 2nd group `lives = 3`; wrong → `lastWrong = selected`,
  `selected = []`, and if `lives !== null` → `lives - 1`; at 0 → `frozen`, `endReason: 'lives'`. When the 3rd
  group is found, the 4th is auto-solved (`foundByTeam = true`, next solve order) and the wall is `frozen` with
  `endReason: 'complete'`.
* `wall:timeUp` → `frozen`, `endReason: 'time'` (no-op if already frozen or later). Whenever a wall freezes
  (`complete` / `lives` / `time`) the engine records `endedAt` (server ms; for `time` the earlier of `endsAt` and
  `ctx.now`) so the timer bars on the monitor and the wall panel stay where the wall stopped.
* `wall:resolve` → `resolving`; any unfound groups get `solvedOrder` assigned (next free indices) with
  `foundByTeam = false`, tiles reordered accordingly; `resolvingGroup = 0` (by solvedOrder order).
* `wall:abort` (any stage but `done`) → `current = null`, the wall's glyph removed from `used`, stage
  `selecting` with the same `team`, nothing awarded, `wallsDone` unchanged.
* `wall:connectionCorrect` / `wall:connectionIncorrect` mark the group at `resolvingGroup`, set
  `connectionRevealed = true`, advance `resolvingGroup` (null after the last). `wall:finish` is allowed when
  `resolvingGroup === null`: computes `awarded`, adds `total` to the team's score, stage `done`; when
  `used.length === wallsTotal` (the last wall) the round is marked finished (`finishedRounds`). `wall:clear`
  (from `done`) → `current = null`, `wallsDone + 1`, `team = order[wallsDone % n]` (`teamForWall`; the
  resolved `order` is written back), stage `selecting`; after the last wall the grid is empty
  (`wallsDone === wallsTotal`, nothing selectable) and `allowedActions` offers the next round.
  `PublicWallRoundState` mirrors `stage`, `order` (resolved), `team`, `available`, `used`, `wallsDone`,
  `wallsTotal` with `current` projected as `PublicWallPlay`.
* `player:join {playerId, name, team, secret?}`: an existing id is updated (name, team, `connected = true`) only
  when its stored `secret` is undefined (adopts the given one) or equals the given one (`not_owner` otherwise);
  an unknown id is appended with the secret. Fails with `player_removed` for ids in `removedPlayers`
  (`game:removePlayer` adds them; `player:leave` does not), `game_full` at `MAX_PLAYERS`, `team_locked` for a
  team change while `phase === 'vowels'`, `team_inactive` for a team that is not in `activeTeams` (V3.2; an
  unknown id is a plain `invalid_action`). `game:setTeamName` / `game:adjustScore` on an idle team fail the
  same way.
* `player:buzz` is only accepted in `vowels` stage `clue`, from a player not in `lockedPlayers`; it moves to
  `buzzed` with `buzz` set. Any later buzz throws `GameError('too late', 'buzz_lost')`.
* `round:start` of `vowels` stores the chosen `order` on `VowelsRoundState` (display order only).
  `vowels:correct` → `result { team, delta }` (`delta` a `deltaRecord` over all four ids), score updated, stage
  `answer`. `vowels:incorrect` → −1 for the buzzing team, stage `other` (`otherAnswerCandidates` = the order
  minus the buzzing team may answer). `vowels:otherCorrect {team?}` → +1 to `team`, stage `answer`; `team` may
  be omitted only with one candidate (two teams), else `team_required`; the buzzing team or a team not in the
  order → `invalid_team`. `vowels:nobody` → stage `answer`.
  `vowels:reopen` (from `buzzed`) → back to `clue`, buzzing player added to `lockedPlayers`, `buzz = null`.
  `vowels:next` → next clue (`clue` stage is entered directly, buzzers open) or, at the end of a category, stage
  `category` of the next group; at the very end `allowedActions` offers `round:final`.
* `round:final` → phase `final` (allowed from any phase once at least one round has been played, or from
  `vowels`).
* Score adjustments and team renames are allowed in any phase (playing teams only, `team_inactive` otherwise).
* **Legacy states (V3.2).** A state persisted before V3.2 has no `activeTeams`, round states without `order`,
  `firstTeam` set and a two-key `teams` record. Every engine reader resolves these through `activeTeams()` /
  `questionOrder()` / `wallOrder()` / `vowelsOrder()` (the V3 rules: Connections opened by `firstTeam`,
  Sequences by the other team, walls alternating from the current chooser — `[team, other]` when `wallsDone` is
  even, `[other, team]` otherwise — vowels `[firstTeam, other]`; without even a `firstTeam`, from the team on
  screen and its parity), and `normalizeGameState` writes the resolved values into the state once (API: on load
  and before handing out), so neither projection ever lacks `activeTeams` or an `order`. `projectPublic` always
  sends `activeTeams`, `order` on every round state and `teams` with all four ids.
* `media:play {clueIndex?}` sets `playMedia = { key, nonce: nonce + 1 }` for the given visible audio clue (default:
  the most recently revealed one); `q:reveal` of an audio clue does the same automatically. `media:stop` sets
  `playMedia = null`.
* **Show cues (V3).** `cue:play {cue}` (`cue` ∈ `CUE_NAMES`) sets `cue = { name, nonce }` where the nonce is
  the version of the `cue:play` action (a repeat re-triggers through the changed nonce, as with `playMedia`);
  `cue:stop` sets `cue = null`. `allowedActions` always contains `cue:play`, and `cue:stop` while a cue is set;
  `createGame` / `game:new` start with `cue: null`, `round:start` / `game:lobby` / `round:final` leave it alone.
  `GameState.cue` is optional (additive), `PublicGameState.cue` is required (`null` when unset). Both are
  `NOT_UNDOABLE` in the API; the zod schema accepts only `{ type: 'cue:play', cue: 'openingTitles' | 'introClip' }`.
* `projectPublic` must hide: unrevealed clue text/media, the answer before `answer` stage, the 4th sequences
  clue before `answer`, wall tile group membership and connections until solved/revealed, vowel answers until
  `answer`, question `note`s, player `secret`s, and anything else not in `PublicGameState`.

## 11. Desktop app (Windows, no Docker) — V4

The Windows app is the compose stack's API, client and database folded into one portable executable
(`OnlineConnect-<version>.exe`, Electron, x64, no installer). The design record with every detail is
[`docs/DESKTOP.md`](DESKTOP.md); this section is the condensed contract. Out of scope: macOS / Linux builds,
installer, auto-update, code signing, tray icon, HTTPS, running as a Windows service.

* **Workspace** `desktop/` (`@online-connect/desktop`, version `4.0.0`, shown via `app.getVersion()`). Electron
  (exact pinned version ≥ 44), `electron-builder` 26, `esbuild`, `@electric-sql/pglite` as a runtime dependency
  kept outside the bundle and `asarUnpack`ed (`.wasm` / `.data` files). `esbuild.mjs` bundles
  `api/src/embed.ts` → `dist/server/api.mjs` (externals: `@electric-sql/pglite`, `pg`, `@aws-sdk/*`), copies
  `api/migrations` → `dist/server/migrations` and `client/dist` → `dist/client`, compiles `src/main`,
  `src/preload` (cjs) and `src/renderer`. `electron-builder.yml`: appId `com.onlineconnect.desktop`, productName
  "Online Connect", `win: portable x64`, `artifactName OnlineConnect-${version}.exe`, icon `build/icon.ico`.
* **Embedded start** (`api/src/embed.ts`): `startEmbedded({ port, host?, dataDir, clientDir, migrationsDir,
  adminUsername, adminPassword, jwtSecret, logLevel?, logStream? })` builds the config itself
  (`DATABASE_DRIVER=pglite`, `PGLITE_DIR=<dataDir>/db`, `STORAGE_DRIVER=fs`, `MEDIA_DIR=<dataDir>/media`,
  `SERVE_CLIENT_DIR=clientDir`; `setConfig()`), runs the same `boot()` as the CLI (migrate → ensureStorage →
  seedDemo → store.load → GameTimer → attachSockets) and resolves to `{ port, stats(), onStatsChange(cb),
  close() }`. It installs no signal handlers, never calls `process.exit`, rejects with `.code` `EADDRINUSE` /
  `EACCES` when the port cannot be bound and can be started again after `close()` (stop / start from the
  window). `EmbeddedStats` = `{ startedAt, connections: { monitor, wall, button, other, admin }, players,
  game: null | { phase, pack, teams: [{ id, name, score }] } }`, fired on connect / disconnect / state change,
  coalesced to ≥ 250 ms.
* **Data directory**: `<PORTABLE_EXECUTABLE_DIR>/OnlineConnect-data` for the portable exe, otherwise
  `app.getPath('userData')/OnlineConnect-data` (development, the Linux smoke test). Layout: `settings.json`,
  `db/` (PGlite), `media/`, `logs/server.log` (rotated at 5 MB, one previous file).
  `settings.json` = `{ "port": 80, "adminUsername": "admin", "adminPassword": "12346789", "jwtSecret": "<random
  48 chars, generated on first run>", "autoStart": true, "preferredAddress": null }`; missing keys fall back to
  the defaults, a corrupt file is renamed `settings.broken-<ts>.json` and recreated. A changed port applies at
  the next (re)start.
* **Window** (one, ~920×680, resizable, dark theme from `client/src/styles/tokens.css`, `contextIsolation`
  on, `nodeIntegration` off; closing it stops the server and quits; a second instance focuses the first):
  1. *Status strip* — "Server running on port 80 since 14:02" / "Stopped" / "Failed: port 80 is in use", with
     Start / Stop / Restart; on `EADDRINUSE` an inline "Use port 8080 instead" sets the port and restarts.
  2. *Addresses* — every non-internal IPv4 of `os.networkInterfaces()` with its adapter name and a kind badge:
     `vpn` (adapter matches `/hamachi|netbird|tailscale|zerotier|wireguard|wt\d|tun\d/i`, or the address is in
     25.0.0.0/8, 5.0.0.0/8, 100.64.0.0/10), `lan` (10/8, 172.16/12, 192.168/16), `other` — including the
     adapters of virtual machines and containers on the host (`/vEthernet|Hyper-V|WSL|VirtualBox|VMware|vmnet|docker|br-|veth|Npcap|Bluetooth/i`,
     VirtualBox's 192.168.56.0/24), which never become the default. The host picks the address the links use;
     default the saved `preferredAddress` if still present, else the first `vpn`, else the first `lan`. A note
     about the selected address says which one remote players need and that the port must pass the firewall.
  3. *Links* — Admin `/admin`, Monitor `/monitor`, Wall `/wall`, Buzzer `/button` as `http://<address>[:port]/…`
     (the port omitted when 80), each with Copy (clipboard, "Copied" for 1.5 s) and Open (`shell.openExternal`,
     http/https only); a fifth button copies "Join the quiz: http://…/button".
  4. *Live statistics* — screens connected (monitor / wall / phones / admin), players joined, game phase and
     pack, active teams with scores; from `onStatsChange` and at least every 2 s.
  5. *Settings* — port, admin username / password (show-hide; also shown next to the admin link as
     "login admin / ••••••••" with a reveal), "Open data folder", "Allow through Windows Firewall" (Windows only:
     `netsh advfirewall firewall add rule name="Online Connect" dir=in action=allow protocol=TCP localport=<port>`
     through `powershell Start-Process netsh -Verb RunAs`, outcome shown), "Start server when the app opens".
  6. *Log* — the last 300 server log lines (collapsible), "Copy log".
* **IPC** (`desktop/src/shared/ipc.ts`, exposed by the preload as `window.oc`; the renderer never receives Node
  objects). Invoke channels `oc:<method>`: `getStatus` → `Status`, `start`, `stop`, `restart`,
  `saveSettings(patch)` → `Status`, `selectAddress(address)` → `Status`, `copy(text)`, `openExternal(url)`,
  `openDataDir`, `allowFirewall` → `{ ok, message }`, `getLog` → `string[]`. Push channels: `oc:status`
  (`Status`) and `oc:log` (one line). `Status` = `{ version, dataDir, platform, server: ServerState, addresses:
  Address[], selectedAddress, settings (without jwtSecret), stats: EmbeddedStats | null }`; `ServerState` is
  `stopped` | `starting` | `running { port, startedAt }` | `stopping` | `failed { code, message }`;
  `Address` = `{ address, adapter, kind: 'vpn' | 'lan' | 'other' }`.
* **Pack exchange with the compose stack**: the pack bundle of §5 (`.online-connect.zip`) in both directions
  from the admin Packs page; the two databases are never copied into each other.
* **Scripts and tests**: `npm run build|start|dist:win|test|typecheck -w desktop` (§2.2);
  `scripts/dist-win.sh` builds the exe in `electronuserland/builder:22-wine` with cached npm / Electron /
  electron-builder downloads and copies it to `desktop/release/`; `scripts/desktop-smoke.sh` launches
  `desktop/dist/main/main.js` headless (Playwright `_electron`, `xvfb-run`, `--no-sandbox`) with a temp data
  dir on port 8089, waits for `running`, asserts `/api/health` → `{ok:true}` and `/admin` → the SPA, clicks
  Copy on the buzzer link and reads the clipboard back, saves `window.png`, stops the server from the UI and
  checks the port is free; `scripts/standalone-e2e.sh` runs the API as the exe does (plain Node, `pglite` + `fs`
  + `SERVE_CLIENT_DIR`) and the three browser e2e scenarios against it. `desktop/test/*.test.ts` (vitest):
  address classification and ordering, settings defaults and corrupt-file recovery, link building (port 80
  omitted, IPv6 never listed). `api/src/__tests__/standalone.test.ts` is the proof that the `pglite` / `fs` /
  `SERVE_CLIENT_DIR` combination behaves like the compose one (migrations, seed, packs, game state, media with
  and without `Range`, bundle round trip, SPA fallback and headers).
