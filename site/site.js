// A two-slot, first-come-first-served simulation. No processes or network calls.
const agents = ["Claude Code", "Codex", "OpenCode"]
const capacity = 2
const simulation = document.getElementById("simulation")
const result = document.getElementById("result")
let queue = agents.slice()

function status(agent) {
  const position = queue.indexOf(agent)
  if (position < 0) return "idle"
  return position < capacity ? "active" : "waiting"
}

const rows = agents.map((agent) => {
  const row = document.createElement("div")
  row.className = "sim-row"
  const name = document.createElement("span")
  name.textContent = agent
  const state = document.createElement("span")
  state.className = "state"
  const button = document.createElement("button")
  button.type = "button"
  button.addEventListener("click", () => {
    if (status(agent) === "idle") {
      queue.push(agent)
      result.textContent = status(agent) === "active"
        ? `${agent} started a new browser.`
        : `Pool full. ${agent} joined the queue.`
    } else {
      const next = queue[capacity]
      queue.splice(queue.indexOf(agent), 1)
      result.textContent = next
        ? `${agent} released. ${next} took the slot.`
        : `${agent} released. ${capacity - queue.length} of ${capacity} slots free.`
    }
    renderPool()
  })
  row.append(name, state, button)
  simulation.append(row)
  return { agent, state, button }
})

function renderPool() {
  document.getElementById("usage").textContent = `${Math.min(capacity, queue.length)} / ${capacity}`
  for (const { agent, state, button } of rows) {
    const current = status(agent)
    state.dataset.state = current
    state.textContent = { active: "Leased", waiting: "Queued", idle: "Idle" }[current]
    button.disabled = current === "waiting"
    button.toggleAttribute("data-request", current === "idle")
    button.textContent = { active: "Release", waiting: "—", idle: "Lease" }[current]
    button.setAttribute("aria-label", current === "waiting"
      ? `${agent} is waiting for an available slot`
      : `${button.textContent} a browser for ${agent}`)
  }
}

const initialMessage = result.textContent
document.getElementById("reset").addEventListener("click", () => {
  queue = agents.slice()
  result.textContent = initialMessage
  renderPool()
})
renderPool()

// Keep the examples in step with the adapters in the repository.
const client = document.getElementById("client")
const hosts = document.querySelectorAll("[data-host]")
const file = document.getElementById("file")
const config = document.getElementById("config")
let host = "local"

function renderConfig() {
  for (const button of hosts) {
    button.setAttribute("aria-pressed", String(button.dataset.host === host))
  }
  document.getElementById("local-help").hidden = host !== "local"
  document.getElementById("tend-help").hidden = host !== "tend"

  const args = host === "tend" ? ["mcp", "--tend"] : ["mcp"]
  const command = ["leasehold", ...args]
  document.getElementById("client-help").textContent = client.value === "codex"
    ? "Run this command in your terminal, then restart Codex."
    : "Merge this configuration into your client, then restart it."
  if (client.value === "codex") {
    file.textContent = "Terminal"
    config.textContent = "codex mcp add leasehold -- " + command.join(" ")
  } else if (client.value === "opencode") {
    file.textContent = "opencode.json"
    config.textContent = `{
  "mcp": {
    "servers": {
      "leasehold": {
        "type": "local",
        "command": ${JSON.stringify(command)},
        "disabled": false
      }
    }
  }
}`
  } else {
    file.textContent = ".mcp.json"
    config.textContent = `{
  "mcpServers": {
    "leasehold": {
      "command": "leasehold",
      "args": ${JSON.stringify(args)}
    }
  }
}`
  }
}

for (const button of hosts) {
  button.addEventListener("click", () => {
    host = button.dataset.host
    renderConfig()
  })
}
client.addEventListener("change", renderConfig)
renderConfig()

for (const button of document.querySelectorAll("[data-copy]")) {
  const content = document.getElementById(button.dataset.copy)
  const icon = button.querySelector("use")
  const label = button.lastChild
  const message = document.getElementById("copy-message")
  let timer
  button.addEventListener("click", async () => {
    clearTimeout(timer)
    try {
      await navigator.clipboard.writeText(content.textContent)
      icon.setAttribute("href", "#check")
      label.textContent = "Copied"
      message.textContent = "Copied to clipboard."
    } catch {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(content)
      selection.removeAllRanges()
      selection.addRange(range)
      label.textContent = "Copy manually"
      message.textContent = "Clipboard unavailable. Copy the selected text manually."
    }
    timer = setTimeout(() => {
      icon.setAttribute("href", "#copy")
      label.textContent = "Copy"
      message.textContent = ""
    }, 2000)
  })
}
