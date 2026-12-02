#!/usr/bin/env bash
set -euo pipefail

if [[ $# -eq 0 || ${1:-} == --help || ${1:-} == -h ]]; then
  cat <<'EOF'
For a packaged install, run Shared Daemon for Codex: Set Up or Repair in VS Code.

For manual development setup, start the Codex daemon and run this from WSL:
  scripts/setup-wsl.sh --settings PATH --original PATH [--codex PATH]
                      [--codex-home PATH] [--node PATH] [--dry-run]

Use the Application settings path from an isolated VS Code instance and the
actual Codex executable bundled with the official extension in that instance.
EOF
  exit 0
fi

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
for arg in "$@"; do
  case "$arg" in
    --from|--folder|--open)
      printf '%s\n' 'Open the desired workspace in WSL and run Set Up or Repair, or repeat with --settings and --original.' >&2
      exit 2
      ;;
  esac
done
npm --prefix "$project" run build
node "$project/dist/settings.js" install "$@"
