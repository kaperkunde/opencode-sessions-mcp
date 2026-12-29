#!/bin/sh
# Downloads the pinned opencode for the tests (glibc, x64) into
# .opencode/bin/opencode, checked against its sha256 in scripts/opencode.env.
set -eu
cd "$(dirname "$0")/.."
. scripts/opencode.env
case "$(uname -m)" in
  x86_64) asset=opencode-linux-x64.tar.gz; want=$OPENCODE_SHA256_LINUX_X64 ;;
  *) echo "fetch-opencode.sh: tests fetch the linux x64 build only" >&2; exit 1 ;;
esac
mkdir -p .opencode/bin
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/$asset" \
  "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/${asset}"
echo "$want  $tmp/$asset" | sha256sum -c - >/dev/null
tar -xzf "$tmp/$asset" -C "$tmp" opencode
install -m 0755 "$tmp/opencode" .opencode/bin/opencode
.opencode/bin/opencode --version | grep -qx "opencode v${OPENCODE_VERSION}"
