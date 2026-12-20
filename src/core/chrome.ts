// No filesystem or process dependencies. Embedders provide their own binary lookup.
export const CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const

export const PLAYWRIGHT_BINARIES = [
  "chrome-linux64/chrome",
  "chrome-linux/chrome",
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
] as const

export const CHROME = {
  modes: ["headless", "headed"],
  basePort: 19222,
  slots: 32,
  maxRunning: 4,
  maxMemoryMb: 2048,
  idleMs: 900000,
  readyTimeoutMs: 20000,
} as const

export const chromeArgs = (
  mode: (typeof CHROME.modes)[number],
  port: number | string,
  profile: string,
  marker: string,
): string[] => [
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-dev-shm-usage",
  marker,
  ...(mode === "headless" ? ["--headless=new"] : []),
  "about:blank",
]
