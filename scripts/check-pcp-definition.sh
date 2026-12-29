#!/usr/bin/env bash
# Runs docs/pcp-service.yaml through PCP's own parser of a service document.
#
#   scripts/check-pcp-definition.sh <a PCP checkout with its dependencies
#                                    installed and its Prisma client made>
#
# The check (scripts/pcp-check/service-document.test.ts) is copied into the
# checkout for the run and removed after it, whatever happens.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
pcp="$(cd "${1:?usage: $0 <pcp checkout>}" && pwd)"
[ -f "$pcp/lib/core/repos/documents.ts" ] || {
  echo "$pcp is not a PCP checkout" >&2
  exit 2
}

work="$(mktemp -d)"
check="$pcp/lib/ocs-check-$$"
trap 'rm -rf "$work" "$check"' EXIT

yaml="$work/pcp-service.yaml"
cp "$here/docs/pcp-service.yaml" "$yaml"

mkdir "$check"
cp "$here/scripts/pcp-check/service-document.test.ts" "$check/"
cd "$pcp"
OCS_SERVICE_YAML="$yaml" pnpm exec vitest run "lib/$(basename "$check")"
