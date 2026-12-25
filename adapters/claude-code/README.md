# Leasehold for Claude Code

> **Give this to your agent**
>
> Set up Leasehold in the current project’s `.mcp.json`. Follow this guide, preserve unrelated settings, and reuse an existing registration. Verify the connection with `held` and tell me what changed. If the client needs a restart or approval, say what remains to verify.

## Check the executable

Run `node --version` and `leasehold --help`. If needed,
[install Leasehold](../README.md#install-once) with Node.js 22.18 or newer
on macOS or Linux. Use the absolute executable path if Claude Code cannot find
`leasehold` on its PATH.

## Register the server

Run this from the project root if the `leasehold` entry is absent.

```sh
claude mcp add --scope project --transport stdio leasehold -- leasehold mcp
claude mcp get leasehold
```

Alternatively, merge [mcp.json](mcp.json) into `.mcp.json` under
`mcpServers`. Use a laptop-specific absolute path only in a private
configuration. For a private registration in this project, use
`--scope local` instead of `--scope project`.

Restart Claude Code, review any project server approval prompt, and open
`/mcp` to check the connection. Ask Claude to call Leasehold’s `held` tool.

## Optional shell guard

Merge the hook arrays in [settings.json](settings.json) into
`.claude/settings.local.json` if you want Claude Code to check direct
launches, tell Leasehold before each command that it is at work, and release
its leases on session end. Keep existing hooks and
avoid duplicate entries. The six MCP tools work without hooks.

[Claude Code MCP reference](https://code.claude.com/docs/en/mcp)

## Test a lease

With Chrome or Chromium installed, [verify reuse and release](../README.md#verify-a-browser-lease)
in a fresh session. An empty result from `held` before that test is normal.
