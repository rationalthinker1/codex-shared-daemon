#!/usr/bin/env bash
# Point a VS Code instance's Codex extension at the shared WSL daemon.
# Run with no arguments in a terminal to pick everything interactively.
set -euo pipefail

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)

usage() {
  cat <<'EOF'
For a packaged install, run Shared Daemon for Codex: Set Up or Repair in VS Code.

For manual development setup, run this from WSL:
  scripts/setup-wsl.sh                      interactive: finds the paths and asks
  scripts/setup-wsl.sh --settings PATH [--original PATH] [--codex PATH]
                       [--codex-home PATH] [--node PATH] [--dry-run]
  scripts/setup-wsl.sh --list               show what was detected, change nothing

--settings   A VS Code User/settings.json (Windows paths like C:\... are accepted).
             Repeat it to set up several instances in one run.
--original   The Codex executable bundled with the official extension. Detected from
             ~/.vscode-server/extensions when left out.
-i           Interactive even when other options are given.
EOF
}

die() { printf 'setup-wsl: %s\n' "$*" >&2; exit 2; }
note() { printf '%s\n' "$*" >&2; }

# --- Detection --------------------------------------------------------------

# A Windows environment variable as a WSL path, via interop. Fails quietly without it.
win_env() {
  command -v cmd.exe >/dev/null 2>&1 || return 1
  local value
  # cmd.exe reads stdin through interop; without </dev/null it eats the user's answers.
  value=$(cd /mnt/c 2>/dev/null && cmd.exe /d /c "echo %$1%" </dev/null 2>/dev/null | tr -d '\r') || return 1
  [[ -n $value && $value != "%$1%" ]] || return 1
  wslpath -u "$value" 2>/dev/null
}

# Windows AppData roots, one "local<TAB>roaming" pair per user profile.
appdata_roots() {
  local local_dir roaming_dir profile
  if local_dir=$(win_env LOCALAPPDATA) && roaming_dir=$(win_env APPDATA); then
    printf '%s\t%s\n' "$local_dir" "$roaming_dir"
    return
  fi
  for profile in /mnt/*/Users/*/; do
    case ${profile%/} in */Public|*/Default|*/Default\ User|*/All\ Users) continue ;; esac
    [[ -d ${profile}AppData ]] && printf '%s\t%s\n' "${profile}AppData/Local" "${profile}AppData/Roaming"
  done
}

# Candidate settings files, one "label<TAB>path" per line.
settings_candidates() {
  local local_dir roaming_dir dir name
  while IFS=$'\t' read -r local_dir roaming_dir; do
    for dir in "$local_dir"/CodexSharedDaemon*/User; do
      [[ -d $dir ]] && printf 'Isolated (%s)\t%s\n' "$(basename "$(dirname "$dir")")" "$dir/settings.json"
    done
    for name in "Code" "Code - Insiders"; do
      dir="$roaming_dir/$name/User"
      [[ -d $dir ]] && printf 'VS Code%s\t%s\n' "${name#Code}" "$dir/settings.json"
    done
  done < <(appdata_roots)
}

# The chatgpt.cliExecutable value in a settings file, or nothing.
override_of() {
  [[ -f $1 ]] || return 0
  grep -oE '"chatgpt\.cliExecutable"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -n 1 | sed -E 's/.*:[[:space:]]*"(.*)"$/\1/' || true
}

override_state() {
  local value
  value=$(override_of "$1")
  if [[ ! -f $1 ]]; then printf 'new file'
  elif [[ -z $value ]]; then printf 'not set up'
  elif [[ $value == "$project"/.local/* ]]; then printf 'set up, will refresh'
  else printf 'other override, installer will refuse'
  fi
}

# The official extension's bundled Codex, preferring the folder VS Code lists as installed.
find_bundle() {
  local ext folder candidate arch
  arch=$(uname -m)
  for ext in "$HOME/.vscode-server/extensions" "$HOME/.vscode-server-insiders/extensions"; do
    [[ -d $ext ]] || continue
    folder=""
    if [[ -f $ext/extensions.json ]]; then
      folder=$(node -e '
        const entries = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const hit = entries.filter((e) => e?.identifier?.id?.toLowerCase() === "openai.chatgpt").pop();
        if (hit?.relativeLocation) console.log(hit.relativeLocation);
      ' "$ext/extensions.json" </dev/null 2>/dev/null) || folder=""
    fi
    for candidate in ${folder:+"$ext/$folder/bin/linux-$arch/codex" "$ext/$folder"/bin/*/codex}; do
      [[ -x $candidate ]] && { printf '%s\n' "$candidate"; return; }
    done
    candidate=$(printf '%s\n' "$ext"/openai.chatgpt-*/bin/*/codex | sort -V | tail -n 1)
    [[ -x $candidate ]] && { printf '%s\n' "$candidate"; return; }
  done
  return 1
}

version_of() { "$1" --version </dev/null 2>/dev/null | head -n 1 || true; }

# Accept Windows paths too, and make the result absolute.
normalize_path() {
  local path=$1
  if [[ $path =~ ^[A-Za-z]:[\\/] || $path == \\\\* ]]; then
    path=$(wslpath -u "$path") || die "Cannot convert Windows path: $1"
  fi
  path=${path/#\~/$HOME}
  [[ $path == /* ]] || path="$PWD/$path"
  printf '%s\n' "$path"
}

daemon_env() { CODEX_HOME=${codex_home:-${CODEX_HOME:-$HOME/.codex}} "$@"; }
daemon_cli() { printf '%s\n' "${codex_cli:-$(command -v codex || true)}"; }
daemon_running() {
  local cli
  cli=$(daemon_cli)
  [[ -n $cli ]] || return 1
  daemon_env timeout 10 "$cli" app-server daemon version </dev/null 2>/dev/null | grep -q '"status":"running"'
}

# --- Arguments --------------------------------------------------------------

settings=()
original=""
codex_cli=""
codex_home=""
dry_run=0
interactive=0
list_only=0
extra=()

set_option() {
  case $1 in
    --settings) settings+=("$(normalize_path "$2")") ;;
    --original) original=$(normalize_path "$2") ;;
    --codex) codex_cli=$2; extra+=(--codex "$2") ;;
    --codex-home) codex_home=$2; extra+=(--codex-home "$2") ;;
    --node) extra+=(--node "$2") ;;
  esac
}

[[ $# -eq 0 && -t 0 && -t 1 ]] && interactive=1
if [[ $# -eq 0 && $interactive -eq 0 ]]; then usage; exit 0; fi

while (($#)); do
  case $1 in
    -h|--help) usage; exit 0 ;;
    -i|--interactive) interactive=1 ;;
    --list) list_only=1 ;;
    --dry-run) dry_run=1 ;;
    --settings|--original|--codex|--codex-home|--node)
      [[ $# -ge 2 && -n $2 ]] || die "$1 needs a value."
      set_option "$1" "$2"; shift ;;
    --settings=*|--original=*|--codex=*|--codex-home=*|--node=*)
      set_option "${1%%=*}" "${1#*=}" ;;
    --from|--folder|--open)
      die 'Open the desired workspace in WSL and run Set Up or Repair, or repeat with --settings and --original.' ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
  shift
done

mapfile -t candidates < <(settings_candidates)

if ((list_only)); then
  printf 'Settings files:\n'
  for entry in "${candidates[@]}"; do
    printf '  %-28s %s  [%s]\n' "${entry%%$'\t'*}" "${entry#*$'\t'}" "$(override_state "${entry#*$'\t'}")"
  done
  ((${#candidates[@]})) || printf '  none found\n'
  bundle=$(find_bundle || true)
  printf 'Bundled Codex: %s %s\n' "${bundle:-not found}" "${bundle:+($(version_of "$bundle"))}"
  cli=$(daemon_cli)
  printf 'Codex CLI:     %s %s\n' "${cli:-not found}" "${cli:+($(version_of "$cli"))}"
  printf 'Daemon:        %s\n' "$(daemon_running && echo running || echo stopped)"
  exit 0
fi

# --- Interactive choices ----------------------------------------------------

ask() { # prompt default -> reply
  local reply
  read -r -p "$1" reply || die "No answer; stopping."
  printf '%s\n' "${reply:-$2}"
}

yes_no() { # prompt default(y|n)
  local reply
  reply=$(ask "$1" "$2")
  [[ $reply =~ ^[Yy] ]]
}

choose_settings() {
  local i entry path picks pick
  note ""
  note "VS Code settings files:"
  for i in "${!candidates[@]}"; do
    entry=${candidates[i]}
    path=${entry#*$'\t'}
    note "$(printf '  %d) %-26s %s\n       [%s]' $((i + 1)) "${entry%%$'\t'*}" "$path" "$(override_state "$path")")"
  done
  note "$(printf '  %d) Enter another path' $((${#candidates[@]} + 1)))"
  picks=$(ask "Choose one or more, separated by spaces [1]: " 1)
  for pick in $picks; do
    if [[ $pick =~ ^[0-9]+$ ]] && ((pick >= 1 && pick <= ${#candidates[@]})); then
      settings+=("${candidates[pick - 1]#*$'\t'}")
    elif [[ $pick == "$((${#candidates[@]} + 1))" ]]; then
      path=$(ask "Path to User/settings.json (WSL or Windows form): " "")
      [[ -n $path ]] || die "No path given."
      settings+=("$(normalize_path "$path")")
    else
      die "Not a choice: $pick"
    fi
  done
}

if ((interactive)) && ((${#settings[@]} == 0)); then
  if ((${#candidates[@]} == 0)); then
    note "No VS Code settings files were found under Windows AppData."
    path=$(ask "Path to User/settings.json (WSL or Windows form): " "")
    [[ -n $path ]] || die "No path given."
    settings+=("$(normalize_path "$path")")
  else
    choose_settings
  fi
fi

if ((${#settings[@]} == 0)); then
  note "Pass --settings with a VS Code User/settings.json, or run with no arguments to choose."
  for entry in "${candidates[@]}"; do note "  found: ${entry#*$'\t'}"; done
  exit 2
fi

if [[ -z $original ]]; then
  original=$(find_bundle) || original=""
  if ((interactive)); then
    note ""
    if [[ -n $original ]]; then
      note "Bundled Codex: $original ($(version_of "$original"))"
      yes_no "Use it? [Y/n] " y || original=""
    else
      note "The official Codex extension was not found under ~/.vscode-server/extensions."
    fi
    if [[ -z $original ]]; then
      path=$(ask "Path to the bundled codex executable: " "")
      [[ -n $path ]] || die "No path given."
      original=$(normalize_path "$path")
    fi
  else
    [[ -n $original ]] || die "Could not find the official extension's codex. Pass --original."
    note "Using bundled Codex: $original"
  fi
fi
[[ -x $original ]] || die "Not an executable: $original"

if ! daemon_running; then
  cli=$(daemon_cli)
  [[ -n $cli ]] || die "The codex CLI is not on PATH. Install it or pass --codex."
  if ((interactive)) && yes_no "The Codex daemon is stopped. Start it now? [Y/n] " y; then
    daemon_env "$cli" app-server daemon start </dev/null >/dev/null || die "The daemon did not start. Run: codex app-server daemon start"
  elif ((!interactive)); then
    note "The Codex daemon is stopped; the installer will report it. Start it with: codex app-server daemon start"
  else
    die "Start the daemon with: codex app-server daemon start"
  fi
fi

# --- Run --------------------------------------------------------------------

if ((interactive)); then
  note ""
  note "Will set up:"
  for path in "${settings[@]}"; do note "  $path  [$(override_state "$path")]"; done
  note "  bundled Codex: $original"
  note ""
  note "Same thing without prompts:"
  command_line="scripts/setup-wsl.sh"
  for path in "${settings[@]}"; do command_line+=" --settings $(printf '%q' "$path")"; done
  command_line+=" --original $(printf '%q' "$original")"
  for arg in "${extra[@]}"; do command_line+=" $(printf '%q' "$arg")"; done
  note "  $command_line"
  if ((!dry_run)); then
    case $(ask "Install, dry run, or quit? [I/d/q] " i) in
      [Ii]*) ;;
      [Dd]*) dry_run=1 ;;
      *) note "Nothing changed."; exit 0 ;;
    esac
  fi
fi

npm --prefix "$project" run build </dev/null >&2

run_install() {
  local path
  for path in "${settings[@]}"; do
    node "$project/dist/settings.js" install --settings "$path" --original "$original" "${extra[@]}" "$@" </dev/null
  done
}

if ((dry_run)); then
  run_install --dry-run
  if ((interactive)) && yes_no "Dry run passed. Install for real now? [y/N] " n; then
    run_install
  fi
else
  run_install
fi
