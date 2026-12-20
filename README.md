# leasehold

Lease machine resources (browsers, databases, any long-running process) to coding agents,
and take them back when the agent stops using them.

Each agent talks to a local MCP server over stdio. A daemon owns the processes and
limits how many run at once. Configure a pool once and use it from different clients.

- **Steer agents toward leases.** Optional command hooks flag patterns such as `chromium --headless`,
  `supabase start` or `bun run db …`, and tell the agent which tool to use instead.
- **Asking is async.** The answer comes at once: queued, starting or ready. The agent is told
  when the resource is ready, and gets its connection values. On request they are also written
  into an env file, between markers that are removed when the lease ends.
- **Automatic cleanup.**
  - A lease ends when its holder process exits.
  - A lease ends after its idle limit, when nothing used it. Activity probes count as use,
    for example CDP targets changing or a database having clients.
  - An instance over its memory cap is killed, and its holder is told why.
  - Processes carrying a leasehold mark that no lease owns are swept, including ones left
    behind by a crashed daemon.
- **Room is shared fairly.** Each pool has a maximum number of running instances and a FIFO
  queue. When the pool is full and someone waits, the least recently used holder is asked
  whether it still needs its instance. If it doesn't answer in time, it is released (or
  spared, if configured).
- **Data survives idling when you want it to.** `idlePolicy: "stop"` takes the instance down
  but keeps the lease and its workdir. The next `using` brings it back with the same data.
- **Share what can be shared.** In a `shared` pool, one instance serves every holder and stops
  when the last one lets go. A `dedicated` pool gives each holder its own instance. So the
  expensive parts of a stack can be shared, and only what each agent asks for is duplicated.

Use the MCP server, CLI, or local
HTTP API. Add new resource kinds through configuration.

## How it fits together

```
agent ──stdio── leasehold mcp ─┐
agent ──stdio── leasehold mcp ─┼─unix socket── leasehold daemon ── pools ── processes / containers
hook  ──────── leasehold guard │                (one per machine,
script ─────── leasehold lease ┘                 state on disk)
```

Each agent runs its own `leasehold mcp` over stdio. They all talk to one daemon per machine,
which starts on demand. The daemon keeps its state in `~/.local/state/leasehold/state.json`.
After a restart it re-adopts what still runs and kills what was half-started.

A lease's **holder** is the process that started the MCP server, which is the agent itself.
So when the agent exits, its leases end. Set `LEASEHOLD_HOLDER` / `LEASEHOLD_HOLDER_PID`
when something else should be the holder, such as a supervisor that runs many agents.

## Install

Use Node 22.18 or later on macOS or Linux. Run the CLI from a checkout so Node can load
the TypeScript sources directly. The runtime uses only Node built-ins.

```sh
git clone https://github.com/brianjmeier/leasehold.git
cd leasehold
mkdir -p ~/.local/bin
ln -s "$PWD/bin/leasehold" ~/.local/bin/leasehold
leasehold pools          # starts the daemon; a chrome pool is built in
```

Your pools go in `~/.config/leasehold/config.json` (or `$LEASEHOLD_CONFIG`). See
[`leasehold.example.json`](leasehold.example.json) for Chrome, a dedicated Postgres per
agent, and a shared Supabase service stack.

### OpenCode

Merge [the OpenCode configuration](adapters/opencode/opencode.json) into your project
configuration. Set the command to the absolute path of `bin/leasehold` if it is outside
your PATH. Run `opencode mcp list` to check the connection.

### Claude Code

- MCP server: [`adapters/claude-code/mcp.json`](adapters/claude-code/mcp.json) goes in `.mcp.json`
  or `~/.claude.json`.
- Guard and session end: [`adapters/claude-code/settings.json`](adapters/claude-code/settings.json)
  goes in `settings.json`. Its PreToolUse hook denies a guarded command and gives the
  steering text as the reason.

Claude Code doesn't show MCP log notifications to the model. So `lease` waits for ready
(60 s by default, `waitMs` per call), and the agent finds out about a reclaimed lease from
the next `held`, or when its connection fails.

### pi

- MCP tools: add `"leasehold": { "command": "leasehold", "args": ["mcp"] }` to pi-mcp-adapter's servers.
- Guard and notices: link [`adapters/pi/leasehold.ts`](adapters/pi/leasehold.ts) into
  `~/.pi/agent/extensions/`. It blocks guarded bash commands, and it delivers lease events
  (ready, reclaimed, asked to give one back) as follow-up messages.

### Anything else

- `leasehold lease chrome --env-file .env.local` waits, prints the connection values, and
  exits 0 when ready, 3 when still queued or starting, and 1 when it failed.
- `leasehold guard --command "…"` exits 2 with the reason on stderr.
- `leasehold events --follow --holder ID` streams one holder's events.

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

The server's `instructions`, the tool descriptions and the `pool` enum are generated from the config.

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

## Config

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
permissions and toolkit drivers remain in charge. Embedded capacity is local to
the host. To share the same live instances with other MCP clients use the daemon.

## HTTP API (unix socket)

Every route speaks JSON.
- `GET /health`, `GET /pools`
- `POST /leases`, `GET /leases?holder=&pool=&all=1`
- `GET /leases/:id`, `GET /leases/:id/wait?timeoutMs=`
- `POST /leases/:id/using`, `POST /leases/:id/keep`, `POST /leases/:id/release`
- `POST /holders/:holder/release`
- `GET /events?since=&holder=&timeoutMs=` (long poll)
- `POST /guard`, `POST /sweep`, `GET /strays`, `POST /shutdown`

## Development

```sh
npm ci && npm run check   # type checks, unit tests and MCP integration tests
```

The end-to-end tests start a real daemon, real processes, the MCP server over stdio, and a
real Chrome when the machine has one.
