import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { SessionBackend } from "@kaperkunde/agent-sessions"
import { callSessionTool, sessionTools } from "@kaperkunde/agent-sessions/mcp"

import { opencodeBackend, workName } from "../../src/backend.ts"
import { Environments } from "../../src/environments.ts"
import { createLogger } from "../../src/log.ts"
import { ModelIds } from "../../src/models.ts"
import { buildCatalogue } from "../../src/opencode/catalogue.ts"
import { OpencodeClient } from "../../src/opencode/client.ts"
import {
  layout,
  prepare,
  startOpencode,
  waitReady,
  type Started,
} from "../../src/opencode/process.ts"
import { startEgressProxy, type EgressProxy } from "../../src/opencode/proxy.ts"
import { opencodeSettings } from "../../src/opencode/settings.ts"
import { Repositories } from "../../src/repositories.ts"
import { sessionToolsHandler } from "../../src/session-tools.ts"
import { Workspaces } from "../../src/workspaces.ts"
import { startFakeGateway, type FakeGateway } from "../fake-openai.ts"

/**
 * Sessions without a repository, and the tool that gets them one, in the
 * real opencode (the pinned binary). github.com is a folder here: git in
 * opencode's home rewrites the address, so nothing leaves the machine.
 * Skipped when the binary is not there.
 */

const BIN =
  process.env.OPENCODE_BIN ??
  resolve(import.meta.dirname, "../../.opencode/bin/opencode")
const KEY = "fake-gateway-key-for-repository-tests"
const logger = createLogger(process.env.OCS_LIVE_LOG ? undefined : () => {})

let gateway: FakeGateway
let proxy: EgressProxy
let opencode: Started
let client: OpencodeClient
let backend: SessionBackend
let root: string

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  ).trim()

/** A repository of the pretend GitHub, with a branch `next`. */
function remote(github: string, name: string, main = "main") {
  const dir = join(github, "acme", `${name}.git`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "AGENTS.md"), `The rule of ${name}.\n`)
  writeFileSync(join(dir, "code.txt"), `needle in ${name}\n`)
  git(dir, "init", "-q", "-b", main)
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "one")
  git(dir, "branch", "next")
}

async function call(tool: string, args: Record<string, unknown> = {}) {
  const result = await callSessionTool(sessionTools(backend), tool, args, {
    report: () => {},
  })
  if (result.isError)
    throw new Error(`${tool}: ${JSON.stringify(result.content)}`)
  return result.structuredContent as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function settled(id: string) {
  const started = Date.now()
  for (;;) {
    const s = await call("session_status", { session_id: id })
    if (s.state !== "working") return s
    if (Date.now() - started > 60_000) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 200))
  }
}

const uses = (tool: string, args: object) =>
  `[[tool:${tool} ${JSON.stringify(args)}]]`

/** The session uses a tool; what that answered, as the model read it. */
async function use(id: string, tool: string, args: object): Promise<string> {
  const before = gateway.completions().length
  await call("send_message", { session_id: id, message: uses(tool, args) })
  const started = Date.now()
  for (;;) {
    for (const { body } of gateway.completions().slice(before)) {
      const sent = body.messages as { role: string; content: unknown }[]
      const asked = sent.findLastIndex((m) =>
        JSON.stringify(m.content ?? "").includes(`[[tool:${tool} `),
      )
      const answer = sent.slice(asked + 1).find((m) => m.role === "tool")
      if (asked < 0 || !answer) continue
      expect((await settled(id)).state).toBe("waiting")
      return String(answer.content)
    }
    if (Date.now() - started > 60_000) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 100))
  }
}

const start = async (args: Record<string, unknown> = {}) => {
  const started = await call("start_session", { task: "hello", ...args })
  const id = started.session_id as string
  expect((await settled(id)).state).toBe("waiting")
  return { id, started }
}
const folderIn = (answer: string) => / in (\/\S+)\.$/m.exec(answer)![1]!
const details = async (id: string) =>
  (await call("get_session", { session_id: id })).session

describe.skipIf(!existsSync(BIN))("a session's own repositories", () => {
  beforeAll(async () => {
    gateway = await startFakeGateway({ key: KEY })
    const gateways = [
      {
        name: "gateway",
        baseUrl: gateway.url,
        apiKey: KEY,
        models: ["fake/coder"],
        discover: false,
      },
    ]
    const dirs = layout(mkdtempSync(join(tmpdir(), "ocs-repos-")))
    root = dirs.workspaces
    const environments = new Environments(dirs.state)
    const late: { repositories?: Repositories } = {}
    proxy = await startEgressProxy({
      gateways,
      sessionTools: sessionToolsHandler({
        repositories: () => late.repositories,
        environments,
        logger,
      }),
      logger,
    })
    const ids = new ModelIds(gateways)
    const catalogue = await buildCatalogue({
      gateways,
      defaultModel: "fake/coder",
      prices: {},
      probe: false,
      proxy,
      logger,
    })
    const env = await prepare({
      layout: dirs,
      settings: opencodeSettings({
        providers: [
          {
            providerID: "gateway",
            name: "gateway",
            baseUrl: proxy.baseUrlOf("gateway"),
          },
        ],
        defaultModel: ids.toRef("fake/coder"),
        models: catalogue.models,
        permissionMode: "edits",
        sessionToolsUrl: proxy.sessionToolsUrl,
      }),
      env: { ...process.env, NODE_ENV: "test" },
      logger,
    })
    const github = join(dirs.dataDir, "github")
    remote(github, "one")
    remote(github, "two", "trunk")
    writeFileSync(
      join(dirs.home, ".gitconfig"),
      `[url "file://${github}/"]\n\tinsteadOf = https://github.com/\n`,
    )
    opencode = await startOpencode({
      bin: BIN,
      cwd: dirs.workspaces,
      env,
      logger,
    })
    client = new OpencodeClient(opencode.url, opencode.password)
    await waitReady(
      async () => (await client.defaultModel()) !== null,
      logger,
      30_000,
    )
    const workspaces = new Workspaces(client, dirs.workspaces, () =>
      workName(Date.now()),
    )
    late.repositories = new Repositories(client, workspaces, environments)
    backend = opencodeBackend({
      client,
      workspaces,
      environments,
      repositories: late.repositories,
      pollMs: 200,
      version: "0.1.0",
      opencodeVersion: await client.version(),
      ids,
      catalogue,
    })
    for (const [name, setup_script] of [
      ["marked", "echo set up > setup.txt"],
      ["broken", "echo no such toolchain >&2; exit 3"],
    ])
      await call("create_environment", { name, setup_script })
  }, 90_000)

  afterAll(async () => {
    opencode?.child.kill("SIGTERM")
    await proxy?.close()
    await gateway?.close()
  })

  it("starts without one, then adds two, each on its own branch", async () => {
    const { id, started } = await start()
    expect(started.repos).toEqual([])
    expect(await details(id)).toMatchObject({
      repo: null,
      repos: [],
      branch: null,
    })

    const first = await use(id, "session_add_repository", {
      repo: "acme/one",
      environment_id: "env_marked_1",
    })
    const one = folderIn(first)
    expect(one).toMatch(/\/sessions\/ocs-[^/]+\/one$/)
    expect(first).toContain("made from main")
    expect(existsSync(join(one, "setup.txt"))).toBe(true)
    expect(git(one, "branch", "--show-current")).toMatch(/^ocs\/ocs-/)

    const two = folderIn(
      await use(id, "session_add_repository", { repo: "acme/two" }),
    )
    // No branch named: its default one, whatever that is called.
    expect(git(two, "rev-parse", "HEAD")).toBe(
      git(two, "rev-parse", "origin/trunk"),
    )
    const session = await details(id)
    expect(session).toMatchObject({
      repo: "acme/one",
      repos: ["acme/one", "acme/two"],
      branch: git(one, "branch", "--show-current"),
    })
    const { sessions } = await call("list_sessions")
    expect(sessions.find((s: { id: string }) => s.id === id).repos).toEqual([
      "acme/one",
      "acme/two",
    ])

    // Inside the session's own directory: found, read and written unasked,
    // and opencode hands the repository's AGENTS.md over on the first read.
    expect(await use(id, "grep", { pattern: "needle" })).toMatch(
      /needle in (one|two)[\s\S]*needle in (one|two)/,
    )
    await use(id, "read", { path: join(two, "code.txt") })
    expect(
      gateway
        .completions()
        .some((r) => JSON.stringify(r.body).includes("The rule of two.")),
    ).toBe(true)
    await use(id, "write", { path: join(two, "new.txt"), content: "x" })
    expect(git(two, "status", "--short")).toBe("?? new.txt")

    // Asked again: the same folder, nothing made.
    const again = await use(id, "session_add_repository", { repo: "Acme/One" })
    expect(again).toContain(`already, in ${one}.`)
    expect(readdirSync(join(one, "..")).sort()).toEqual(["one", "two"])
  }, 90_000)

  it("says why one could not be added, and goes on", async () => {
    const { id } = await start()
    const add = (args: object) => use(id, "session_add_repository", args)
    expect(await add({ repo: "acme/one", branch: "nope" })).toContain(
      "acme/one has no branch nope.",
    )
    expect(
      await add({ repo: "acme/one", environment_id: "env_broken_2" }),
    ).toMatch(/setup script.*no such toolchain/s)
    expect(
      await add({ repo: "acme/one", environment_id: "env_gone" }),
    ).toContain("No environment env_gone")
    expect(await add({ repo: "not a repo" })).toContain("repo")
    expect(await add({ repo: "acme/none" })).toMatch(/acme\/none/)
    expect((await details(id)).repos).toEqual([])
    expect(await add({ repo: "acme/one", branch: "next" })).toContain(
      "made from next",
    )
    expect((await details(id)).repos).toEqual(["acme/one"])
  }, 90_000)

  it("gives two sessions that add the same one at once each their own", async () => {
    const [a, b] = await Promise.all([start(), start()])
    await Promise.all(
      [a, b].map(async ({ id }) => {
        await call("send_message", {
          session_id: id,
          message: uses("session_add_repository", { repo: "acme/one" }),
        })
        while ((await details(id)).repos.length === 0)
          await new Promise((r) => setTimeout(r, 200))
      }),
    )
    const branches = await Promise.all(
      [a, b].map(async ({ id }) => {
        const session = await details(id)
        expect(session.repos).toEqual(["acme/one"])
        return session.branch as string
      }),
    )
    expect(new Set(branches).size).toBe(2)
  }, 90_000)

  it("adds to a session that started on one, which reads it unasked", async () => {
    const { id, started } = await start({
      repo: "acme/one",
      extra_repos: ["acme/two", "acme/none"],
    })
    expect(started.repos).toEqual(["acme/one", "acme/two"])
    expect(started.note).toContain("acme/none was not added")
    const session = await client.getSession(id)
    // The one it started on is where it always was.
    expect(session.location!.directory).not.toContain(root)
    const two = join(root, "sessions", id, "two")
    expect(await use(id, "read", { path: join(two, "code.txt") })).toContain(
      "needle in two",
    )
    expect((await client.getSession(id)).permissions).toEqual([
      {
        action: "external_directory",
        resource: `${join(root, "sessions", id)}/*`,
        effect: "allow",
      },
    ])
    expect((await details(id)).repos).toEqual(["acme/one", "acme/two"])
  }, 90_000)

  it("adds to the main session when a subagent asks", async () => {
    const { id } = await start()
    const child = await client.request<{ data: { id: string } }>(
      "POST",
      "/api/session",
      { body: { parentID: id, title: "a subagent" } },
    )
    expect(
      await use(child.data.id, "session_add_repository", { repo: "acme/one" }),
    ).toContain("is ready in")
    expect((await details(id)).repos).toEqual(["acme/one"])
  }, 90_000)

  it("deletes a session with its worktrees and branches, and nothing of another", async () => {
    const { id } = await start({ repo: "acme/one", extra_repos: ["acme/two"] })
    const bare = await start()
    const inBare = folderIn(
      await use(bare.id, "session_add_repository", { repo: "acme/one" }),
    )
    const session = await client.getSession(id)
    const one = session.location!.directory
    const clone = join(root, "repos", "acme", "one")
    const branches = () => git(clone, "branch", "--list", "ocs/*")
    const branch = git(one, "branch", "--show-current")
    const bareBranch = git(inBare, "branch", "--show-current")
    writeFileSync(join(one, "unsaved.txt"), "x")
    const side = await client.side(id, "a side question")
    const fork = await client.request<{ data: { id: string } }>(
      "POST",
      `/api/session/${id}/fork`,
      { body: {} },
    )
    const remove = (session_id: string) =>
      call("delete_session", { session_id })
    const done = { deleted: true, already: false }

    expect(await remove(id)).toEqual(done)
    expect(await remove(id)).toEqual({ deleted: true, already: true })
    const all = await call("list_sessions", {
      include_archived: true,
      limit: 100,
    })
    const listed = all.sessions.map((s: { id: string }) => s.id)
    expect(listed).not.toContain(id)
    expect(listed).toContain(fork.data.id)
    await expect(client.getSession(side.id)).rejects.toThrow("not found")
    // The fork works in the same directory.
    expect(existsSync(join(one, "unsaved.txt"))).toBe(true)

    await call("archive_session", { session_id: fork.data.id })
    expect(await remove(fork.data.id)).toEqual(done)
    expect(existsSync(one)).toBe(false)
    expect(existsSync(join(root, "sessions", id))).toBe(false)
    expect(branches()).not.toContain(branch)

    expect(existsSync(join(inBare, "code.txt"))).toBe(true)
    expect(branches()).toContain(bareBranch)
    // The agent removed the worktree itself: its branch still goes.
    rmSync(inBare, { recursive: true })
    expect(await remove(bare.id)).toEqual(done)
    expect(existsSync(join(inBare, ".."))).toBe(false)
    expect(branches()).not.toContain(bareBranch)
    expect(existsSync(join(clone, ".git"))).toBe(true)
  }, 90_000)

  it("does not delete a session at work until it is interrupted", async () => {
    const { id } = await start()
    await call("send_message", { session_id: id, message: "[[slow:20000]]" })
    while (!(await client.activeSessions()).has(id))
      await new Promise((r) => setTimeout(r, 100))
    const remove = () => call("delete_session", { session_id: id })
    expect(await remove()).toEqual({ deleted: false, reason: "running" })
    await call("interrupt_session", { session_id: id })
    await settled(id)
    expect(await remove()).toEqual({ deleted: true, already: false })
  }, 90_000)

  it("sets a repository up as it was last, unless told otherwise", async () => {
    const marked = { environment_id: "env_marked_1" }
    await start({ repo: "acme/two", branch: "trunk", ...marked })
    const { id } = await start()
    const two = folderIn(
      await use(id, "session_add_repository", { repo: "acme/two" }),
    )
    expect(existsSync(join(two, "setup.txt"))).toBe(true)
    // A session started in an environment without a repository: that one.
    const other = await start(marked)
    expect(other.started.note).toContain("setup script")
    const plain = folderIn(
      await use(other.id, "session_add_repository", {
        repo: "acme/one",
        environment_id: "default",
      }),
    )
    expect(existsSync(join(plain, "setup.txt"))).toBe(false)
  }, 90_000)

  it("takes the session from opencode's word alone", async () => {
    const { id } = await start()
    const side = await client.side(id, "a side question")
    const ask = async (meta: object) => {
      const response = await fetch(proxy.sessionToolsUrl!, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "add_repository",
            arguments: { repo: "acme/one" },
            _meta: meta,
          },
        }),
      })
      return response.text()
    }
    expect(await ask({})).toContain("Only a session of this service")
    expect(await ask({ "ai.opencode/sessionID": side.id })).toContain(
      "only the main conversation",
    )
    expect((await details(id)).repos).toEqual([])
  }, 60_000)
})
