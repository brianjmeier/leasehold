# Leasehold

Leasehold is a **standalone MCP server** that lets coding agents borrow local
browsers, databases, and other long-running processes. Set a limit once for
the whole machine. When every slot is in use, the next agent waits. Asking
again for the same resource returns the agent’s existing lease.

[Try the queue demo](https://leasehold.brianmeier.dev/#demo) · [Get a client configuration](https://leasehold.brianmeier.dev/#quickstart) · [Code map](#code-map)

## Quick start

You need macOS or Linux and Node.js 22.18 or newer. For the built-in
`chrome` pool, install Chrome or Chromium. Leasehold runs directly from
the checkout. The TOML parser for Supabase is included.

### 1. Install the command

```sh
git clone https://github.com/brianjmeier/leasehold.git
cd leasehold
mkdir -p ~/.local/bin
ln -s "$PWD/bin/leasehold" ~/.local/bin/leasehold
```

Make sure your MCP client can find `~/.local/bin` on its `PATH`. You can
also use the absolute path to `bin/leasehold` in place of `leasehold`.

### 2. Connect your agent

Configure your client to launch **`leasehold mcp`** over stdio. Each client
starts its own MCP connection. Leasehold starts a local daemon on demand
and shares its pools across clients.

For Claude Code, add this entry to the project’s `.mcp.json`.

```json
{
  "mcpServers": {
    "leasehold": { "command": "leasehold", "args": ["mcp"] }
  }
}
```

For Codex, run the following command.

```sh
codex mcp add leasehold -- leasehold mcp
```

For Pi, run `pi mcp add leasehold -- leasehold mcp`. For OpenCode 2, merge
[the server entry](adapters/opencode/opencode.json) into `opencode.json`.
Restart your client after editing its configuration.

Each guide includes an agent setup prompt and verification steps.
[Claude Code](adapters/claude-code/) · [Codex](adapters/codex/) ·
[OpenCode](adapters/opencode/) · [Pi](adapters/pi/) · [Other MCP clients](adapters/)

### 3. Borrow a browser

Try this prompt with your agent.

> Use Leasehold to lease a headless Chrome browser. Request it again and
> check that both requests return the same lease ID. Release it, then call
> `held` to confirm it’s gone.

The `lease` tool takes `{"pool":"chrome","variant":"headless"}`. A ready
lease includes `CDP_URL`, which Playwright can use with
`chromium.connectOverCDP(CDP_URL)`. If the lease is queued or starting,
call `lease_wait` with the returned ID.

## How pools work

```text
Claude Code ── leasehold mcp ──┐                      ┌── Chrome
Codex ──────── leasehold mcp ──┼── Leasehold daemon ──┼── Supabase (PostgreSQL)
OpenCode ───── leasehold mcp ──┘                      └── Dev server
```

## Built-in resources

| Request to `lease` | Requirements | Ready outputs |
| --- | --- | --- |
| `{"pool":"chrome","variant":"headless"}` | Chrome or Chromium. Use `headed` for a visible window. | `CDP_URL`, `CDP_WS_ENDPOINT` |
| `{"pool":"supabase","variant":"db"}` | Local Supabase CLI, Docker and a project with `supabase/config.toml` | `DATABASE_URL` |
| `{"pool":"supabase","variant":"auth"}` | Same, with Auth and REST | Also `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` |
| `{"pool":"supabase","variant":"full"}` | Same, including Realtime | Same as `auth` |
| `{"pool":"server","variant":"dev"}` | A trusted development command in the configuration below | `URL` |

### Lease a local Supabase database

Start the MCP client in the project root or set `LEASEHOLD_WORKSPACE` in
the client’s environment. Use disposable data. Each holder gets a private
copy of the Supabase project, its own ports and a verified PostgreSQL login.

> Ask Leasehold for `{"pool":"supabase","variant":"db","waitMs":0}`.
> Call `lease_wait` with the returned ID until ready. Use `DATABASE_URL`
> to verify a migration, then release only that lease. Keep connection
> strings and API keys out of chat and logs.

Each database gets a block of 100 ports between 35000 and 44999. Before a build
starts, Leasehold checks that every port the project asks for is free and keeps
other builds out of the block. A port taken meanwhile moves the lease to the next
block. Ports 45000 to 45099 are held for as long as a build runs, one per block.

Leasehold copies the project into a private work directory before starting
the CLI. An idle stop preserves the volume for the next request. The holder
who asks again gets the same database back as it was, also when the project has
changed since. Every answer about it says so. To build a fresh one from the project as it is
now, release the lease and ask again.
**Release deletes the leased database and its data.** The original project
and its normal Supabase stack are separate.

### Configure a development server or checkout

Set pools in `~/.config/leasehold/config.json` or point `LEASEHOLD_CONFIG`
at a file. This example runs the development command in the requesting
workspace and writes a lease-specific database URL into a checkout file.

```json
{
  "pools": {
    "server": { "command": "npm run dev -- --port {{port}}", "readyPath": "/" },
    "supabase": {
      "maxRunning": 2,
      "checkout": {
        "envFile": ".env.local",
        "env": { "DATABASE_URL": "{dbUrl}" },
        "seed": [],
        "seedNeeds": "db",
        "seedRequires": ""
      }
    }
  }
}
```

Development servers receive `PORT` and `LEASEHOLD_WORKSPACE`. The command
can use `{{port}}` and `{{workdir}}`. Only use settings and workspaces you
trust. The optional `seed` is an argv array, run once per fresh database
with the configured environment values. Supported substitutions are
`{dbUrl}`, `{dbUrl:role}`, `{dbPort}`, `{apiUrl}`, `{anonKey}`, and
`{serviceRoleKey}`.

When tests connect as other roles, or apps read their own env files, name both
in the recipe:

```json
{
  "envFile": ".env.local",
  "env": { "DATABASE_URL": "{dbUrl}", "APP_DATABASE_URL": "{dbUrl:app_user}" },
  "otherEnvFiles": {
    "apps/web/.env.local": { "DATABASE_URL": "{dbUrl:app_user}" }
  }
}
```

`{dbUrl}` logs in as `postgres` and `{dbUrl:app_user}` as `app_user`, a role
your migrations or seed create. Leasehold gives each role a password for that
lease alone, in place of one fixed in a migration, so a URL left over from an
ended lease cannot log in to the next lease on its port. Roles that belong to
Supabase or PostgreSQL keep their own logins. Leasehold takes its lines out of
every file when the lease ends or stops. The seed is given the lines in `env`.

### Other processes and containers

The [example configuration](leasehold.example.json) includes a dedicated
PostgreSQL container and a shared HTTP service. A dedicated pool gives
each holder its own instance. A shared pool keeps one instance of each
variant running for all its holders. The generic process driver supports
an argv or shell command, a readiness check, outputs, and a stop command.

## Use the CLI

You can also borrow resources directly from a shell. This example uses a
named holder so you can release just its leases.

```sh
leasehold pools
leasehold lease chrome headless --holder "quickstart-$$"
leasehold list --holder "quickstart-$$"
leasehold release --holder "quickstart-$$"
```

Use `--env-file .env.local` on a lease request to write connection values
into a file. Leasehold removes the block when the lease ends. Run
`leasehold --help` for more commands.

## MCP tools

| tool | what it does |
| --- | --- |
| `lease` | Ask for a resource (`pool`, optional `variant`, `envFile`, `keep`, `waitMs`). Asking again returns the lease you hold. |
| `lease_wait` | Wait for a queued or starting lease. |
| `held` | Your leases, with connection values and the time left until you are asked whether you still need them. |
| `using` | Say that you still need a lease, also when you were asked for it, or restart a stopped resource. |
| `keep` | Hold a lease without being asked for it, or end that. |
| `release` | Give a lease back, or all of yours. |
| `release_for`, `sweep`, `strays` | With `--admin`, release another holder’s lease. Unrestricted admins can also sweep and inspect possible strays. |

The daemon can send lease changes as MCP log notifications. Optional
[Claude Code hooks](adapters/claude-code/settings.json) and the
[Pi extension](adapters/pi/leasehold.ts) can steer direct launches toward leases.

### MCP server options

| option | default | meaning |
| --- | --- | --- |
| `--pools a,b` / `LEASEHOLD_POOLS` | every pool | Offer only these pools. |
| `--holder` / `LEASEHOLD_HOLDER` | `host:pid:<parent>` | Holder id. |
| `--holder-pid` / `LEASEHOLD_HOLDER_PID` | parent pid | Process whose exit ends the leases. |
| `--wait-ms` / `LEASEHOLD_WAIT_MS` | 60000 | How long `lease` waits for ready. |
| `--prefix` / `LEASEHOLD_TOOL_PREFIX` | none | Prefix for tool names. |
| `--admin` / `LEASEHOLD_ADMIN=1` | off | Add the supervisor tools. |
| `LEASEHOLD_NOTIFY=0` | on | Don't send lease events as MCP log notifications. |
| `LEASEHOLD_INSTRUCTIONS` | generated | Replace the server instructions. |

## Pool configuration

```jsonc
{
  "tickMs": 5000,                  // how often holders, idling, memory and activity are checked
  "sweepEveryMs": 60000,
  "sweepGraceMs": 120000,          // an unowned mark must be seen this long before it is killed
  "builtins": true,                // false drops the built-in chrome pool
  "pools": {
    "NAME": {
      "description": "shown to agents",
      "mode": "dedicated",         // or "shared": one instance per variant for every holder
      "maxRunning": 4,
      "idleMs": 1800000,           // the holder is asked whether it still needs it after this long
      "idlePolicy": "release",     // without an answer. Or "stop": take it down, keep the lease and its workdir
      "lingerMs": 0,               // shared: stay up this long after the last holder leaves
      "maxMemoryMb": null,         // what the whole process group takes, see "Memory caps"
      "basePort": 0,               // 0: any free port; otherwise basePort + slot * portStride
      "portStride": 1,
      "slots": 32,
      "contention": { "askAfterMs": 600000, "answerWithinMs": 600000, "unanswered": "release", "spareMs": 1800000 },  // or false
      "defaultVariant": "first variant",
      "variants": {
        "VARIANT": {
          "start": ["argv", "{port}"],          // or a shell string; runs detached in its own process group
          "env": { "KEY": "{workdir}" },
          "ready": { "http": "http://127.0.0.1:{port}/health" },  // or {"tcp": "127.0.0.1:{port}"} or {"command": "…"}
          "readyTimeoutMs": 60000,
          "stop": "shell run before the process group is killed",
          "activity": { "cdp": "http://127.0.0.1:{port}" },       // or {"command": "…"}: a changed output, or a number > 0, is use
          "outputs": { "URL": "http://127.0.0.1:{port}" },
          "readyMessage": "what the agent reads when it is ready: {URL}, {lease}"
        }
      },
      "guard": { "patterns": ["regex over shell commands"], "say": "what to do instead, {pool}" },
      "sweep": { "list": "prints instance ids", "remove": "removes {instance}" },  // for containers outside the process tree
      "strays": "regex over command lines of processes leasehold did not start"
    }
  }
}
```

Templates accept the following placeholders.
- Always: `{port}`, `{slot}`, `{workdir}`, `{instance}`, `{lease}`, `{pool}`, `{variant}`, `{home}`.
- In `readyMessage`: also each output.
- In `start`: `{chrome}` (the machine's Chrome or Chromium; `LEASEHOLD_CHROME` overrides it).
  Any other `{name}` is filled from `LEASEHOLD_<NAME>`.

### When an unused lease ends

A lease is in use while its holder says so, or a host that knows its holder is at
work. After `idleMs` without a word the holder is asked whether it still needs the
lease. `using` answers, and so do `lease` and `keep`. Without an answer within
`answerWithinMs` the lease is given back: released, or stopped with its data kept.

When the pool is full and another lease waits, a holder is asked sooner, after
`askAfterMs`, one at a time. `contention: false` turns only this off.

Some work answers for a holder:

- **Supabase:** a client with a statement running, also through the REST API once it
  runs for six seconds, or with a transaction open. One that waits, in a
  transaction, for a lock or for its client, counts until it was silent for the
  whole idle limit. A COPY that runs longer than the idle limit can read as silent,
  since it mostly waits for its client: use `keep` for it. The database is asked only once its holder would be.
- **Chrome:** its open pages changed.
- **Other pools:** what the `activity` command says.

The Claude Code hook and the Pi extension say that the agent is at work before
each command. The question itself does not wake a Pi session that rests. Without them, or in one long command, only the work above speaks for
an agent that does not answer. Use `keep` for a lease that nobody speaks for, such
as a database you use by hand.

Time the machine slept, time Leasehold was not running and a clock that jumps do
not count.

### Memory caps

An instance over `maxMemoryMb` is stopped. The cap applies to what its processes
really take from the machine, so the memory a browser's processes share counts
once. `leasehold strays` lists the same measure for each process.

- **Linux** uses the proportional size (`Pss` and `SwapPss` in `smaps_rollup`). A
  process that may not be inspected counts with the memory it wrote itself, less
  what its parent wrote, both in memory and swapped out. That can be too low and
  never counts shared memory.
- **macOS** uses the physical footprint, the figure Activity Monitor shows, read
  at most every 30 seconds.

If nothing can be read, the instance is not stopped for its memory.

## Scope and cleanup

Use one state directory per trusted OS account. The Unix socket and state contain
connection details. Tools enforce holder and pool selection for cooperative clients.
Processes with direct socket access can administer the daemon. Use only trusted
configurations since they run commands as your account. The shell guard is advisory.

The MCP tool accepts absolute paths to .env or .env.* files under its working directory
or `LEASEHOLD_ENV_ROOT`. The CLI resolves relative paths in the calling shell.
Use distinct holder IDs for parallel sessions sharing a parent PID.

The daemon marks process groups with `LEASEHOLD_INSTANCE`. Sweeps only handle
identifiers belonging to this state directory. Some protected macOS executables
hide environment markers. A sweep can miss those after a crash. Check
`leasehold strays` for possible leftovers before manually stopping any processes.

A stopped lease keeps its data for as long as its holder lives, however long it
rests. Its process, or the host that named it, tells when it has ended. A holder
with neither is given a day, or twice the idle limit if that is longer, since
nothing else would ever end its lease. `held` and `leasehold list` show how long a
database has been stopped, what it takes on disk and what will become of it. A
stopped one takes no room in its pool.

Before you go back to an older version of Leasehold, start or release databases that
have been stopped for over a day. The older version releases them, with their data.

Use disposable databases. Adapt the Docker and Supabase examples to an isolated development project before use.

## Embedded TypeScript API

For development, these pure modules are available from a TypeScript checkout.
The MCP server only requires Node.js. It handles the process and filesystem work.

- `leasehold/policy` supplies capacity, slot selection, idle policy, LRU and sweep decisions.
- `leasehold/managed` supplies durable per-owner transitions for requesting a resource,
  checking queue position, escalating contention and retrying removal. The host
  persists the returned records and runs the resource driver.
- `leasehold/chrome` supplies Chrome defaults, browser paths and launch arguments.

## HTTP API (Unix socket)

Every route speaks JSON.
- `GET /health`, `GET /pools`
- `POST /leases`, `GET /leases?holder=&pool=&all=1`
- `GET /leases/:id`, `GET /leases/:id/wait?timeoutMs=`
- `POST /leases/:id/using`, `POST /leases/:id/keep`, `POST /leases/:id/release`
- `POST /holders/:holder/release`, `POST /holders/:holder/using` (the holder is at work)
- `GET /events?since=&holder=&timeoutMs=` (long poll)
- `POST /guard`, `POST /sweep`, `GET /strays`, `POST /shutdown`

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Your client shows no tools | Use the absolute path to `bin/leasehold`, check that the client can run Node.js 22.18 or newer, and restart it. |
| Chrome cannot start | Install Chrome or Chromium, or set `LEASEHOLD_CHROME` to the executable path in the server’s environment. |
| A request stays queued | Run `leasehold pools` and `leasehold list` to check running limits and kept leases. Use `lease_wait` to wait for a slot. |
| A custom pool is missing | Run `leasehold config` to see the parsed configuration. The daemon loads it at startup. Restart the daemon after changes. |
| A local command reports that Tend owns the pools | See [how Leasehold chooses a daemon](docs/tend.md#connect-a-client) to share the existing pools or select an independent installation. |

## Optional integration with Tend

If you already run [Tend](https://github.com/brianjmeier/tend), Leasehold
uses one shared worker for Chrome, Supabase and development servers. Plain `leasehold mcp` detects a
local Tend installation at its default location. Use `leasehold mcp --tend`
to require that connection. See the [Tend integration guide](docs/tend.md)
for setup, ownership rules and Supabase verification.

## Code map

The [CLI](src/cli.ts) connects the MCP server to the local daemon through
[LeaseService](src/contracts/leases.ts). The same interface supports optional
host integrations.

| Directory | Responsibility |
| --- | --- |
| [core](src/core/) | Pure policy, durable record transitions and Chrome launch arguments. Hosts can embed these without Node. |
| [contracts](src/contracts/) | Lease operations and views, plus the versioned [Tend socket protocol](src/contracts/tend.ts) shared with the daemon. |
| [mcp](src/mcp/) | Stdio framing, MCP negotiation, tool schemas, workspace and holder checks. |
| [standalone](src/standalone/) | Configuration, HTTP client, daemon, process runner and the [engine](src/standalone/engine/). |
| [system](src/system/) | Unix socket I/O, process liveness and atomic env file edits shared by both hosts. |
| [drivers](src/drivers/) | Workspace checks, Supabase configuration, migrations, login verification and cleanup. The [process runner](src/standalone/runner.ts) runs Chrome and development servers. |
| [supervised](src/supervised/) | Host-managed stdio transport for the same six MCP tools, engine and drivers. |
| [tend](src/tend/) | One socket session, heartbeats and session-local lease IDs. The host supplies resource state. |

Both transports use the same engine to admit and start local processes. Its state
changes run through [Engine](src/standalone/engine/engine.ts). Port placement,
views, events and orphan sweeps have separate modules. Shutdown waits for
in-flight work before unlocking state. [Boundary tests](test/architecture.test.ts)
keep the MCP transports and drivers separate from the portable policy modules.

The [website](site/) is independent of the runtime. Serve that directory
with any static HTTP server to preview the demo and configuration picker.
The demo simulates the queue in the browser and never connects to a daemon.

## Development

```sh
npm ci && npm run check   # type checks, unit tests and MCP integration tests
```

The end-to-end tests start a real daemon, real processes, the MCP server over stdio, and a
real Chrome when the machine has one. Run `node tooling/verify-real.ts` with
Chrome, Docker, the Supabase CLI and `psql` installed to test a development
server, Chrome, SQL, Auth, REST and database recovery in a temporary project.
