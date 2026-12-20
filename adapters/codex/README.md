# Leasehold for Codex

> **Give this to your agent**
>
> Set up Leasehold in my user-level Codex configuration. Follow this guide, preserve unrelated settings, and reuse an existing registration. Verify the connection with `held` and tell me what changed. If the client needs a restart or approval, say what remains to verify.

## Check the executable

Run `node --version` and `leasehold --help`. If needed,
[install Leasehold](../README.md#install-once) with Node.js 22.18 or newer
on macOS or Linux. Use the absolute executable path if Codex cannot find
`leasehold` on its PATH.

## Register the server

Check `codex mcp get leasehold` first. If the server is absent, run these commands.

```sh
codex mcp add leasehold -- leasehold mcp
codex mcp get leasehold
```

The CLI stores this registration in `$CODEX_HOME/config.toml`, normally
`~/.codex/config.toml`. For manual setup, merge [config.toml](config.toml)
into that file. Use a single table for this server.

```toml
[mcp_servers.leasehold]
command = "leasehold"
args = ["mcp"]
```

Confirm the command and arguments with `codex mcp get leasehold`.
Start a new Codex session and ask it to call Leasehold’s `held` tool.
If Codex runs in a sandbox, the client needs access to the local socket
and its configured state directory.

[Codex MCP reference](https://developers.openai.com/codex/mcp/)

## Test a lease

With Chrome or Chromium installed, [verify reuse and release](../README.md#verify-a-browser-lease)
in a fresh session. An empty result from `held` before that test is normal.
