# Temporary copy: the shared Agent Sessions core

These files are claude-sessions-mcp's provider-neutral core (`src/core/`,
`src/mcp/`, `src/log.ts`) at commit d158563, copied unchanged so this
server serves the same MCP tools, rules and answers today.

They are being moved into `@kaperkunde/agent-sessions`
(kaperkunde/common-public). When that package is released, this folder goes,
the imports point at the package, and nothing here is edited in the
meantime: a change belongs upstream.
