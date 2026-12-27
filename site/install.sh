#!/bin/sh
# Downloads your TailwindPlus components to the place where the TailwindPlus MCP
# server looks for them. Run it again to update them.
#
#   curl -fsSL https://richardkmichael.github.io/tailwindplus-downloader/install.sh | sh
#
# The downloader asks for your TailwindPlus login and sends it only to TailwindPlus.
# It runs with Bun, which is downloaded to a temporary folder and removed afterwards.

set -eu

BUN_VERSION=1.4.2
REF="${TAILWINDPLUS_DOWNLOADER_REF:-latest}"

fail() {
  echo "Error: $*" >&2
  exit 1
}

# Everything is in a function, so a script that is cut off while downloading does nothing.
main() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "this script supports macOS and Linux. On Windows, use install.ps1 in PowerShell." ;;
  esac
  # The baseline builds also run on older Intel and AMD processors.
  case "$(uname -m)" in
    arm64 | aarch64) build="bun-$os-aarch64" ;;
    x86_64 | amd64) build="bun-$os-x64-baseline" ;;
    *) fail "Bun has no build for this processor: $(uname -m)" ;;
  esac
  command -v unzip >/dev/null || fail "unzip is required. Install it and try again."
  # The script itself arrives on standard input, so the login is read from the terminal. Its
  # own device is used, because on macOS Bun receives no input from /dev/tty.
  terminal="$(tty <&2)" || terminal="$(tty <&1)" ||
    fail "run this in a terminal, because it asks for your login."

  temporary="$(mktemp -d)"
  trap 'rm -rf "$temporary"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  echo "Preparing the downloader..."
  curl -fsSL -o "$temporary/bun.zip" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$build.zip"
  unzip -q "$temporary/bun.zip" -d "$temporary"

  data="${XDG_DATA_HOME:-$HOME/.local/share}/mcp-tailwindplus"
  # The session is saved here too, so an update may not need a login.
  mkdir -p "$data"
  chmod 700 "$data"
  cd "$data"
  TMPDIR="$temporary" BUN_INSTALL="$temporary/bun" BUN_INSTALL_CACHE_DIR="$temporary/cache" \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    "$temporary/$build/bun" x --bun "github:richardkmichael/tailwindplus-downloader#$REF" \
    --output=components.new.json --overwrite --no-save-credentials <"$terminal"
  # Replace the previous file only after a complete download.
  mv -f components.new.json components.json

  echo
  echo "Your components are ready: $data/components.json"
}

main
