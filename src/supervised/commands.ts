import type { Config, Pool } from "../standalone/config.ts"

// A place in line for a command that fills a machine. The command itself is the holder's: what runs here
// only stands for it, so that a slot is granted, waited for, counted and given back as every lease is.
// It is this program's own, since a Mac shows the mark in the environment of no program that came with it.
const WAITS = [process.execPath, "-e", "setInterval(() => {}, 1 << 30)"]

export const COMMANDS: Pool = {
  name: "commands",
  description: "A slot for one heavy command, such as a build or a whole test run.",
  mode: "dedicated",
  maxRunning: 3,
  idleMs: 5 * 60_000,
  idlePolicy: "release",
  contention: null,
  lingerMs: 0,
  maxMemoryMb: null,
  basePort: 0,
  portStride: 1,
  slots: 64,
  defaultVariant: "slot",
  variants: {
    slot: {
      start: WAITS,
      env: {},
      ready: null,
      readyTimeoutMs: 5_000,
      stop: null,
      outputs: {},
      activity: null,
      readyMessage: "It is the turn of your command. Run it now.",
    },
  },
  guard: null,
  sweep: null,
  strays: null,
}

// Only a host that sees each command before it starts can hold one back, so a client on its own is not offered it.
export const withCommands = (config: Config): Config => ({
  ...config,
  pools: { ...config.pools, commands: COMMANDS },
})
