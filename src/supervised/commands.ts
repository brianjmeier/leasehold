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

// A turn runs in the program the host already owns. There is no child to start or recover.
const agentTurns = (host: string): Pool => ({
  ...COMMANDS,
  name: "agents",
  description: "An automatic turn of an agent.",
  driver: "host",
  host,
  maxRunning: 8,
  slots: 256,
  variants: { slot: { ...COMMANDS.variants.slot!, start: [], readyMessage: "The turn can start." } },
})

export const withCommands = (config: Config, host: string): Config => ({
  ...config,
  pools: { ...config.pools, commands: COMMANDS, agents: agentTurns(host) },
})
