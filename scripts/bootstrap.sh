#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

info()  { printf "${GREEN}✔${NC}  %s\n" "$1"; }
warn()  { printf "${YELLOW}⚠${NC}  %s\n" "$1"; }
error() { printf "${RED}✖${NC}  %s\n" "$1"; }

cd "$PROJECT_ROOT"

# ── Prerequisites ──────────────────────────────────────────────────────────────

printf "\n%s\n" "── Checking prerequisites ──"

if ! command -v node >/dev/null 2>&1; then
  error "node is not installed. Install Node.js >= 18: https://nodejs.org/"
  exit 1
fi

NODE_VERSION="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [ "$NODE_MAJOR" -lt 18 ]; then
  error "Node.js >= 18 is required (found v${NODE_VERSION})."
  exit 1
fi
info "node v${NODE_VERSION}"

if ! command -v npm >/dev/null 2>&1; then
  error "npm is not installed. It usually ships with Node.js."
  exit 1
fi
info "npm $(npm -v)"

# ── Install dependencies ───────────────────────────────────────────────────────

printf "\n%s\n" "── Installing dependencies ──"

npm install
info "npm install complete"

# ── Config file ────────────────────────────────────────────────────────────────

printf "\n%s\n" "── Configuration ──"

# The plugin reads a config file from the host's plugin data folder, from the open workspace,
# or from the path in HYDRADB_PLUGIN_CONFIG. Bootstrap cannot know the first two, and it must not
# write into the user's home folder before they install anything, so it makes config.json here
# and tells the user to name it in HYDRADB_PLUGIN_CONFIG.
CONFIG_PATH="$PROJECT_ROOT/config.json"
if [ ! -f "$CONFIG_PATH" ]; then
  cp config.example.json "$CONFIG_PATH"
  info "Created $CONFIG_PATH from config.example.json"
else
  info "$CONFIG_PATH already exists - skipping"
fi
# The file holds the API key: only its owner may read it, also when it is from an earlier run.
chmod 600 "$CONFIG_PATH"
# Single-quoted for the shell, so a path with spaces, $ or ` is pasted as plain text.
# The replacement lives in a variable: bash 3.2 (macOS) and bash 4+ quote a literal
# replacement string differently, so the inline form breaks paths containing a single quote.
ESCAPED_SINGLE_QUOTE="'\\''"
QUOTED_CONFIG_PATH="'${CONFIG_PATH//\'/$ESCAPED_SINGLE_QUOTE}'"

# ── Syntax check ───────────────────────────────────────────────────────────────

printf "\n%s\n" "── Running syntax check ──"

if npm run check; then
  info "Syntax check passed"
else
  warn "Syntax check had issues - review errors above"
fi

# ── Next steps ─────────────────────────────────────────────────────────────────

printf "\n%s\n" "── Next steps ──"
echo ""
echo "  1. Set your HydraDB credentials in the shell that starts Claude Code:"
echo "       export HYDRADB_API_KEY=\"your-api-key\""
echo "       export HYDRADB_DATABASE=\"your-database\""
echo "       export HYDRADB_COLLECTION=\"your-collection\"   # optional"
echo ""
echo "  2. Or put your values in the config file and point the plugin at it:"
echo "       export HYDRADB_PLUGIN_CONFIG=${QUOTED_CONFIG_PATH}"
echo ""
echo "  3. Install the plugin in Claude Code:"
echo "       /plugin marketplace add ${PROJECT_ROOT}"
echo "       /plugin install hydradb@hydradb"
echo ""
echo "  4. Restart Claude Code and run /hydradb:status. It must show configured: true."
echo ""
info "Bootstrap complete!"
