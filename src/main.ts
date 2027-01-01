import { opencodeBackend, workName } from "./backend.ts"
import { ConfigError, loadConfig } from "./config.ts"
import { Environments } from "./environments.ts"
import { SERVER_VERSION, createMcpHttpServer } from "./http.ts"
import { OpencodeClient } from "./opencode/client.ts"
import {
  dropTo,
  isRoot,
  layout,
  prepare,
  startOpencode,
  waitReady,
  writeSettings,
} from "./opencode/process.ts"
import { buildCatalogue, type CatalogueModel } from "./opencode/catalogue.ts"
import { startEgressProxy } from "./opencode/proxy.ts"
import { opencodeSettings } from "./opencode/settings.ts"
import { createLogger } from "./log.ts"
import { ModelChanges } from "./model-changes.ts"
import { modelTools } from "./model-tools.ts"
import { ModelIds, providerOf } from "./models.ts"
import { Repositories } from "./repositories.ts"
import { sessionToolsHandler } from "./session-tools.ts"
import { Workspaces } from "./workspaces.ts"

/**
 * Starts the service: the egress proxy (which alone holds the gateways'
 * keys, and PCP's token), the catalogue of models, opencode beside it as the agent's user, then the MCP door as this
 * server's own user. The order matters: the key and the MCP token are read
 * while root, opencode gets neither, and root is given up before the first
 * request is served.
 */

const logger = createLogger()

let config
try {
  config = loadConfig()
} catch (error) {
  if (error instanceof ConfigError) {
    logger.error("config_invalid", { message: error.message })
    process.exit(2)
  }
  throw error
}

if (!config.authToken)
  logger.warn("mcp_auth_off", {
    message: "MCP_AUTH=off: anything that reaches the port can use the tools.",
  })
for (const gateway of config.gateways)
  if (!gateway.apiKey)
    logger.warn("gateway_key_unset", {
      gateway: gateway.name,
      message: "No API key: requests go to this gateway without one.",
    })

const dirs = layout(config.dataDir)
const users = isRoot()
  ? { agent: config.agentUid, service: config.serviceUid }
  : undefined
// Set once opencode answers; opencode lists the tools before that.
const late: { repositories?: Repositories } = {}
const environments = new Environments(dirs.state)
const proxy = await startEgressProxy({
  gateways: config.gateways,
  mcp: config.pcp,
  sessionTools: sessionToolsHandler({
    repositories: () => late.repositories,
    environments,
    logger,
  }),
  logger,
})
const ids = new ModelIds(config.gateways)
const catalogue = await buildCatalogue({
  gateways: config.gateways,
  defaultModel: config.defaultModel,
  prices: config.prices,
  probe: config.probeModels,
  limits: config.limits,
  proxy,
  logger,
})
// What the owner changed with the tools, over the variables' catalogue.
const changes = new ModelChanges({
  gateways: config.gateways,
  defaultModel: config.defaultModel,
  prices: config.prices,
  limits: config.limits,
  catalogue,
  proxy,
  stateDir: dirs.state,
  logger,
})
const settings = (models: CatalogueModel[], defaultModel: string) =>
  opencodeSettings({
    providers: config.gateways.map((g, i) => ({
      providerID: providerOf(g, i),
      name: g.name,
      baseUrl: proxy.baseUrlOf(g.name),
    })),
    defaultModel: ids.toRef(defaultModel),
    models,
    permissionMode: config.permissionMode,
    pcpUrl: proxy.mcpUrl,
    sessionToolsUrl: proxy.sessionToolsUrl,
  })
const env = await prepare({
  layout: dirs,
  settings: settings(changes.configured, changes.defaultModel),
  users,
  env: process.env,
  logger,
})
// Nothing of ours in this process's environment from here on: what is
// needed was read into config.
for (const name of Object.keys(process.env))
  if (/^(GATEWAY[0-9]*_API_KEY|MCP_AUTH_TOKEN|PCP_MCP_TOKEN)$/.test(name))
    delete process.env[name]

const opencode = await startOpencode({
  bin: config.opencodeBin,
  cwd: dirs.workspaces,
  env,
  agentUid: users?.agent,
  logger,
})
opencode.child.once("exit", () => {
  // The engine's restart policy starts the service again.
  process.exit(1)
})
if (users) dropTo(users.service, logger)
// Models that could not be tried yet (PROBE_MODELS), without holding the start.
catalogue
  .retry()
  .catch(() => logger.warn("catalogue_retry_failed", { message: "gave up" }))

const client = new OpencodeClient(opencode.url, opencode.password)
await waitReady(async () => (await client.defaultModel()) !== null, logger)
changes.connect({
  client,
  write: async (models, defaultModel) => {
    await writeSettings({
      layout: dirs,
      settings: settings(models, defaultModel),
      users,
    })
  },
})

const workspaces = new Workspaces(client, dirs.workspaces, () =>
  workName(Date.now()),
)
const repositories = new Repositories(client, workspaces, environments)
late.repositories = repositories
const backend = opencodeBackend({
  client,
  workspaces,
  environments,
  repositories,
  logger,
  version: SERVER_VERSION,
  opencodeVersion: await client.version().catch(() => null),
  gateway: proxy.states,
  ids,
  catalogue: changes,
})

if (config.workspaceRepo) {
  const repo = config.workspaceRepo
  // Cloned ahead so the first session starts quickly; a failure only logs.
  workspaces
    .warm(repo)
    .then(() => logger.info("workspace_ready", { repo }))
    .catch(() => logger.warn("workspace_clone_failed", { repo }))
}

const server = createMcpHttpServer(
  config,
  {
    backend,
    healthy: async () => (await client.defaultModel()) !== null,
    extraTools: modelTools(changes),
  },
  logger,
)

server.listen(config.port, config.host, () => {
  logger.info("listening", {
    host: config.host,
    port: config.port,
    path: config.path,
  })
})

function shutdown() {
  opencode.child.kill("SIGTERM")
  void proxy.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
