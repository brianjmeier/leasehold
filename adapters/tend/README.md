# Share Leasehold pools with Tend

> **Give this to your agent**
>
> Connect this MCP client to the running Tend daemon. Reuse the existing Leasehold entry, require Tend with `--tend`, and check `held`. Preserve all unrelated servers and never copy a Tendy token into the project.

1. [Install Leasehold](../README.md#install-once) and start a
   [compatible Tend build](https://github.com/brianjmeier/tend/pull/152).
2. Follow the [guide for your client](../README.md) using `leasehold mcp --tend`
   in place of `leasehold mcp`. For Claude Code or Pi use [mcp.json](mcp.json).
   For OpenCode 2 use [opencode.json](opencode.json). For Codex use
   `args = ["mcp", "--tend"]` in the existing server table.
3. Restart the client and ask it to call `held`. An independent client starts
   with no leases. A client attached to a Tendy can see that Tendy’s leases.
   Do not release a pre-existing lease as part of setup.

The bridge exits if Tend is unavailable. See the [integration guide](../../docs/tend.md)
for custom socket paths, session ownership and Supabase checks.
