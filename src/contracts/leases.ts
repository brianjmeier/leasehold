export type Holder = { readonly id: string; readonly pid: number | null; readonly label: string | null }

// stopped: idle under idlePolicy "stop": nothing runs, but the lease and its workdir stay.
export type LeaseState = "queued" | "starting" | "ready" | "stopped" | "released" | "failed"

// A holder is asked whether it still needs its lease: for the lease that waits for the room, or
// for nobody (null) because nothing was heard of it for the idle limit.
export type Asked = { readonly at: number; readonly for: string | null }

export type EventKind =
  | "queued"
  | "starting"
  | "ready"
  | "failed"
  | "stopped"
  | "released"
  | "reaped"
  | "killed"
  | "asked"

export type LeaseEvent = {
  readonly pool: string
  readonly seq: number
  readonly at: number
  readonly lease: string
  readonly holder: string
  readonly kind: EventKind
  readonly message: string
}

// Supplied by the launching client, never accepted as agent tool arguments.
export type Launch = {
  readonly workspace: string
  readonly executable?: string
  readonly checkout?: unknown
  readonly command?: string
  readonly readyPath?: string
  readonly label?: string
  // The most one of these may take. A browser or server that takes more memory is stopped. Docker keeps a database to both.
  readonly memoryMb?: number
  readonly cores?: number
  readonly idleMs?: number
  readonly digest?: string
  // Why the project cannot be read as it is now, in place of its digest.
  readonly problem?: string
}
export type LeaseAsk = {
  readonly launch?: Launch
  readonly pool: string
  readonly variant?: string | null
  readonly holder: Holder
  readonly envFile?: string | null
  readonly keep?: boolean
}

// Said with every answer about such a database, so that nobody works on an old schema unaware.
export const projectChangedWords = (lease: string): string =>
  "Your project changed since this database was made. It is as it was, without the newer migrations, seeds and " +
  `settings. Apply them to it yourself, or release lease ${lease} and ask again for a fresh one: releasing it ` +
  "deletes this database and its data."

export type LeaseView = {
  // What the machine has too little of, where that alone holds it back and not its own pool.
  readonly lacks?: "processor" | "memory"
  // The database was made from the project as it was before, and does not have what changed since.
  readonly projectChanged?: true
  // How long a stopped lease has been stopped, and what its data takes on disk where that is known.
  readonly stoppedForMs?: number
  readonly diskMb?: number
  readonly checkout?: {
    readonly envFile: string | null
    readonly otherEnvFiles?: readonly string[]
    readonly seeded: readonly string[] | null
  }
  readonly label?: string
  readonly profileDir?: string
  readonly id: string
  readonly pool: string
  readonly variant: string
  readonly state: LeaseState
  readonly holder: Holder
  readonly reason: string | null
  readonly outputs: Readonly<Record<string, string>> | null
  readonly port: number | null
  readonly envFile: string | null
  readonly keep: boolean
  readonly position: number | null
  readonly idleLeftMs: number | null
  readonly asked: Asked | null
  readonly message: string
}

export type PoolView = {
  readonly name: string
  readonly description: string
  readonly mode: string
  readonly idlePolicy: string
  readonly variants: readonly string[]
  readonly defaultVariant: string
  readonly running: number
  readonly maxRunning: number
  readonly waiting: number
  readonly idleMs: number
}

// Only the fields needed to describe tools are common to every host.
export type PoolInfo = Pick<PoolView, "name" | "description" | "variants" | "defaultVariant">
export type Events = { readonly seq: number; readonly events: readonly LeaseEvent[] }
export type Stray = {
  readonly pid: number
  readonly pgid: number
  // Null when this account may not read it.
  readonly memoryMb: number | null
  readonly command: string
}
export type Supervisor = {
  sweep(): Promise<{ swept: readonly string[] }>
  strays(pool?: string): Promise<readonly Stray[]>
}

export interface LeaseService {
  pools(): Promise<readonly PoolInfo[]>
  ask(input: LeaseAsk): Promise<LeaseView>
  list(holder?: string): Promise<readonly LeaseView[]>
  get(id: string): Promise<LeaseView>
  // The lease as it was last known, to see whose it is. Unlike get, it checks and reads nothing.
  known?(id: string): Promise<LeaseView>
  wait(id: string, timeoutMs: number): Promise<LeaseView>
  using(id: string): Promise<LeaseView>
  keep(id: string, kept: boolean): Promise<LeaseView>
  release(id: string, reason: string): Promise<LeaseView>
  events?(since: number, holder: string, timeoutMs: number): Promise<Events>
  readonly supervisor?: Supervisor
}
