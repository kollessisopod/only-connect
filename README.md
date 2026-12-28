<div align="center">

# Online Connect

**Host your own evening of connections, sequences, walls, and missing vowels.**

A self-hosted quiz game with a big-screen display, a host console,
a touch-friendly Connecting Wall, and phone buzzers for two to four teams.

[Get started](#get-started) · [How to play](#how-to-play) · [Create question packs](#create-question-packs) · [Contribute](#contributing)

</div>

![The audience screen during Connections, showing three clues, the points timer, and team scores](docs/images/connections.png)

One computer hosts the game. Everyone else joins in a browser. Run the desktop app on Windows or
Debian/Ubuntu, or host the full stack with Docker. A complete demo pack is included to get your first game going.

## The game

| Round | The challenge |
| --- | --- |
| **Connections** | Find what links four clues. Reveal fewer clues to earn more points, with 40 seconds to answer. |
| **Sequences** | Work out the pattern and supply the fourth item in the sequence. |
| **Connecting Wall** | Sort 16 tiles into four connected groups against a 2:30 clock, then explain the connections. |
| **Missing Vowels** | Recognise the words with their vowels removed. Buzz in from your phone before the other team does. |

The host controls reveals, judges answers, awards steals, and chooses the order of play. Built-in timers,
scorekeeping, undo, and manual score adjustments help keep the game moving. Text, picture, and audio clues
are supported. Multiple hosts can run independent sessions at once; each session’s game, passwords, and pack library survive a server restart.

<table>
  <tr>
    <td width="50%"><img src="docs/images/connecting-wall.png" alt="Connecting Wall with one solved group and twelve remaining tiles" width="100%"></td>
    <td width="50%"><img src="docs/images/host-console.png" alt="Host console with question-pack selection, team names, scores, and game controls" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><strong>The team's Connecting Wall</strong></td>
    <td align="center"><strong>The host's control room</strong></td>
  </tr>
</table>

## Get started

Choose how to run the **host**. Players only need a browser and a network connection to it.

| Option | What you need | Best fit |
| --- | --- | --- |
| [Windows desktop](#windows) | The portable x64 `.exe` | Hosting from a Windows PC |
| [Debian / Ubuntu desktop](#debian--ubuntu) | The amd64 `.deb` package | Hosting from a Linux desktop |
| [Docker Compose](#docker-compose) | Docker with the Compose plugin | A server or an existing Docker setup |

Desktop builds include the server, database, media store, and game screens. No Node.js or Docker installation
is needed to **run** them. Build instructions are below; check the repository's
[Releases](https://github.com/kollessisopod/online-connect/releases) for published binaries.

### Windows

1. Put `OnlineConnect-4.0.0.exe` in a writable folder, such as a folder inside Documents.
2. Open it and wait for the server to start. The first launch creates the database and demo pack.
3. Allow access through Windows Firewall so other devices can join.
4. Open **Start or manage a session** in the control window. Create a session, then share its **Player link** from the host console.

The executable is unsigned, so Windows may show a publisher warning. You can also [build it from source](#build-desktop-packages).
Your settings, packs, and media live in `OnlineConnect-data` next to the executable.

### Debian / Ubuntu

Install the downloaded package using its actual path. For example, if it is in Downloads:

```sh
sudo apt install "$HOME/Downloads/OnlineConnect-4.0.0-amd64.deb"
```

Launch **Online Connect** from the applications menu, or run:

```sh
online-connect
```

Use the links in the control window to open the screens. Data lives in the app's per-user configuration
directory; **Settings → Open data folder** opens the exact location.

If the default port 80 is unavailable or needs privileges, set port **8080** in Settings and restart the
server. Allow the selected port through your firewall for other devices to connect.

### Docker Compose

Clone the repository and enter it:

```sh
git clone https://github.com/kollessisopod/online-connect.git
cd online-connect
```

Review the root `.env` file before starting. It is currently tracked in the repository;
[`.env.example`](.env.example) documents the available settings. Change the default passwords and
`JWT_SECRET` before sharing access, and do not commit your private credentials.

```sh
docker compose up --build -d
docker compose ps
```

Once `api` and `client` are healthy, open **http://localhost/**. The first start runs database
migrations and seeds the demo pack and its media.

Choose **Start new host**, give the session a name, and choose a host password (at least 8 characters).
No username is needed. Optionally set a separate player entry password; leave it blank for an open session.
The older environment admin credentials are retained only for the legacy API, not the session login screen.

To use a different Docker port, set `APP_PORT=8080` in `.env`, then open `http://localhost:8080/`.
Stop the stack with `docker compose down`; its named volumes keep your data.

## Set up the screens

Replace `<host>` with the host computer's reachable IP address, including `:8080` if you changed the port.
Use `localhost` only on the host itself.

The home page lists all active sessions. **Join game** opens the player screen, **Watch** opens the
monitor, and **Host login** returns to the password-protected host console. Session-specific links carry
`?session=<id>`; use the links from the home page or host console rather than dropping that query.

| Screen | Address | Where to open it |
| --- | --- | --- |
| **Home** | `http://<host>/` | Create or choose a session |
| **Monitor** | `http://<host>/monitor?session=<id>` | TV, projector, or audience display |
| **Host** | `http://<host>/admin?session=<id>` | The host’s private browser window |
| **Player** | `http://<host>/player?session=<id>` | Each player’s phone or tablet; switches between waiting, wall and buzzer |

Protected sessions require their entry password before players or spectators can see game state.
Each browser remembers a separate player identity for each session. `/button` and `/wall` redirect to
`/player`; they no longer provide a separate way to operate a hosted game’s wall.

Keep the devices on the same Wi-Fi or LAN. For remote play, connect them through a shared VPN and use the
host's VPN address. The desktop control window lists available addresses and builds the links for you.
Click once on the monitor page to enable sound.

## How to play

<img align="right" src="docs/images/phone-buzzer.png" alt="Phone buzzer showing a Missing Vowels clue and confirmation that the player buzzed first" width="195">

1. Create a host session from the home page. In **Game → New game**, choose the **Demo pack** and name two teams.
2. Share **Player link**. Players enter the session password if required, then their name and team.
3. Start **Connections**, confirm the team order, and pick the team's chosen hieroglyph. Reveal clues and judge the answer from the host console.
4. Continue with **Sequences**, then **Connecting Wall**. Choose a wall and assign a connected player from the playing team in **Players**. That player’s `/player` screen becomes the wall; only they can tap its tiles. Start the wall when ready.
5. Optionally choose **Check all buzzers** between questions or rounds. Each player presses once; the host sees confirmations and chooses **Finish check and continue** or **Skip remaining checks**. Start **Missing Vowels** to switch all player screens to buzzers. Show a clue to open the buzzers; the first buzz received by the server locks out the others. Judge the answer and advance.
6. Show **Final scores** to reveal the winner. **End session** disconnects its players and removes it from the home page without affecting other hosts.

The demo pack supports two teams. To play with three or four, choose a pack with four walls: every team
needs a wall of its own. The host can change the suggested team order before each round.

Useful host shortcuts: **R** reveals a clue, **C** marks correct, **X** marks incorrect/pass,
**N** advances, **Space** shows a Missing Vowels clue, and **Z** undoes the last supported action.

<br clear="all">

## Create question packs

Open **Admin → Packs** to create a pack or duplicate the demo pack. Add text clues, upload images or audio,
and include answers and optional notes for the host. The editor reports what is missing before a pack can be played.

A playable pack contains:

- **1–12 Connections questions** and **1–12 Sequences questions**, with distinct hieroglyphs within each round.
- **Four clues per question**; in Sequences, the fourth is the hidden answer tile.
- **Two or four walls**, each containing four groups of four tiles and an explanation for each connection.
- **At least one Missing Vowels category** containing at least one clue.

Use **Export with media (.zip)** to share a complete pack, including its images and audio. **Import…** loads
it into another instance, whether that instance uses Windows, Linux, or Docker. JSON export contains the
questions and media references only, so use ZIP when moving packs between machines.

## Configuration and backups

For Docker, edit `.env`. For the desktop app, use **Settings**.

| Docker setting | Purpose |
| --- | --- |
| `APP_PORT` | Published HTTP port; defaults to `80` |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Host-console login |
| `JWT_SECRET` | Admin session signing secret; generate a value with `openssl rand -base64 32` |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Database credentials and name |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `MINIO_BUCKET` | Media storage credentials and bucket |

### Changing credentials

After editing `.env`, run `docker compose up -d` to apply changes. PostgreSQL sets its password only when
its data volume is first created: changing `POSTGRES_PASSWORD` later also requires changing the database
role's password to match. Changing `JWT_SECRET` invalidates existing admin sessions.

For an internet-facing deployment, use HTTPS through a reverse proxy that supports WebSocket connections.
The application itself serves HTTP.

### Keep your games and packs

- **Desktop:** stop the server, then copy the entire `OnlineConnect-data` folder. Back it up before replacing
  the Windows executable or installing an updated Debian package.
- **Docker:** back up PostgreSQL and the MinIO media volume together. Persistent data is stored in the
  `pgdata` and `miniodata` named volumes. `docker compose down -v` deletes both.
- **Individual packs:** export a ZIP with media from the pack editor. This also moves packs between deployments.

## Development

The project is a TypeScript npm workspace. Use **Node.js 22.12 or newer** and npm.

```sh
npm ci
npm run build
npm test
npm run typecheck
```

The root build compiles the shared package, API, and web client. To build and open the desktop app on a
machine with a graphical display:

```sh
npm run build -w desktop
npm start -w desktop
```

For frontend work, run `npm run dev -w client`; Vite proxies API and Socket.IO requests to a server on
`localhost:3000`. UI fixtures at `/gallery` and `/dev/monitor?fixture=all`, `/dev/wall?fixture=all`,
`/dev/button?fixture=all`, and `/dev/admin?fixture=all` can be used without an API.

Prefer a container-based development workflow? Run the build and tests without installing Node locally:

```sh
scripts/dockernpm.sh "npm ci --no-audit --no-fund && npm run build && npm test && npm run typecheck"
```

### Build desktop packages

From the repository root, with Docker running:

```sh
scripts/dist-win.sh    # desktop/release/OnlineConnect-4.0.0.exe
scripts/dist-deb.sh    # desktop/release/OnlineConnect-4.0.0-amd64.deb
```

Both scripts install dependencies and build the application before packaging. They share cached downloads.
For a native build, run `npm ci`, `npm run build`, and `npm run build -w desktop`, then
`npm run dist:win -w desktop` on Windows or `npm run dist:deb -w desktop` on Linux.

### Tests and architecture

| Area | Location / command |
| --- | --- |
| Game rules, state transitions, shared types | [`packages/shared/`](packages/shared) |
| Fastify API, Socket.IO, persistence, media | [`api/`](api) |
| React screens and pack editor | [`client/`](client) |
| Electron host app | [`desktop/`](desktop) |
| Unit tests | `npm test` |
| Docker stack smoke test | `scripts/smoke.sh` |
| Desktop smoke test | `scripts/desktop-smoke.sh` |
| Browser tests through a complete game | [`scripts/e2e/README.md`](scripts/e2e/README.md) |
| Embedded-server end-to-end tests | `scripts/standalone-e2e.sh` |

The server owns the game state and broadcasts updates to the browser screens. Docker uses PostgreSQL,
MinIO, and nginx; the desktop app uses embedded PGlite, local media files, and the same API serving the built
client. Both deployments use the same game engine and question-pack format.

See the [game and API specification](docs/SPEC.md) and [desktop design notes](docs/DESKTOP.md) for deeper details.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Players cannot connect | Use the host's LAN/VPN address, check that devices share that network, and allow the server port through the firewall. Try `http://<host>/api/health`; it should return `{"ok":true}`. |
| Port 80 is busy or unavailable | Choose `8080` in desktop Settings, or set `APP_PORT=8080` for Docker. Include the port in shared links. |
| No audio | Click or tap the monitor page once to enable browser audio. |
| Wall taps do nothing | The host must press **Start wall** first. Taps stop when time or lives run out. |
| Debian package is “unsupported” | Check that the file exists at the path you passed to `apt`; use the full path if you are in another folder. |
| Docker service fails to start | Run `docker compose ps` and `docker compose logs -f api`. Check credentials if you changed `.env`. |

## Contributing

Bug reports, question packs, documentation improvements, and code contributions are welcome.
[Open an issue](https://github.com/kollessisopod/online-connect/issues) with steps to reproduce a problem,
your deployment type, and relevant logs with credentials removed. For a larger change, describe the idea
in an issue before implementing it.

Keep pull requests focused, run the build, tests, and type checks for code changes, and include screenshots
for UI changes. Use question-pack ZIP exports when sharing playable content, and include only media you
have permission to share.

## Upgrading after the rename

Back up your data before upgrading. The desktop app now uses `OnlineConnect-data` and a new application
ID. Move your existing data folder (including settings, database, and media) to that location before
starting the renamed app. Development and installed builds also use a new application user-data location.

Docker Compose now uses project name `online-connect` and database name `onlineconnect`. Existing
volumes are not migrated automatically: preserve your previous Compose project name with `-p` and your
existing `POSTGRES_DB` value to reuse them, or restore a backup into the new deployment.

Pack exports now use `.online-connect.json` and `.online-connect.zip`. For an existing ZIP bundle, change
`manifest.json`'s `format` value to `online-connect-pack` before importing it; the bundle layout and version
are unchanged. JSON packs can still be imported directly. Repository links assume the GitHub repository
has also been renamed to `online-connect`; changing these files does not rename the hosted repository.

## Project status and licensing

Online Connect is an independent quiz project, not an official BBC product.
Original project code and documentation are available under the [MIT License](LICENSE).
You may use, modify, and redistribute them, including commercially, while retaining the copyright and license notice.
