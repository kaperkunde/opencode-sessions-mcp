import js from "@eslint/js"
import tseslint from "typescript-eslint"

// The egress rule: only src/opencode/client.ts (opencode on 127.0.0.1) and
// src/opencode/proxy.ts (the gateway) dial out, only src/http.ts and the
// proxy listen, and only src/opencode/process.ts starts a process (opencode
// itself; see README.md, "Where it connects"). A code convention checked
// by lint, not a sandbox.
const NETWORK = [
  "https",
  "http",
  "http2",
  "net",
  "tls",
  "dns",
  "dgram",
  "child_process",
  "worker_threads",
  "cluster",
  "inspector",
  "undici",
]

function restrictedImports(allowed = []) {
  const paths = []
  for (const name of NETWORK.filter((module) => !allowed.includes(module))) {
    const message =
      name === "http"
        ? "Only src/http.ts and the egress proxy serve."
        : name === "child_process"
          ? "Only src/opencode/process.ts starts a process."
          : `Only the opencode client and the egress proxy reach the network: no ${name} here.`
    paths.push({ name, message })
    if (name !== "undici") paths.push({ name: `node:${name}`, message })
  }
  for (const name of ["module", "node:module"]) {
    paths.push({
      name,
      importNames: ["createRequire"],
      message: "No createRequire: it loads modules past the import rules.",
    })
  }
  return ["error", { paths }]
}

const NETWORK_SOURCE = `^(node:)?(${NETWORK.join("|")})$`

const restrictedSyntax = [
  "error",
  {
    selector: `ImportExpression[source.type='Literal'][source.value=/${NETWORK_SOURCE}/]`,
    message: "Only the opencode client and the egress proxy reach the network.",
  },
  {
    selector: "ImportExpression:not([source.type='Literal'])",
    message: "No dynamic import of a computed name.",
  },
  {
    selector: "CallExpression[callee.name='require']",
    message: "No require: ES modules only.",
  },
]

const restrictedProperties = [
  "error",
  { object: "globalThis", property: "fetch", message: "No fetch." },
  { object: "global", property: "fetch", message: "No fetch." },
  { object: "globalThis", property: "WebSocket", message: "No WebSocket." },
  { object: "process", property: "binding", message: "No process.binding." },
  { object: "process", property: "dlopen", message: "No process.dlopen." },
]

const restrictedGlobals = [
  "error",
  {
    name: "fetch",
    message: "Only the opencode client and the proxy dial out.",
  },
  { name: "WebSocket", message: "Nothing here opens a WebSocket." },
  { name: "EventSource", message: "Nothing here opens an EventSource." },
  { name: "XMLHttpRequest", message: "Nothing here uses XMLHttpRequest." },
]

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      ".pcp/**",
      // Runs inside a PCP checkout (scripts/check-pcp-definition.sh).
      "scripts/pcp-check/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-restricted-imports": restrictedImports(),
      "no-restricted-syntax": restrictedSyntax,
      "no-restricted-properties": restrictedProperties,
      "no-restricted-globals": restrictedGlobals,
    },
  },
  {
    // opencode's HTTP API, on 127.0.0.1 only.
    files: ["src/opencode/client.ts"],
    rules: { "no-restricted-globals": "off" },
  },
  {
    // The egress proxy: listens on 127.0.0.1, dials the gateway.
    files: ["src/opencode/proxy.ts"],
    rules: {
      "no-restricted-imports": restrictedImports(["http"]),
      "no-restricted-globals": "off",
    },
  },
  {
    // opencode itself, with an argument list, never a shell.
    files: ["src/opencode/process.ts"],
    rules: { "no-restricted-imports": restrictedImports(["child_process"]) },
  },
  {
    // The MCP side: a server it listens with, never a request it makes.
    files: ["src/http.ts"],
    rules: { "no-restricted-imports": restrictedImports(["http"]) },
  },
  {
    files: [
      "test/**/*.ts",
      "test/**/*.mjs",
      "scripts/**/*.ts",
      "*.config.ts",
      "eslint.config.js",
    ],
    rules: {
      "no-restricted-globals": "off",
      "no-restricted-imports": "off",
      "no-restricted-syntax": "off",
      "no-restricted-properties": "off",
    },
  },
  {
    // The fake CLI is plain Node, run as a child process by the tests.
    files: ["test/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        setTimeout: "readonly",
        setInterval: "readonly",
      },
    },
  },
)
