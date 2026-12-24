import { createHmac } from "node:crypto"

export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && !!x && !Array.isArray(x)
export const NEEDS = ["db", "auth", "full"] as const

export type Needs = (typeof NEEDS)[number]

export type Connect =
  | { readonly needs: "db"; readonly dbUrl: string }
  | {
      readonly needs: "auth" | "full"
      readonly dbUrl: string
      readonly apiUrl: string
      readonly anonKey: string
      readonly serviceRoleKey: string
    }

// Another role's login on the lease. Its password comes from the lease's own, so no login outlives its lease.
export const loginAs = (dbUrl: string, role: string): string => {
  const url = new URL(dbUrl)
  url.password = createHmac("sha256", url.password).update(role).digest("hex")
  url.username = role
  return url.href
}
