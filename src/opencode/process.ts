import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, chown, mkdir, writeFile, rename } from "node:fs/promises"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"

import type { Logger } from "../log.ts"

/**
 * Starts `opencode serve` on 127.0.0.1 and keeps it: the one process this
 * server starts. What it is careful about:
 *
 * - opencode gets an environment of its own, made here, with no secret in
 *   it: opencode's tools (its shell) run with opencode's environment, so
 *   anything in it the model can print. Not the gateway key (the proxy
 *   holds it), not MCP_AUTH_TOKEN, and no OPENCODE_PASSWORD: opencode makes
 *   its own password and prints it once, which is read here from its
 *   output and kept in this process only.
 * - Started as root (the container's default), opencode runs as the agent's
 *   user, and this server then goes on as another (users.ts), so the
 *   agent's shell cannot read this process's memory or environment.
 * - Its config is written where opencode's user cannot change it, and a
 *   repository's own config is not read.
 * - If opencode ends, this process ends too, and the container engine
 *   starts the service again (PCP runs it with a restart policy).
 */

export type Layout = {
  /** The volume. */
  dataDir: string
  /** Clones and worktrees: the agent's. */
  workspaces: string
  /** opencode's database and caches: the agent's. */
  opencodeData: string
  /** The agent's home. */
  home: string
  /** Environments and the like: this server's only. */
  state: string
}

export function layout(dataDir: string): Layout {
  return {
    dataDir,
    workspaces: join(dataDir, "workspaces"),
    opencodeData: join(dataDir, "opencode"),
    home: join(dataDir, "home"),
    state: join(dataDir, "state"),
  }
}

export type Started = {
  /** `http://127.0.0.1:<port>`. */
  url: string
  password: string
  child: ChildProcess
}

/** Where the config goes: opencode's system config when root may write it. */
export const SYSTEM_CONFIG = "/etc/opencode/opencode.json"
/** An empty folder opencode's user cannot write: its global config dir. */
export const READONLY_CONFIG_HOME = "/etc/opencode/xdg"

const START_TIMEOUT_MS = 60_000
const PASSTHROUGH = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "https_proxy",
  "http_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "GIT_SSL_CAINFO",
]

/** Whether this process may start opencode as another user. */
export const isRoot = () => process.getuid?.() === 0

/**
 * Makes the folders with their owners (when root) and writes opencode's
 * config. Answers the environment opencode starts with.
 */
export async function prepare(options: {
  layout: Layout
  settings: Record<string, unknown>
  /** The two users, when started as root; undefined: one user (tests, rootless). */
  users?: { agent: number; service: number }
  env: Record<string, string | undefined>
  logger: Logger
}): Promise<Record<string, string>> {
  const { layout: dirs, users } = options
  for (const dir of [dirs.workspaces, dirs.opencodeData, dirs.home])
    await mkdir(dir, { recursive: true, mode: 0o750 })
  await mkdir(dirs.state, { recursive: true, mode: 0o700 })
  // Where PCP's put_file and get_file copy files (the definition's `files`).
  await mkdir(join(dirs.workspaces, "files"), { recursive: true, mode: 0o750 })
  const env: Record<string, string> = {}
  for (const name of PASSTHROUGH) {
    const value = options.env[name]
    if (value) env[name] = value
  }
  // The egress proxy and opencode itself are on loopback: never through a proxy.
  env.NO_PROXY = env.no_proxy = [options.env.NO_PROXY, "127.0.0.1", "localhost"]
    .filter(Boolean)
    .join(",")
  if (users) {
    await chown(dirs.dataDir, 0, 0).catch(() => undefined)
    await chmod(dirs.dataDir, 0o755)
    for (const dir of [
      dirs.workspaces,
      join(dirs.workspaces, "files"),
      dirs.opencodeData,
      dirs.home,
    ])
      await chown(dir, users.agent, users.agent)
    await chown(dirs.state, users.service, users.service)
    await chmod(dirs.state, 0o700)
    // opencode looks in <XDG_CONFIG_HOME>/opencode: there, empty, and not its to write.
    await mkdir(join(READONLY_CONFIG_HOME, "opencode"), {
      recursive: true,
      mode: 0o755,
    })
    // This server writes it again when the models change (model-changes.ts),
    // as its own user by then; opencode's user still may not.
    await chown(dirname(SYSTEM_CONFIG), users.service, users.service)
    await writeSettings(options)
    env.XDG_CONFIG_HOME = READONLY_CONFIG_HOME
  } else {
    env.OPENCODE_CONFIG = await writeSettings(options)
    if (options.env.NODE_ENV !== "test")
      options.logger.warn("single_user", {
        message:
          "Not started as root: opencode and this server share one user, so the agent's shell can read this process (the gateway key and the MCP token). Start the container as root; it drops to its own users.",
      })
  }
  Object.assign(env, {
    HOME: dirs.home,
    USER: "agent",
    SHELL: existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh",
    XDG_DATA_HOME: join(dirs.opencodeData, "data"),
    XDG_STATE_HOME: join(dirs.opencodeData, "state"),
    XDG_CACHE_HOME: join(dirs.opencodeData, "cache"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    GIT_TERMINAL_PROMPT: "0",
  })
  if (existsSync("/usr/bin/rg")) env.OPENCODE_RIPGREP_PATH = "/usr/bin/rg"
  return env
}

/**
 * Writes opencode's config, and answers where. opencode watches the file: one
 * written while it runs is taken up within a second, and running turns,
 * commands and permission prompts go on (its own reload route,
 * `POST /api/location/reload`, would cancel the prompts).
 */
export async function writeSettings(options: {
  layout: Layout
  settings: Record<string, unknown>
  users?: { agent: number; service: number }
}): Promise<string> {
  const text = `${JSON.stringify(options.settings, null, 2)}\n`
  const file = options.users
    ? SYSTEM_CONFIG
    : join(options.layout.state, "opencode.json")
  await atomicWrite(file, text, options.users ? 0o644 : 0o600)
  return file
}

export async function atomicWrite(file: string, text: string, mode: number) {
  const temporary = `${file}.${process.pid}.tmp`
  await mkdir(join(file, ".."), { recursive: true })
  await writeFile(temporary, text, { mode })
  await chmod(temporary, mode)
  await rename(temporary, file)
}

/** Starts opencode and waits for its address and password. */
export function startOpencode(options: {
  bin: string
  cwd: string
  env: Record<string, string>
  /** opencode's user, when started as root. */
  agentUid?: number
  logger: Logger
}): Promise<Started> {
  const uid = options.agentUid
  const child = spawn(
    options.bin,
    ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(uid !== undefined ? { uid, gid: uid } : {}),
    },
  )
  // Kept only to say why it ended: opencode's own last lines.
  const tail: string[] = []
  return new Promise<Started>((resolve, reject) => {
    let url: string | undefined
    let password: string | undefined
    let settled = false
    const timer = setTimeout(() => {
      fail(new Error("opencode did not start within a minute."))
    }, START_TIMEOUT_MS)
    timer.unref()
    function fail(error: Error) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill("SIGKILL")
      reject(error)
    }
    function read(line: string) {
      const listening =
        /^server listening on (http:\/\/127\.0\.0\.1:\d{1,5})\s*$/i.exec(
          line.trim(),
        )
      const secret = /^server password (\S{16,200})\s*$/i.exec(line.trim())
      if (listening) url = listening[1]
      else if (secret) password = secret[1]
      else {
        tail.push(line.slice(0, 300))
        if (tail.length > 20) tail.shift()
      }
      if (!settled && url && password) {
        settled = true
        clearTimeout(timer)
        resolve({ url, password, child })
      }
    }
    createInterface({ input: child.stdout! }).on("line", read)
    createInterface({ input: child.stderr! }).on("line", read)
    child.once("error", (error) => fail(error))
    child.once("exit", (code, signal) => {
      if (!settled) {
        fail(
          new Error(
            `opencode ended before it listened (${signal ?? code}): ${tail.slice(-5).join(" | ")}`,
          ),
        )
        return
      }
      options.logger.error("opencode_exited", {
        code: code ?? undefined,
        signal: signal ?? undefined,
        last_lines: tail.slice(-10).join(" | "),
      })
    })
  })
}

/** Waits until opencode has its default model (providers found). */
export async function waitReady(
  check: () => Promise<boolean>,
  logger: Logger,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      if (await check()) return
    } catch {
      // Not answering yet.
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  logger.warn("opencode_no_default_model", {
    message:
      "opencode has no default model yet: check GATEWAY_BASE_URL and DEFAULT_MODEL.",
  })
}

/** Goes on as `uid` for good (no way back to root). */
export function dropTo(uid: number, logger: Logger): void {
  process.setgroups?.([])
  process.setgid?.(uid)
  process.setuid?.(uid)
  logger.info("dropped_privileges", { uid })
}
