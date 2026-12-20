# Connect an MCP client to Leasehold

> **Give this to your agent**
>
> Set up Leasehold as a local stdio MCP server in this client. Find the existing configuration, preserve other servers, and add `leasehold` only once. Follow the matching guide below. Verify the tools with `held` and tell me which file changed and whether I need to restart.

[Claude Code](claude-code/) · [Codex](codex/) · [OpenCode](opencode/) · [Pi](pi/)

## Install once

Use macOS or Linux with Node.js 22.18 or newer. Check `node --version` and
`leasehold --help` first. If the command is missing, install from a checkout
outside the working project.

```sh
git clone https://github.com/brianjmeier/leasehold.git "$HOME/.local/share/leasehold"
mkdir -p "$HOME/.local/bin"
ln -s "$HOME/.local/share/leasehold/bin/leasehold" "$HOME/.local/bin/leasehold"
"$HOME/.local/bin/leasehold" --help
```

Use an existing checkout if present. If the client cannot find `leasehold`,
use the full path printed by `echo "$HOME/.local/bin/leasehold"` in its command
field. The client also needs `node` on its PATH. No package install or manual
daemon startup is needed.

## Other MCP clients

In the client's local MCP server settings choose **stdio**, name the server
`leasehold`, set the executable to `leasehold`, and add one argument, `mcp`.
For clients that read an `mcpServers` object, merge this entry.

```json
{
  "mcpServers": {
    "leasehold": { "command": "leasehold", "args": ["mcp"] }
  }
}
```

Use the client's own configuration format if its fields differ. Reload or
restart it. With default settings, look for `lease`, `lease_wait`, `held`,
`using`, `keep`, and `release`. The client may prefix their names.

## Verify a browser lease

Start with `held`. Leave existing leases alone. In a fresh session with
Chrome or Chromium installed, give the agent this check.

> Use Leasehold to request `{"pool":"chrome","variant":"headless"}` twice.
> If queued or starting, call `lease_wait` with the lease ID. Verify both
> requests returned the same ID. Release only the test lease and confirm it
> disappeared from `held`. Report the result without printing credentials.

For an existing Tend installation, see the [optional shared-pool adapter](tend/).
