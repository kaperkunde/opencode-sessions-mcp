# opencode-sessions-mcp

Self-hosted coding agent sessions over MCP, for PCP: [opencode](https://github.com/anomalyco/opencode)
(pinned, 2.7.0) runs beside this server in one container, with the models of
any OpenAI-compatible gateway: ORQ, LiteLLM, OpenRouter, or your own Ollama or
vLLM. It serves the same MCP tools as the other providers of the same
protocol, so whatever drives their sessions (PCP, Kaido) drives these the same
way.
It is a provider of the Agent Sessions protocol (`agent-sessions/0`, ACP and
Kaperkunde's extension) through
[`@kaperkunde/agent-sessions`](https://github.com/kaperkunde/common-public/tree/main/packages/agent-sessions):
this repository implements its `SessionBackend` over opencode (`src/backend.ts`),
and the package serves the MCP tools and the plain-HTTP door, and checks the
backend in the tests (`describeBackend`, and its `self_hosted` profile).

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
                                  /v1/…  → the main gateway, its key
                                  /g/<name>/v1/… → a second one, its own key
                                  /pcp/mcp → PCP's MCP server, its token
                                  /session/mcp → the sessions' own tools, answered here
```

## Tools

26 tools: 9 read, 13 write, 4 destructive. 22 are the package's (named as every
provider's), 4 this service's own, which change its models (below). Where opencode differs, the tool's description says so
(the backend's `notes`).

| Tool                                                                                 | Tier        |
| ------------------------------------------------------------------------------------ | ----------- |
| `provider_info` (capabilities, limits, opencode as the harness)                      | Read        |
| `list_sessions`, `get_session`, `session_status`                                     | Read        |
| `ask_session`, `get_answer` (a side question, as /btw)                               | Read        |
| `list_environments`, `list_models`, `token_usage`                                    | Read        |
| `send_message` (with `priority` and `model`), `interrupt_session`, `background_work` | Write       |
| `compact_session`, `answer_permission`, `answer_question`                            | Write       |
| `start_session` (with `model`), `create_environment`                                 | Write       |
| `archive_session`, `unarchive_session`, `rename_session`                             | Write       |
| `run_command` (`/compact`, `/model <id>`, opencode's own commands)                   | Destructive |
| `delete_session`                                                                     | Destructive |
| `add_model`, `set_default_model` (this service's own)                                | Write       |
| `remove_model`, `reset_models` (this service's own)                                  | Destructive |

The same operations are served as plain HTTP at `/api/sessions-v0/…` (the
package's OpenAPI door, `openapi.yaml` in the package), behind the same token,
but for this service's own four, which are MCP tools only.
The ACP door (`@kaperkunde/agent-sessions/acp`) speaks over standard input and
output, so it is not served from this container; an ACP client runs it beside
itself against this service.

## Capabilities

Each checked against opencode 2.7.0 and a fake gateway (`test/live`).

| What                           | How                                                                                                                                                                                                                                                                                 | Status      |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| list, get                      | `GET /api/session` (cursor, archived filter), `GET /api/session/:id`                                                                                                                                                                                                                | native      |
| status, events, cursor         | `GET /api/session/:id/message` (paged, durable), `GET /api/session/active`, pending permission and form lists; a turn's end is opencode's `idle` message                                                                                                                            | native      |
| btw (`ask_session`)            | `POST /api/experimental/session/:id/side`: a side thread forked from the context, kept out of the conversation and the list; its `handoff` tool is denied by config                                                                                                                 | native      |
| send, priority                 | `POST …/prompt` with `delivery`: `later` queues, `next` steers (before the next model call), `now` steers and interrupts with `resume=true`                                                                                                                                         | native      |
| interrupt                      | `POST …/interrupt`                                                                                                                                                                                                                                                                  | native      |
| background (`background_work`) | `POST …/background`, opencode's Ctrl+B: what the turn waits on goes on in the background; it does not say whether anything moved                                                                                                                                                    |
| compact                        | `POST …/compact`, waited for in the messages; takes no instructions                                                                                                                                                                                                                 | native      |
| permission reply               | `POST …/permission/:id/reply` with `once` or `reject` (never `always`: standing rules are the owner's, in config); the input shown is the tool part's                                                                                                                               | native      |
| questions                      | the `question` tool's form: `POST …/form/:id/reply`, or `DELETE` to decline                                                                                                                                                                                                         | native      |
| models                         | `list_models` from the catalogue this server builds at start (below), with prices; `model` on start (`POST /api/session`) and send, or `run_command "/model <id>"` (`POST …/model`), from the next call                                                                             | native      |
| token usage, cost              | `token_usage`: a session's `tokens` and `cost`, or `GET /api/experimental/session/stats` over all; cost is opencode's, from the catalogue's prices (a gateway's own, or `PRICES`), null without; `budget` from the gateway's `X-RateLimit-*-Cost`/`-Tokens` headers the proxy keeps | native      |
| context use                    | `session_status.context` from `GET /api/experimental/session/:id/context/usage` (null if that fails)                                                                                                                                                                                | native      |
| plan usage (`plan_usage`)      | opencode's usage limits cover its own Console only; a gateway's budget shows in its `X-RateLimit-*` headers, which the proxy keeps                                                                                                                                                  | unsupported |
| archive, rename                | `PATCH /api/session/:id`                                                                                                                                                                                                                                                            | native      |
| delete                         | `DELETE /api/session/:id` (its subagents and side threads go too), then `DELETE /api/worktree`, its branch and its folder                                                                                                                                                           | native      |
| several sessions               | one opencode, many sessions at once                                                                                                                                                                                                                                                 | native      |
| start, workspaces              | clone (git, once per repository) → `POST /api/worktree` (runs the project's setup script) → a branch `ocs/<name>` → `POST /api/session` in it → the task                                                                                                                            | emulated    |
| environments                   | workspace templates kept by this server: a setup script and a toolchain check; network is the container's                                                                                                                                                                           | emulated    |
| no repository, more of them    | an empty folder per session under `/data/workspaces/sessions`; the session adds what it needs with a tool of its own (below), `extra_repos` does the same at the start                                                                                                              | emulated    |
| connectors                     | not chosen per session; with `PCP_MCP_URL` and `PCP_MCP_TOKEN` every session has PCP's tools (below)                                                                                                                                                                                | unsupported |

## Setup

In PCP, launch it as a service from its definition, pinned to the newest
released image:

```bash
docker run --rm --pull always ghcr.io/kaperkunde/opencode-sessions-mcp:pcp-service
```

(`docs/pcp-service.yaml` is its source; the image that file names is an older
one.) The variables:

| Variable                 | What                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `GATEWAY_BASE_URL`       | The OpenAI-compatible address (required).                                                                                |
| `GATEWAY_API_KEY`        | The gateway's key, a secret. Only the proxy sends it.                                                                    |
| `GATEWAY_NAME`           | Its name in messages (`orq`); `gateway` when unset.                                                                      |
| `DEFAULT_MODEL`          | The model new sessions use (required), as the catalogue names it. One with tool calling.                                 |
| `MODELS`                 | The gateway's models, comma-separated, listed whatever its `/models` says.                                               |
| `DISCOVER_MODELS`        | `on` (default) adds what the gateway's `/models` lists; `off` keeps to `MODELS` and `DEFAULT_MODEL`.                     |
| `GATEWAY2_NAME` (to `4`) | A second (third, fourth) gateway: its name, the prefix of its models' ids (`featherless/moonshotai/Kimi-K3`).            |
| `GATEWAYn_BASE_URL`      | Its address.                                                                                                             |
| `GATEWAYn_API_KEY`       | Its key, a secret, held by the proxy alone.                                                                              |
| `GATEWAYn_MODELS`        | Its models, as it names them.                                                                                            |
| `GATEWAYn_DISCOVER`      | `on` adds the tool-capable models its `/models` lists; `off` (default) keeps to `GATEWAYn_MODELS`.                       |
| `PRICES`                 | `model=input/output` in USD per million tokens, comma-separated; wins over a gateway's own.                              |
| `MODEL_LIMITS`           | `model=context/output` in tokens, comma-separated; wins over a gateway's. Without either, 128000/8192.                   |
| `PROBE_MODELS`           | `on` tries each model with one small tool call at start and lists only those that call it (`DEFAULT_MODEL` always).      |
| `PERMISSION_MODE`        | `edits` (default: shell, web and outside-the-worktree ask), `ask` (edits and most PCP tools too), `auto` (nothing asks). |
| `PCP_MCP_URL`            | PCP's streamable HTTP MCP address (https), for PCP's tools in sessions. With `PCP_MCP_TOKEN`, or neither.                |
| `PCP_MCP_TOKEN`          | The token for it, a secret. Only the proxy sends it. PCP fills in both once you give the service access (below).         |
| `WORKSPACE_REPO`         | `owner/name`, cloned at start.                                                                                           |
| `MCP_AUTH_TOKEN`         | PCP makes it. `MCP_ALLOWED_HOSTS` only off loopback.                                                                     |

### Repositories a session adds itself

`start_session` needs no `repo`. Without one the session starts at once in an
empty folder of its own, and can talk, search and use PCP's tools. opencode's
MCP server `session` (`src/session-tools.ts`, served by this server on the
loopback proxy) gives every session two tools:

- `session_add_repository` (`repo`, and if wanted `branch` and
  `environment_id`): a git worktree in the session's folder, on a branch
  `ocs/<name>`, by the same steps as a start's: the clone, the environment's
  setup script, its toolchain check. Once for each repository. What fails is
  the tool's answer, and the session goes on.
- `session_list_environments`.

Without `branch` it is the repository's default branch. Without
`environment_id` it is the environment the session was started in (when it
started without a repository), else the one the repository last had in another
session, else `default`. An environment's setup script runs in each repository
added, not in the empty folder.

The session's working directory stays as it is (checked with opencode 2.7.0):
search, reading and editing reach into the worktrees unasked, and opencode
loads a repository's `AGENTS.md` at the first file read there. A session that
started on a repository has its added ones in `sessions/<session id>`, outside
its directory: it gets a rule of its own that lets it in there, and the tool's
answer tells it to read their instructions, which opencode does not load there.

The session is the one opencode names in the call, never an argument; a
subagent adds to its main session, and a side question cannot. `get_session`
and `list_sessions` show what was added. In `ask` mode `session_add_repository`
asks first.

Archiving can be undone, so it leaves a session's files. `delete_session`
removes them with the session: its worktrees, changes that were not pushed
included, their `ocs/<name>` branches and its folder. The clone stays, for the
other sessions on that repository, and so does what a fork of the session still
works in, until the fork is deleted. One that is still working, or waits on a
permission or an answer, is not deleted: interrupt it first. If a file cannot be
removed, the session is gone all the same and the log says `workspace_left`.
opencode no longer counts a deleted session in `token_usage` over all.

### PCP's tools in sessions

With `PCP_MCP_URL` and `PCP_MCP_TOKEN` set, opencode's config gets a remote MCP
server `pcp` (no OAuth; its tools offered directly, not through opencode's Code
Mode), whose address is the egress proxy. The proxy sends MCP's streamable HTTP
to that one address with the token added, and follows no redirect. opencode
names the tools `pcp_search`, `pcp_execute_read` and so on.

`docs/pcp-service.yaml` marks the two as PCP's own (`pcp: address` and
`pcp: token`, document format 9, so PCP 0.8.1 or later). PCP offers the access
when you launch the service, or later on its page: you choose what it reaches,
and PCP makes a token for this service alone and fills in both. A service whose
two variables were filled in by hand needs that access too once it takes this
definition: PCP no longer passes a typed address on, and with a token but no
address the service does not start.

Anthropic's models refuse `allOf`, `anyOf` or `oneOf` at the top level of a
tool's input schema, and PCP's entry tools have an `allOf` there. So the proxy
makes each schema of a `tools/list` answer one plain object, and says what it
dropped in the tool's description; PCP still checks the arguments. Nothing
else on the route is changed.

| Mode    | PCP's tools opencode asks about                              |
| ------- | ------------------------------------------------------------ |
| `edits` | none: **PCP is the gate** (what the token may run, and asks) |
| `ask`   | all but `search`, `execute_read` and `run_read`              |
| `auto`  | none                                                         |

So give the token only what a session may do without this service asking. A
`/btw` side thread has the same tools. opencode's read-only `explore` subagent
is denied them in `edits` mode, as every tool it does not list. The proxy
passes a stream that says nothing for 5 minutes no longer; the client opens it
again.

### The catalogue of models

This server works out the models sessions may use when it starts
(`src/opencode/catalogue.ts`), and hands them to opencode with their limits and
prices; opencode discovers none itself. For each gateway: every model its list
names (`MODELS`, `GATEWAYn_MODELS`) and `DEFAULT_MODEL`, whatever its `/models`
says; with discovery on, what its `/models` adds (only the models it marks for
tool use, where it marks them, at most 200); each model's own record where the
gateway has one (`GET /models/<id>`: context, tool use, image input, price);
and with `PROBE_MODELS=on`, one tiny tool call per model (16 tokens at most,
two at once on each gateway, a pass or a clear failure kept for the
container's life; a gateway that refuses one, out of credit say, is said once
and its models are listed untried). A 429 is tried again after a short wait,
honouring `Retry-After`, only in the first 15 s of the start. A model left out
because it could not be tried (one not marked for tools, that got no clear
answer) is tried again in the background, over about four hours, and listed
once it passes; opencode's config has it from the start.
Every model gets a context window and a longest answer: the
owner's `MODEL_LIMITS`, else the gateway's record, else 128000 and 8192; an
answer is at most a quarter of the context (never below 2048), so a prompt and
its answer fit. A model under 64k tokens of context is marked small for agent
work: opencode's own prompt takes a good part of it. A model a gateway
marks as not for tools is left out unless a probe passes; what was left out is
in `list_models`'s note. The main gateway's models keep their ids as it names
them; another gateway's carry its name in front, and the proxy sends each to
its own gateway with its own key.

### Changing the models while it runs

`MODELS`, `DEFAULT_MODEL` and the other variables are read at start. To change
the models without making the container again, which would stop every session
(`src/model-changes.ts`, `src/model-tools.ts`):

- `add_model` (`gateway`, `model`, and if wanted `limits` and `price`): a model
  of a gateway that is set up. It is looked up (its record, else the gateway's
  list) and tried with the same tiny tool call as `PROBE_MODELS`, whatever that
  is set to. One the gateway does not take, or that calls no tool, is not
  added. One that could not be tried (a 429, still loading) is added, and said
  to be untried, only when the gateway lists it. Again for a model in the list,
  it looks it up again and replaces its limits and price.
- `remove_model` (`id`): also one that the variables name. Not the default.
- `set_default_model` (`id`): for new sessions, and for running ones that never
  chose a model (opencode asks for the default at each step).
- `reset_models`: drops all of these changes.

**Which wins.** The changes do, over the variables, for the same model and for
the default: a removed model stays away though `MODELS` names it, until
`add_model` or `reset_models` brings it back. What `add_model` was not given
comes from `MODEL_LIMITS` and `PRICES`, then the gateway. `list_models`'s note
says what was changed. `reset_models` is the way back to the variables alone.

They are kept in `/data/state/models.json`, out of the agent's reach, and
survive a restart and a new container on the same volume. A change whose
gateway is no longer set up is kept but not used; without its default,
`DEFAULT_MODEL` is used. No tool takes an address or a key.

opencode watches its config file and takes a new one up within a second, while
turns, commands and permission prompts go on (checked with 2.7.0; its
`POST /api/location/reload` would cancel the prompts, so it is not used). A
change counts once opencode shows it; else all is put back. A session that uses
a removed model keeps its conversation: its next step fails, and it is
`stalled` with a note to choose another.

A session does not get these tools, and with `MCP_AUTH=off` they are not
served at all, as its shell reaches this port too. If you give sessions access
to PCP, do not let that token use this service's own tools there.

### A gateway's refusals

A gateway's refusal (401, 402 out of credit, 403, 429) is answered by the proxy
in its own words, naming the gateway; a session that ends on one is `stalled`
with that note, and one opencode is retrying shows it as `pending_note` while it
works.

### ORQ

```
GATEWAY_BASE_URL=https://my.orq.ai/v3/router
GATEWAY_API_KEY=<your ORQ API key, as a PCP secret>
GATEWAY_NAME=orq
MODELS=anthropic/claude-sonnet-5-6,anthropic/claude-opus-5-6,openai/gpt-5.4-mini
DISCOVER_MODELS=off
DEFAULT_MODEL=anthropic/claude-sonnet-5-6
PRICES=anthropic/claude-sonnet-5-6=2/10,anthropic/claude-opus-5-6=4/20
PROBE_MODELS=on
```

ORQ's router is OpenAI-compatible (`/chat/completions` with streaming, tool
calls and a final usage chunk), takes `Authorization: Bearer <key>`, and names
models `provider/model`. Its `/models` lists only the models shared with the
key's project, ids only (no prices or limits), and routes models it does not
list: name the ones to offer in `MODELS`. A model routes only once it is
enabled in the workspace's Model Garden. Prices are on ORQ's Models page, not
in its API: give them in `PRICES` for costs. A spent budget
is a 429, which a session reports as a gateway failure. OpenAI reasoning models
through `/chat/completions` with tools need `reasoning_effort: "none"` there;
choose a non-reasoning model as the default for now (`PROBE_MODELS=on` leaves
out one that refuses tools there).

### Featherless, as a second gateway

```
GATEWAY2_NAME=featherless
GATEWAY2_BASE_URL=https://api.featherless.ai/v1
GATEWAY2_API_KEY=<your Featherless API key, as a PCP secret>
GATEWAY2_MODELS=moonshotai/Kimi-K3,moonshotai/Kimi-K2.7-Code,deepseek-ai/DeepSeek-V4-Flash
```

Featherless serves each model's record (`/models/<id>`: context,
`max_completion_tokens`, `tool_use`, prices), so its models need no `PRICES` or
`MODEL_LIMITS`. It answers Node's own user agent with 404, so every request to
a gateway carries this server's (`opencode-sessions-mcp/<version>`). Its `/models` lists
tens of thousands of models: keep `GATEWAY2_DISCOVER` off and name them. Out of
credit is a 402, which the session and `session_status` report as
`The gateway featherless is out of credit`.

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

- **The gateway keys never enter opencode.** opencode's tools run with
  opencode's environment, and an environment variable there is one the model
  can print (checked: with the key and `OPENCODE_PASSWORD` in opencode's
  environment, both showed in the agent's shell). So opencode talks to an
  egress proxy on 127.0.0.1 with a placeholder; the proxy, inside this server,
  adds the key of the gateway the path names (`/v1` the main one,
  `/g/<name>/v1` another). The agent can send requests through it (it can spend), never
  read the key.
- **Nor does PCP's token.** It is added by the same proxy, on `/pcp/mcp`
  alone. The agent can send requests there, from its shell too, without
  opencode's permission rules (it can use what PCP lets the token do), never
  read the token. PCP's own rules for the token are the boundary.
- **No password is handed to opencode.** opencode makes its own and prints it
  once; this server reads it from opencode's output.
- **Two users.** The container starts as root, writes opencode's config
  (`/etc/opencode/opencode.json`, opencode's system config), starts opencode as
  uid 10002, and goes on as uid 10001, which may write that config again when
  the models change. The agent's shell cannot read this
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
(the gateways and PCP, also for the catalogue's requests at start) dial out; `src/http.ts` and the proxy listen; only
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
(`describeBackend`, and the `self_hosted` profile) against a fake opencode;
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
(`main`, `sha-<commit>`), a `v1.2.3` tag publishes `1.2.3`; signed with cosign
and attested.

On `main`, once the signature is verified, `kk-service-release` (from
`@kaperkunde/config`) publishes `docs/pcp-service.yaml` with `image` set to the
new digest, as a small image that prints it. Only when that reads back right
without a sign-in do `latest` and `pcp-service` move; if the step fails before
that, both still name the previous release. To read the definition:

```bash
# the newest release
docker run --rm --pull always ghcr.io/kaperkunde/opencode-sessions-mcp:pcp-service
# the release of one commit on main
docker run --rm ghcr.io/kaperkunde/opencode-sessions-mcp:pcp-service-sha-<commit>
```

The image it names is the signed one: `.github/workflows/image.yml` has the
commands that check it.
