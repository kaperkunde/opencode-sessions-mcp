import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it } from "vitest"

import {
  CAPABILITIES,
  PROVIDERS,
  capabilitiesOf,
  type Capability,
} from "@kaperkunde/agent-sessions"

import { opencodeBackend } from "../src/backend.ts"
import { Environments } from "../src/environments.ts"
import { OpencodeClient } from "../src/opencode/client.ts"
import { Workspaces } from "../src/workspaces.ts"
import {
  describeBackend,
  type Harness,
  type Sent,
} from "@kaperkunde/agent-sessions/conformance"
import { startFakeOpencode, type FakeOpencode } from "./fake-opencode.ts"

/**
 * The shared backend contract (@kaperkunde/agent-sessions/conformance, the
 * suite every Agent Sessions provider passes), against the fake opencode:
 * staging is what a session would write into opencode's own messages,
 * permissions and forms. Then the provider profile: the capabilities this
 * backend serves against its PROVIDERS entry (self_hosted).
 */

let fake: FakeOpencode
beforeAll(async () => {
  fake = await startFakeOpencode()
})
afterAll(async () => {
  await fake.close()
})

type Staged =
  | { kind: "permission"; input: Record<string, unknown> }
  | {
      kind: "question"
      input: { questions: { question: string }[] }
    }

function harness(): Harness {
  fake.sessions.clear()
  fake.replies.length = 0
  fake.sent.length = 0
  const staged = new Map<string, Staged>()
  const client = new OpencodeClient(fake.url, fake.password)
  const backend = opencodeBackend({
    client,
    version: "0.1.0",
    opencodeVersion: "2.7.0",
    workspaces: new Workspaces(client, "/data/workspaces", () => "ocs-test"),
    environments: new Environments(mkdtempSync(join(tmpdir(), "ocs-env-"))),
    sleep: async () => {},
    pollMs: 1,
    compactWaitMs: 50,
  })
  const session = (id: string) => fake.sessions.get(id)!
  return {
    backend,
    addSession: () => fake.addSession().info.id,
    hear(id, text) {
      fake.stage(id, { type: "user", text })
      session(id).active = true
    },
    work(id, did) {
      fake.stage(id, {
        type: "assistant",
        content: [
          { type: "reasoning", text: did.thinking },
          {
            type: "tool",
            id: "call_work",
            name: "shell",
            state: {
              status: "completed",
              input: { command: did.input },
              output: did.result,
            },
          },
          { type: "text", text: did.text },
        ],
      })
    },
    endTurn(id, result) {
      fake.stage(id, {
        type: "assistant",
        content: [{ type: "text", text: result }],
      })
      fake.stage(id, { type: "idle", outcome: "succeeded" })
      session(id).active = false
    },
    compacts(id) {
      fake.stage(id, {
        type: "compaction",
        status: "completed",
        reason: "auto",
      })
    },
    askPermission(id, requestId, tool, input) {
      const m = fake.stage(id, {
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_p",
            name: tool,
            state: { status: "pending", input },
          },
        ],
      })
      session(id).permissions.push({
        id: requestId,
        sessionID: id,
        action: tool,
        resources: [],
        source: { type: "tool", messageID: m.id, id: "call_p" },
      })
      staged.set(requestId, { kind: "permission", input })
    },
    askQuestion(id, requestId, input) {
      const questions = (input.questions as Record<string, unknown>[]).map(
        ({ multiSelect, ...q }) =>
          ({ ...q, multiple: multiSelect === true }) as Record<string, unknown>,
      )
      const m = fake.stage(id, {
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_q",
            name: "question",
            state: { status: "pending", input: { questions } },
          },
        ],
      })
      session(id).forms.push({
        id: requestId,
        sessionID: id,
        title: "Questions",
        metadata: { kind: "question", tool: { messageID: m.id, id: "call_q" } },
        fields: questions.map((q, i) => ({
          key: `q${i}`,
          type: q.multiple ? "multiselect" : "string",
          title: q.header as string,
          description: q.question as string,
          options: (q.options as { label: string }[]).map((o) => ({
            value: o.label,
            label: o.label,
          })),
          custom: true,
        })),
      })
      staged.set(requestId, {
        kind: "question",
        input: input as { questions: { question: string }[] },
      })
    },
    answers() {
      return fake.replies.map(({ requestId, body }) => {
        const was = staged.get(requestId)!
        let response: Sent
        if (was.kind === "permission")
          response =
            body.decision === "once"
              ? { kind: "allow", input: was.input }
              : { kind: "deny", message: String(body.message) }
        else if ("cancel" in body)
          response = { kind: "deny", message: String(body.cancel) }
        else {
          const given = body.answer as Record<string, string>
          const answers: Record<string, string> = {}
          was.input.questions.forEach((q, i) => {
            if (given[`q${i}`] !== undefined)
              answers[q.question] = given[`q${i}`]!
          })
          response = { kind: "allow", input: { ...was.input, answers } }
        }
        return { requestId, response }
      })
    },
  }
}

describeBackend("opencode (fake server)", harness)

// As describeProfile does, but for what this backend has before its entry in
// PROVIDERS says so: then this is describeProfile("self_hosted", …) again.
const AHEAD: Capability[] = ["optional_repo", "delete"]
it("has the capabilities its entry in PROVIDERS says, and those it is ahead by", () => {
  const profile = PROVIDERS.find((p) => p.kind === "self_hosted")!
  const expected = new Set([...profile.capabilities, ...AHEAD])
  expect(capabilitiesOf(harness().backend)).toEqual(
    CAPABILITIES.filter((c) => expected.has(c)),
  )
})
