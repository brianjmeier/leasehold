import assert from "node:assert/strict"
import { createServer, type AddressInfo } from "node:net"
import { test } from "node:test"
import { lsofHolder, ssHolder, systemPorts } from "../src/system/ports.ts"

const listening = (host: string): Promise<{ port: number; close: () => Promise<void> }> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, host, () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((closed) => server.close(() => closed())),
      }),
    )
  })

test("a port is free only when no local address of it is taken", async () => {
  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    const { port, close } = await listening(host)
    assert.equal(await systemPorts.portFree(port), false, host)
    await close()
    assert.equal(await systemPorts.portFree(port), true, host)
  }
})

test("a held port is refused to the next one who asks, until it is let go", async () => {
  const { port, close } = await listening("127.0.0.1")
  await close()
  const letGo = await systemPorts.holdPort(port)
  assert.ok(letGo)
  assert.equal(await systemPorts.holdPort(port), null)
  await letGo()
  await (await systemPorts.holdPort(port))!()
})

test("the program on a port is named, not one that is connected to it", () => {
  const lsof = "p70\nccurl\nf5\nn127.0.0.1:51000->127.0.0.1:35211\np71\ncnode\nf20\nn127.0.0.1:35211\n"
  assert.equal(lsofHolder(lsof, 35211), "node (pid 71)")
  assert.equal(lsofHolder(lsof, 35212), null)
  const ss = 'LISTEN 0 511 127.0.0.1:35211 0.0.0.0:* users:(("node",pid=71,fd=20))\n'
  assert.equal(ssHolder(ss), "node (pid 71)")
  assert.equal(ssHolder("LISTEN 0 4096 0.0.0.0:35222 0.0.0.0:*\n"), null)
})
