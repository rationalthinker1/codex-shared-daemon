# Changelog

## Unreleased

- Validate against bundled Codex 0.173.0-alpha.4.1 and app-server daemon 0.174.0.
- Follow updates of the official Codex extension. The launcher uses the folder VS Code lists in `extensions.json` once the saved bundle path is gone, so an extension update no longer requires Set Up or Repair.
- Replace the exact version match with a compatibility rule: bundled Codex 0.171.0 or later with a daemon of 0.172.0 or later on the same or a newer minor release. A bundle ahead of the daemon reports `codex app-server daemon update`.
- Make the version check advisory. A bundle and daemon outside the tested range still connect; Set Up, Diagnose, the status bar and the installer report a version notice instead of failing. The launcher still refuses an unfamiliar app-server launch command, which guards against a second writer.
- Accept a pre-release bundle one minor ahead of the daemon. The official extension ships alphas of the next minor before that minor has a stable release, so a 0.176.0-alpha bundle now runs on the 0.175.0 daemon instead of failing until 0.176.0 is published.
- In a Dev Container window that inherited the WSL launcher, reach the daemon through the shared socket with the container's own Node and use the container's own copy of the official extension.
- Survive a daemon restart. The daemon updates itself on a schedule and, after 60 seconds, forcibly restarts and drops every connection; the official extension treated that as fatal and showed "ChatGPT hit a snag" until the window was reloaded. The bridge now waits up to two minutes for the daemon to return and rejoins it: it replays the client's handshake and resumes the threads the client was following. Requests the old daemon never answered get an error reply, its open approval prompts are resolved, and a turn it cut off is reported as failed. More than three restarts in ten minutes still ends the session.
- Survive a version manager removing the saved Node or Codex CLI. mise upgraded Node 24.21.0 to 24.24.0 and deleted the old folder, and the launcher stopped with `node-missing`. The launcher now falls back to Node 22 or later on PATH, then to the Node that runs the VS Code server. Daemon commands fall back to `codex` on the saved PATH, then to the daemon's own managed package in `$CODEX_HOME/packages/app-server-daemon/current`.
- `scripts/setup-wsl.sh` with no arguments is interactive: it finds the VS Code settings files and the bundled Codex, offers to start the daemon, and prints the equivalent command. `--list` shows what it detects and `--original` is optional.

## 0.1.0

- Package the WSL launcher and Unix WebSocket bridge as a standalone VS Code companion.
- Add commands to enable the bridge, check the version pair, and restore the previous executable setting.
- Save a private Application settings backup before each edit.
- Validate against bundled Codex 0.171.0-alpha.13.2 and app-server daemon 0.172.0.
- Discover executables and the daemon socket on the selected host, with automatic start on demand for a stopped daemon.
- Add connection diagnostics, optional WSL user startup, and a trusted Compose Dev Container preview.
- Add a version comparison panel, WSL startup controls, a local connection timeline, and removable Git-ignored Dev Container profiles.
