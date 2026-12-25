# Leasehold for Pi

> **Give this to your agent**
>
> Set up Leasehold in my user-level Pi MCP configuration. Follow this guide, preserve unrelated settings, and reuse an existing registration. Verify the connection with `held` and tell me what changed. If the client needs a restart or approval, say what remains to verify.

## Check the executable

Run `node --version` and `leasehold --help`. If needed,
[install Leasehold](../README.md#install-once) with Node.js 22.18 or newer
on macOS or Linux. Use the absolute executable path if Pi cannot find
`leasehold` on its PATH.

## Register the server

Use a Pi version with `pi mcp` support. Check `pi mcp --help` and the
existing `~/.pi/agent/mcp.json` first. If the server is absent, run these commands.

```sh
pi mcp add leasehold -- leasehold mcp
pi mcp list
```

Alternatively, merge [mcp.json](mcp.json) into `~/.pi/agent/mcp.json`.
For a trusted project only, use `pi mcp add --local leasehold -- leasehold mcp`
from its root. This writes `.pi/mcp.json`. Use one registration per scope.

Run `/reload` in Pi, inspect `/mcp`, and ask Pi to call Leasehold’s `held`
tool. On older versions with [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter),
merge the same entry into the adapter’s project `.mcp.json` instead.

## Optional Pi extension

Pi’s native MCP support supplies the tools. [leasehold.ts](leasehold.ts)
adds a shell guard, tells Leasehold that the agent is at work and follows
standalone lease events. To try it for one
session, run this from the Leasehold checkout.

```sh
pi -e "$PWD/adapters/pi/leasehold.ts"
```

[Pi MCP reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)

## Test a lease

With Chrome or Chromium installed, [verify reuse and release](../README.md#verify-a-browser-lease)
in a fresh session. An empty result from `held` before that test is normal.
