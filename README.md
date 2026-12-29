# opencode-sessions-mcp

Self-hosted coding agent sessions over MCP, for PCP: [opencode](https://github.com/anomalyco/opencode)
(pinned, 2.7.0) runs beside this server in one container, with the models of
any OpenAI-compatible gateway: ORQ, LiteLLM, OpenRouter, or your own Ollama or
vLLM. It serves the same MCP tools as
[claude-sessions-mcp](https://github.com/kaperkunde/claude-sessions-mcp), so
whatever drives Claude Code sessions (PCP, Kaido) drives these the same way.
It is a provider of the Agent Sessions protocol (`agent-sessions/0`, ACP and
Kaperkunde's extension) through
[`@kaperkunde/agent-sessions`](https://github.com/kaperkunde/common-public/tree/main/packages/agent-sessions):
this repository implements its `SessionBackend` over opencode (`src/backend.ts`),
and the package serves the MCP tools and the plain-HTTP door, and checks the
backend in the tests (`describeBackend`, `describeProfile("self_hosted")`).

## How it is built

A wrapper, not a fork and not a plugin. This server starts `opencode serve` on
127.0.0.1 as its child and talks to opencode's v2 HTTP API (its OpenAPI 3.1
document is at `/openapi.json`); every tool maps to opencode's own routes
(below). No opencode plugin is needed: the one behaviour to change (the side
thread's `handoff` tool) is a config rule.

```
PCP ──MCP──▶ :8080 this server (uid 10001)
                 │ Basic auth, password opencode made itself
                 ▼
             127.0.0.1:<port> opencode serve (uid 10002) ── its shell, its tools
                 │ placeholder key
                 ▼
             127.0.0.1:<port> egress proxy (in this server) ──Bearer <key>──▶ gateway
```

## Tools

20 tools: 9 read, 10 write, 1 destructive, the package's (named as
claude-sessions-mcp's). Where opencode differs, the tool's description says so
(the backend's `notes`).

| Tool                                                               | Tier        |
| ------------------------------------------------------------------ | ----------- |
| `provider_info` (capabilities, limits, opencode as the harness)    | Read        |
| `list_sessions`, `get_session`, `session_status`                   | Read        |
| `ask_session`, `get_answer` (a side question, as /btw)             | Read        |
| `list_environments`, `list_models`, `token_usage`                  | Read        |
| `send_message` (with `priority` and `model`), `interrupt_session`  | Write       |
| `compact_session`, `answer_permission`, `answer_question`          | Write       |
| `start_session` (with `model`), `create_environment`               | Write       |
| `archive_session`, `unarchive_session`, `rename_session`           | Write       |
| `run_command` (`/compact`, `/model <id>`, opencode's own commands) | Destructive |

The same operations are served as plain HTTP at `/api/sessions-v0/…` (the
package's OpenAPI door, `openapi.yaml` in the package), behind the same token.
The ACP door (`@kaperkunde/agent-sessions/acp`) speaks over standard input and
output, so it is not served from this container; an ACP client runs it beside
itself against this service.

## Capabilities

Each checked against opencode 2.7.0 and a fake gateway (`test/live`).

| What                      | How                                                                                                                                                                                                                                                         | Status      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| list, get                 | `GET /api/session` (cursor, archived filter), `GET /api/session/:id`                                                                                                                                                                                        | native      |
| status, events, cursor    | `GET /api/session/:id/message` (paged, durable), `GET /api/session/active`, pending permission and form lists; a turn's end is opencode's `idle` message                                                                                                    | native      |
| btw (`ask_session`)       | `POST /api/experimental/session/:id/side`: a side thread forked from the context, kept out of the conversation and the list; its `handoff` tool is denied by config                                                                                         | native      |
| send, priority            | `POST …/prompt` with `delivery`: `later` queues, `next` steers (before the next model call), `now` steers and interrupts with `resume=true`                                                                                                                 | native      |
| interrupt                 | `POST …/interrupt`                                                                                                                                                                                                                                          | native      |
| compact                   | `POST …/compact`, waited for in the messages; takes no instructions                                                                                                                                                                                         | native      |
| permission reply          | `POST …/permission/:id/reply` with `once` or `reject` (never `always`: standing rules are the owner's, in config); the input shown is the tool part's                                                                                                       | native      |
| questions                 | the `question` tool's form: `POST …/form/:id/reply`, or `DELETE` to decline                                                                                                                                                                                 | native      |
| models                    | `list_models` from `GET /api/model` (the gateway's provider only) and `/api/model/default`; `model` on start (`POST /api/session`) and send, or `run_command "/model <id>"` (`POST …/model`), from the next call                                            | native      |
| token usage, cost         | `token_usage`: a session's `tokens` and `cost`, or `GET /api/experimental/session/stats` over all; cost is null unless opencode has prices (ORQ's `/models` gives none); `budget` from the gateway's `X-RateLimit-*-Cost`/`-Tokens` headers the proxy keeps | native      |
| context use               | `session_status.context` from `GET /api/experimental/session/:id/context/usage` (null if that fails)                                                                                                                                                        | native      |
| plan usage (`plan_usage`) | opencode's usage limits cover its own Console only; a gateway's budget shows in its `X-RateLimit-*` headers, which the proxy keeps                                                                                                                          | unsupported |
| archive, rename           | `PATCH /api/session/:id`                                                                                                                                                                                                                                    | native      |
| several sessions          | one opencode, many sessions at once                                                                                                                                                                                                                         | native      |
| start, workspaces         | clone (git, once per repository) → `POST /api/worktree` (runs the project's setup script) → a branch `ocs/<name>` → `POST /api/session` in it → the task                                                                                                    | emulated    |
| environments              | workspace templates kept by this server: a setup script and a toolchain check; network is the container's                                                                                                                                                   | emulated    |
| extra repositories        | refused for now                                                                                                                                                                                                                                             | unsupported |
| connectors                | not given to self-hosted sessions yet                                                                                                                                                                                                                       | unsupported |

## Setup

In PCP, launch it as a service from `docs/pcp-service.yaml`. The variables:

| Variable           | What                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `GATEWAY_BASE_URL` | The OpenAI-compatible address (required).                                                                    |
| `GATEWAY_API_KEY`  | The gateway's key, a secret. Only the proxy sends it.                                                        |
| `DEFAULT_MODEL`    | The model new sessions use, as the gateway names it (required). One with tool calling.                       |
| `MODELS`           | More models, comma-separated, besides what the gateway's `/models` lists (`DISCOVER_MODELS=off` to skip it). |
| `PERMISSION_MODE`  | `edits` (default: shell, web and outside-the-worktree ask), `ask` (edits too), `auto` (nothing asks).        |
| `WORKSPACE_REPO`   | `owner/name`, cloned at start.                                                                               |
| `MCP_AUTH_TOKEN`   | PCP makes it. `MCP_ALLOWED_HOSTS` only off loopback.                                                         |

### ORQ

```
GATEWAY_BASE_URL=https://my.orq.ai/v3/router
GATEWAY_API_KEY=<your ORQ API key, as a PCP secret>
DEFAULT_MODEL=openai/gpt-5.4-mini
```

ORQ's router is OpenAI-compatible (`/chat/completions` with streaming, tool
calls and a final usage chunk), takes `Authorization: Bearer <key>`, and names
models `provider/model`. Its `/models` lists ids only (no prices or limits);
opencode takes limits from models.dev where it knows the model. A spent budget
is a 429, which a session reports as a gateway failure. OpenAI reasoning models
through `/chat/completions` with tools need `reasoning_effort: "none"` there;
choose a non-reasoning model as the default for now.

The same as plain opencode config (v2), for reference:

```json
{
  "model": "orq/openai/gpt-5.4-mini",
  "providers": {
    "orq": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://my.orq.ai/v3/router",
        "apiKey": "{env:ORQ_API_KEY}"
      },
      "discovery": { "format": "openai" }
    }
  }
}
```

### Ollama

```
GATEWAY_BASE_URL=http://<host>:11434/v1
DEFAULT_MODEL=qwen3-coder:30b
```

No key. The model must support tool calling; models named in `DEFAULT_MODEL`
and `MODELS` are marked as such.

### vLLM

```
GATEWAY_BASE_URL=http://<host>:8000/v1
DEFAULT_MODEL=<the served model name>
```

Start vLLM with `--enable-auto-tool-choice --tool-call-parser <parser>` for
the model, or the agent cannot call tools. Name the model in `DEFAULT_MODEL`
or `MODELS` so it is marked as tool-calling.

## Security

- **The gateway key never enters opencode.** opencode's tools run with
  opencode's environment, and an environment variable there is one the model
  can print (checked: with the key and `OPENCODE_PASSWORD` in opencode's
  environment, both showed in the agent's shell). So opencode talks to an
  egress proxy on 127.0.0.1 with a placeholder; the proxy, inside this server,
  adds the key. The agent can send requests through it (it can spend), never
  read the key.
- **No password is handed to opencode.** opencode makes its own and prints it
  once; this server reads it from opencode's output.
- **Two users.** The container starts as root, writes opencode's config
  (`/etc/opencode/opencode.json`, opencode's system config), starts opencode as
  uid 10002, and goes on as uid 10001. The agent's shell cannot read this
  server's memory or environment, the config, or `/data/state`. Started without
  root it runs as one user and says so in its log.
- **A repository cannot change the rules.** opencode reads no project config
  (`OPENCODE_DISABLE_PROJECT_CONFIG`) and no global config it could write; only
  the gateway provider is allowed (`provider.use`); autoupdate is off.
- **What is not a boundary.** The agent's shell runs as opencode's user, so
  opencode's permission prompts guard against mistakes, not against a hostile
  model: it could reach opencode's own files. The boundary is the container:
  nothing of the owner's is in the agent's reach but the workspace.

## Where it connects

`src/opencode/client.ts` (opencode on 127.0.0.1) and `src/opencode/proxy.ts`
(the gateway) dial out; `src/http.ts` and the proxy listen; only
`src/opencode/process.ts` starts a process (opencode). Lint enforces it. The
agent itself reaches whatever the container's network reaches (git clones from
github.com, models.dev for model metadata).

## Development

```bash
pnpm install
scripts/fetch-opencode.sh          # the pinned opencode, for the live tests
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm build
```

`test/contract.test.ts` runs the package's conformance suite
(`describeBackend`, `describeProfile("self_hosted")`) against a fake opencode;
`test/live` runs every flow against the real binary and a fake
OpenAI-compatible gateway (`test/fake-openai.ts`). Nothing reaches a real
model. Set `OCS_LIVE_CLONE=0` to skip the one test that clones from GitHub.

`scripts/check-pcp-definition.sh <pcp checkout>` reads `docs/pcp-service.yaml`
with PCP's own parser of a service document (CI's `pcp-definition` job runs it
against PCP's `develop`); with `PCP_CHECKOUT` set, `pnpm test` runs it too.

### After an opencode update

Change `scripts/opencode.env` and the Dockerfile's `ARG`s together (CI checks
they agree), run `scripts/fetch-opencode.sh` and the live tests, and read the
new `/openapi.json` for the routes in `src/opencode/client.ts`.

## Releases

Every push to `main` publishes `ghcr.io/kaperkunde/opencode-sessions-mcp`
(`main`, `latest`, `sha-<commit>`), a `v1.2.3` tag publishes `1.2.3`; signed
with cosign and attested. The PCP definition pins the digest the run prints.
