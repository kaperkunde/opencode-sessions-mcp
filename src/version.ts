/** This server's version: in the MCP handshake, provider_info and the user agent the gateways see. */
export const SERVER_VERSION = "0.1.0"

/**
 * The user agent of every request to a gateway. Never Node's own: some
 * gateways refuse it (Featherless answers `undici` with 404 "Gone." on a
 * model's record).
 */
export const USER_AGENT = `opencode-sessions-mcp/${SERVER_VERSION}`
