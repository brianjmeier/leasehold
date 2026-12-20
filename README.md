# Leasehold

[Try the queue demo](https://leasehold.brianmeier.dev/#demo) · [Configure your MCP client](https://leasehold.brianmeier.dev/#quickstart) · [Code map](#code-map)

Leasehold lets coding agents borrow a browser or database through MCP. It
returns connection details, queues requests when a pool fills up, and cleans
up resources when clients leave. **If you run Tend, its daemon can manage
the same pools for all your MCP clients.**

## Quick start

Install on macOS or Linux with Node 22.18 or newer. The runtime uses only
Node built-ins. You can start it directly from a checkout.

```sh
git clone https://github.com/brianjmeier/leasehold.git
cd leasehold
./bin/leasehold --help
```

Use the absolute path to `bin/leasehold` in your MCP client. To use the shorter
commands below, link the executable into a directory on your PATH.

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/bin/leasehold" ~/.local/bin/leasehold
```

| Who manages the resources? | MCP server command | What starts? |
| --- | --- | --- |
| [Tend](https://github.com/brianjmeier/tend) | `leasehold mcp --tend` | A stdio bridge to the running Tend daemon |
| Leasehold by itself | `leasehold mcp` | A stdio bridge and, on first use, a local daemon when Tend is absent |

Choose `--tend` to require Tend. If the daemon is unavailable, the bridge exits
with an error. It never starts a replacement. Plain `mcp` also detects Tend at
its default location unless you select a separate Leasehold home, socket or
configuration.

## Share Tend's pools

Start a [compatible Tend build](https://github.com/brianjmeier/tend/pull/152).
Add this server to the project where you plan to use it.

```json
{
  "mcpServers": {
    "leasehold": { "command": "leasehold", "args": ["mcp", "--tend"] }
  }
}
```

- **Claude Code** can use [this project configuration](adapters/tend/mcp.json) in `.mcp.json`.
- **OpenCode** can merge [this server](adapters/tend/opencode.json) into its configuration. Run `opencode mcp list` to verify the connection.
- **Pi** can use the same command and arguments in its MCP adapter.
- **Codex** can register the bridge with `codex mcp add leasehold -- leasehold mcp --tend`.

For a custom Tend installation set `LEASEHOLD_TEND_SOCKET` to the absolute path
of its `daemon.sock`. For Supabase, launch from the project root or set
`LEASEHOLD_WORKSPACE` to the directory containing `supabase/config.toml`.
Tend needs Docker and the Supabase CLI on its machine.

```text
Tendy ──────────────────────────────────┐
OpenCode ── leasehold mcp --tend ───────┼── Tend daemon ── browser pool
Another client ── leasehold mcp --tend ─┘              └── Supabase pool
```

The same queue, running limits and port reservations apply to every client.
An independent client gets a private holder for the lifetime of its MCP
connection. Repeating a request reuses that holder's lease. Separate holders
keep their own browser profiles and database logins, even in the same folder.

A client launched with a valid Tendy credential uses that Tendy's existing
permissions, worktree and live leases. Disconnecting this client leaves the
Tendy's resources running. **Explicitly releasing a lease also releases it
for the Tendy.** Never copy a Tendy token into project configuration.

### Verify with a browser

1. Ask your agent to call `lease` with `{"pool":"chrome","variant":"headless"}`.
2. Connect Playwright using `chromium.connectOverCDP(CDP_URL)`. Ask again in
   the same session and check that the CDP endpoint stays the same.
3. Call `release` with the returned lease ID. Use `held` to check what remains.

### Verify with Supabase

Use a disposable project with a migration. Call `lease` with
`{"pool":"supabase","variant":"db","waitMs":0}`. Then call `lease_wait`
with the returned lease ID while the stack starts.

| Variant | Services | Outputs |
| --- | --- | --- |
| `db` | PostgreSQL | `DATABASE_URL` |
| `auth` | PostgreSQL, Auth and REST | Also `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` |
| `full` | The auth stack plus Realtime | Same as `auth` |

Run a query using the returned URL. Keep credentials out of logs and version
control. **Release deletes the dedicated database and its data.** An independent
MCP disconnect triggers cleanup. After a crash the session expires in 45 seconds.
The bridge uses a dedicated local credential and needs no app credential.

## Run without Tend

Leasehold can also manage arbitrary long-running processes on its own. Chrome
is built in. To select a separate installation even on a machine with Tend,
set `LEASEHOLD_HOME` consistently in your shell and MCP client.

```sh
export LEASEHOLD_HOME="$HOME/.local/state/leasehold"
leasehold pools
leasehold lease chrome --env-file .env.local
leasehold list
```

Use the [Claude Code](adapters/claude-code/mcp.json) or
[OpenCode](adapters/opencode/opencode.json) configuration. Optional
[Claude hooks](adapters/claude-code/settings.json) and the
[Pi extension](adapters/pi/leasehold.ts) steer direct launches toward leases.
The standalone daemon can post lease changes to clients that display notifications.

Set pools in `~/.config/leasehold/config.json` or point `LEASEHOLD_CONFIG` to
a file. [The example](leasehold.example.json) includes a dedicated PostgreSQL
database and a shared Supabase service stack. In a shared pool, all holders
of a variant connect to one instance until the last holder releases it.
In a dedicated pool, each holder gets its own instance.

## MCP tools

| tool | what it does |
| --- | --- |
| `lease` | Ask for a resource (`pool`, optional `variant`, `envFile`, `keep`, `waitMs`). Asking again returns the lease you hold. |
| `lease_wait` | Wait for a queued or starting lease. |
| `held` | Your leases, with connection values and time left before idle reclaim. |
| `using` | Still using it: counts as use, answers a give-back request, and restarts a stopped lease. |
| `keep` | Exempt a lease from idle reclaim, or end the exemption. |
| `release` | Give a lease back, or all of yours. |
| `release_for`, `sweep`, `strays` | With `--admin`, release another holder’s lease. Unrestricted admins can also sweep and inspect possible strays. |

In Tend mode, use `held` and `lease_wait` to poll for changes. The bridge omits
administrator tools, notifications and idle countdowns. The remaining
configuration and HTTP reference describe the standalone daemon.

These MCP server options can be given as flags or environment variables:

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

## Standalone configuration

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
      "idleMs": 1800000,
      "idlePolicy": "release",     // or "stop": take it down, keep the lease and its workdir
      "lingerMs": 0,               // shared: stay up this long after the last holder leaves
      "maxMemoryMb": null,         // RSS of the whole process group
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

The placeholders available in templates are:
- Always: `{port}`, `{slot}`, `{workdir}`, `{instance}`, `{lease}`, `{pool}`, `{variant}`, `{home}`.
- In `readyMessage`: also each output.
- In `start`: `{chrome}` (the machine's Chrome or Chromium; `LEASEHOLD_CHROME` overrides it).
  Any other `{name}` is filled from `LEASEHOLD_<NAME>`.

## Scope and cleanup

Use one state directory per trusted OS account. The Unix socket and state contain
connection details. Tools enforce holder and pool selection for cooperative clients.
Processes with direct socket access can administer the daemon. Use only trusted
configs since they run commands as your account. The shell guard is advisory.

The MCP tool accepts absolute paths to .env or .env.* files under its working directory
or `LEASEHOLD_ENV_ROOT`. The CLI resolves relative paths in the calling shell.
Use distinct holder IDs for parallel sessions sharing a parent PID.

The daemon marks process groups with `LEASEHOLD_INSTANCE`. Sweeps only handle
identifiers belonging to this state directory. Some protected macOS executables
hide environment markers. A sweep can miss those after a crash. Check
`leasehold strays` for possible leftovers before manually stopping any processes.

A stopped dedicated lease keeps its data until release, holder exit or expiry after
the greater of 24 hours and twice the idle limit. Use disposable databases. Adapt
the Docker and Supabase examples to an isolated development project before use.

## Embedded TypeScript API

A host with its own store can import the following modules using a TypeScript
bundler such as Bun. These imports have no process or filesystem side effects.

- `leasehold/policy` supplies capacity, slot selection, idle policy, LRU and sweep decisions.
- `leasehold/managed` supplies durable per-owner transitions for requesting a resource,
  checking queue position, escalating contention and retrying removal. The host
  persists the returned records and runs the resource driver.
- `leasehold/chrome` supplies Chrome defaults, browser paths and launch arguments.

Tend uses this embedded API for browser and database leases. Its existing store,
permissions and toolkit drivers remain in charge. The `--tend` bridge uses the
local `/v1/leasehold` endpoint on Tend’s Unix socket.

## HTTP API (unix socket)

Every route speaks JSON.
- `GET /health`, `GET /pools`
- `POST /leases`, `GET /leases?holder=&pool=&all=1`
- `GET /leases/:id`, `GET /leases/:id/wait?timeoutMs=`
- `POST /leases/:id/using`, `POST /leases/:id/keep`, `POST /leases/:id/release`
- `POST /holders/:holder/release`
- `GET /events?since=&holder=&timeoutMs=` (long poll)
- `POST /guard`, `POST /sweep`, `GET /strays`, `POST /shutdown`

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The bridge cannot open a session | Start the matching Tend build under the same OS account and verify the socket path. Restart the MCP client after a daemon restart. |
| A request stays queued | Check running and kept leases in Tend. Release a slot or wait for an idle one to be reclaimed. |
| The database cannot start | Verify the workspace contains the Supabase configuration and Docker is running. Check the first failed migration. |
| The MCP client shows no tools | Use the absolute executable path and check the Tendy role has the pool's lease and held tools. |

## Code map

The [CLI](src/cli.ts) selects a host once. Both hosts implement
[LeaseService](src/contracts/leases.ts), so a new MCP tool can call the
same operation in either mode.

| Directory | Responsibility |
| --- | --- |
| [core](src/core/) | Pure policy, durable record transitions and Chrome launch arguments. Hosts can embed these without Node. |
| [contracts](src/contracts/) | Lease operations and views, plus the versioned [Tend socket protocol](src/contracts/tend.ts) shared with the daemon. |
| [mcp](src/mcp/) | Stdio framing, MCP negotiation, tool schemas, workspace and holder checks. |
| [tend](src/tend/) | One socket session, heartbeats and session-local lease IDs. The host supplies resource state. |
| [standalone](src/standalone/) | Configuration, HTTP client, daemon, process runner and the [engine](src/standalone/engine/). |
| [system](src/system/) | Unix socket I/O, process liveness and atomic env file edits shared by both hosts. |

Only the standalone engine admits and starts local processes. Its state
changes run through [Engine](src/standalone/engine/engine.ts). Port placement,
views, events and orphan sweeps have separate modules. Shutdown waits for
in-flight work before unlocking state. [Boundary tests](test/architecture.test.ts)
check that the two hosts cannot import each other or leak runtime dependencies
into embedded code.

The [website](site/) is independent of the runtime. Serve that directory
with any static HTTP server to preview the demo and configuration picker.
The demo simulates the queue in the browser and never connects to a daemon.

## Development

```sh
npm ci && npm run check   # type checks, unit tests and MCP integration tests
```

The end-to-end tests start a real daemon, real processes, the MCP server over stdio, and a
real Chrome when the machine has one.
