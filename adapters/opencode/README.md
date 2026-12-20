# Leasehold for OpenCode

> **Give this to your agent**
>
> Set up Leasehold in the current project’s OpenCode configuration. Follow this guide, preserve unrelated settings, and reuse an existing registration. Verify the connection with `held` and tell me what changed. If the client needs a restart or approval, say what remains to verify.

## Check the executable

Run `node --version` and `leasehold --help`. If needed,
[install Leasehold](../README.md#install-once) with Node.js 22.18 or newer
on macOS or Linux. Use the absolute executable path if OpenCode cannot find
`leasehold` on its PATH.

## Register the server

Use OpenCode 2. From the project root, check the existing `opencode.json`
or `opencode.jsonc`. If the server is absent, run these commands.

```sh
opencode mcp add leasehold -- leasehold mcp
opencode mcp list
```

Alternatively, merge [opencode.json](opencode.json) under `mcp.servers`.
Keep other servers and JSONC comments intact. The local command is the
array `["leasehold", "mcp"]`. Omit `--global` to keep the change in this
project.

Reopen the project, check `opencode mcp list` for a connected server, and
ask OpenCode to call Leasehold’s `held` tool. If discovery is still in
progress, repeat the check against the same running OpenCode server.

[OpenCode MCP reference](https://opencode.ai/docs/mcp-servers/)

## Test a lease

With Chrome or Chromium installed, [verify reuse and release](../README.md#verify-a-browser-lease)
in a fresh session. An empty result from `held` before that test is normal.
