# syntax=docker/dockerfile:1
#
# opencode-sessions-mcp: an MCP server (Streamable HTTP at /mcp, GET /health)
# for self-hosted agent sessions on opencode, against any OpenAI-compatible
# gateway, with opencode pinned beside it.
#
# It starts as root and gives root up at once: opencode (and so the agent's
# shell) runs as uid 10002, this server goes on as uid 10001, so the agent
# cannot read the gateway key or the MCP token (README.md, "Security").
# Everything it keeps is in /data (a named volume).
#
#   docker run -d --name opencode-sessions -p 127.0.0.1:8080:8080 \
#     -v opencode-sessions:/data -e MCP_AUTH_TOKEN \
#     -e GATEWAY_BASE_URL=https://my.orq.ai/v3/router -e GATEWAY_API_KEY \
#     -e DEFAULT_MODEL=openai/gpt-5.4-mini \
#     ghcr.io/kaperkunde/opencode-sessions-mcp@sha256:<digest>

ARG NODE_IMAGE=docker.io/library/node:24.22.2-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8
ARG PNPM_VERSION=10.33.0
# Keep in step with scripts/opencode.env (CI checks they agree).
ARG OPENCODE_VERSION=2.7.0
ARG OPENCODE_SHA256_X64_MUSL=36e0e3b5ab6675c37cbbb5311b46c295526e64d3bff998725e2dffe44f352383
ARG OPENCODE_SHA256_ARM64_MUSL=f20b75477ccf5240b260adece64540e8b597f7999ee1ff7c0eee8fa029814202

# ---- build: compile TypeScript -----------------------------------------------
FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION
RUN npm install -g --no-update-notifier "pnpm@${PNPM_VERSION}"
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ---- deps: production dependencies only, exactly as locked -------------------
FROM ${NODE_IMAGE} AS deps
ARG PNPM_VERSION
RUN npm install -g --no-update-notifier "pnpm@${PNPM_VERSION}"
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# ---- opencode: the release archive, checked against its pinned sha256 ---------
FROM ${NODE_IMAGE} AS opencode
ARG TARGETARCH
ARG OPENCODE_VERSION
ARG OPENCODE_SHA256_X64_MUSL
ARG OPENCODE_SHA256_ARM64_MUSL
WORKDIR /oc
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) asset=opencode-linux-x64-musl.tar.gz; want="$OPENCODE_SHA256_X64_MUSL" ;; \
      arm64) asset=opencode-linux-arm64-musl.tar.gz; want="$OPENCODE_SHA256_ARM64_MUSL" ;; \
      *) echo "No opencode build for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    wget -q -O "$asset" \
      "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/${asset}"; \
    echo "$want  $asset" | sha256sum -c -; \
    tar -xzf "$asset" opencode; \
    install -m 0755 opencode /oc/opencode-bin; \
    rm -f "$asset" opencode

# ---- runtime -------------------------------------------------------------------
FROM ${NODE_IMAGE}
ARG OPENCODE_VERSION
LABEL org.opencontainers.image.source="https://github.com/kaperkunde/opencode-sessions-mcp" \
      org.opencontainers.image.description="Self-hosted agent sessions on opencode over MCP for PCP, against any OpenAI-compatible gateway" \
      org.opencontainers.image.licenses="MIT" \
      gg.pcp.opencode.version="${OPENCODE_VERSION}"

# What the agent works with: git (clones, worktrees), ripgrep (opencode's
# search), bash, and the C++ runtime opencode's musl build links. From the
# base image's Alpine release (the image is pinned by digest). Then no
# package manager at run time: apk, npm, npx, corepack and yarn go.
RUN apk add --no-cache git ripgrep bash libstdc++ libgcc ca-certificates \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
        /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && adduser -D -u 10001 -h /nonexistent -s /sbin/nologin ocs \
    && adduser -D -u 10002 -h /data/home -s /bin/bash agent \
    && mkdir -p /data /etc/opencode/xdg \
    && rm -f /sbin/apk && rm -rf /etc/apk /lib/apk /var/cache/apk

COPY --from=opencode /oc/opencode-bin /usr/local/bin/opencode
WORKDIR /app
COPY --from=deps /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json LICENSE ./
RUN opencode --version | grep -qx "opencode v${OPENCODE_VERSION}"

ENV NODE_ENV=production \
    DATA_DIR=/data \
    OPENCODE_BIN=/usr/local/bin/opencode \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=8080

VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1

CMD ["node", "dist/main.js"]
