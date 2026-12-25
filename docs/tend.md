# Share resource pools with Tend

[Leasehold](../README.md) runs independently. With Tend running, its daemon
supervises one Leasehold Node worker over stdio. Tend calls the same MCP tools
as any other client. Leasehold runs the Chrome, Supabase and development
server drivers, shares the queues and owns the private resource state.

Tend supplies the authenticated owner, workspace and trusted project settings.
A guest never inherits another agent’s seed or development command.
The worker listens on no additional socket and exits when Tend closes stdin.

## Connect a client

Start a [compatible Tend build](https://github.com/brianjmeier/tend/pull/152).
Add this server to the project where you plan to use it.

```json
{
  "mcpServers": {
    "leasehold": { "command": "leasehold", "args": ["mcp", "--tend"] }
  }
}
```

- **Claude Code** can use [this project configuration](../adapters/tend/mcp.json) in `.mcp.json`.
- **OpenCode** can merge [this server](../adapters/tend/opencode.json) into its configuration. Run `opencode mcp list` to verify the connection.
- **Pi** can use the same command and arguments in its MCP adapter.
- **Codex** can register the bridge with `codex mcp add leasehold -- leasehold mcp --tend`.

Use `leasehold mcp --tend` to require a running Tend daemon. If it is
unavailable, the bridge exits. Plain `leasehold mcp` also detects Tend when
its socket or Leasehold credential exists at the default location. This
keeps clients from starting a second daemon for the same pools.

To run an independent Leasehold installation on the same machine, set
`LEASEHOLD_HOME` in both the shell and the MCP client, for example
`$HOME/.local/state/leasehold`. An explicit `LEASEHOLD_CONFIG` or
`LEASEHOLD_SOCKET` also selects independent operation. Leave `--tend`,
`LEASEHOLD_TEND_SOCKET` and `TEND_TENDY_TOKEN` unset for that installation.

For a custom Tend installation set `LEASEHOLD_TEND_SOCKET` to the absolute path
of its `daemon.sock`. For Supabase, launch from the project root or set
`LEASEHOLD_WORKSPACE` to the directory containing `supabase/config.toml`.
Docker and the Supabase CLI must be available on the machine running Leasehold.

```text
Tendy ──────────────────────────────────┐
OpenCode ── leasehold mcp --tend ───────┼── Tend ── Leasehold worker ── browser pool
Another client ── leasehold mcp --tend ─┘                          └── Supabase pool
```

## Ownership and cleanup

An independent client gets a private holder for the lifetime of its MCP
connection. Repeating a request reuses that holder's lease. Separate holders
keep their own browser profiles and database logins, even in the same folder.

A client launched with a valid Tendy credential uses that Tendy's existing
permissions, worktree and live leases. Disconnecting this client leaves the
Tendy's resources running. **Explicitly releasing a lease also releases it
for the Tendy.** Never copy a Tendy token into project configuration.

Leases end by one rule, [when nobody says that they are needed](../README.md#when-an-unused-lease-ends).
Exactly one side says it for each holder:

- **A Tendy's leases:** Tend, each time it calls `using` for them. How long that
  goes on, and what counts as rest, is Tend's to decide.
- **An independent client's leases:** the bridge, after the Claude Code hook or the
  Pi extension told it that the agent is at work. Without one of them, a client
  that does not call `using` is not heard, and only work in the resource itself
  speaks for it. Tend does not pass the question on, so such a client is not asked
  before its lease ends. A database that was stopped keeps its data and comes back
  with `lease`.

A stopped database keeps its data until its holder ends or releases it. Tend
releases what an ended Tendy held. A Tendy that Tend has not named for thirty days
is forgotten and its stopped databases are deleted. Only days on which Tend runs
count, so a machine that is off forgets nobody.

If you remove Tend for good, nothing runs that could delete them. Release them
yourself with its state folder, which is `leasehold` in Tend's data folder:

```sh
LEASEHOLD_HOME="$TEND_DATA/leasehold" leasehold list
LEASEHOLD_HOME="$TEND_DATA/leasehold" leasehold release LEASE
```

Use `held` and `lease_wait` to poll for changes. The bridge omits standalone
administrator tools, notifications and idle countdowns.

## Verify with a browser

1. Ask your agent to call `lease` with `{"pool":"chrome","variant":"headless"}`.
2. Connect Playwright using `chromium.connectOverCDP(CDP_URL)`. Ask again in
   the same session and check that the CDP endpoint stays the same.
3. Call `release` with the returned lease ID. Use `held` to check what remains.

## Verify with Supabase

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
It sends MCP messages to `/v1/mcp` on Tend’s Unix socket. Use the same version
of Leasehold as your Tend build. The private worker exits when Tend closes
the pipe. The worker exposes the same six tools. Do not register
`--supervised` as an agent server.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The bridge cannot open a session | Start the matching Tend build under the same OS account and verify the socket path. Restart the MCP client after a daemon restart. |
| A request stays queued | Check running and kept leases in Tend. Release a slot or wait for an idle one to be reclaimed. |
| The database cannot start | Verify the workspace contains the Supabase configuration and Docker is running. Check the first failed migration. |
| The MCP client shows no tools | Use the absolute executable path and check the Tendy role has the pool's lease and held tools. |
