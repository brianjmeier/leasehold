import { request } from "node:http"

export class DaemonError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const once = <T>(
  socket: string,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
  token?: string,
): Promise<T> =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = request(
      {
        socketPath: socket,
        method,
        path,
        headers: {
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            return reject(new DaemonError(res.statusCode ?? 0, text))
          }
          if ((res.statusCode ?? 500) >= 400)
            reject(new DaemonError(res.statusCode ?? 500, (parsed as { error?: string }).error ?? text))
          else resolve(parsed as T)
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error(`leasehold did not answer ${method} ${path} within ${timeoutMs} ms`)))
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
