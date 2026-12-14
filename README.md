# Shared Daemon for Codex

Use the official Codex VS Code extension and the ChatGPT mobile app with the same Codex conversation in WSL. This companion connects the editor to an existing Codex Remote Control daemon through its private Unix socket.

Shared Daemon for Codex is an independent community extension. OpenAI and Microsoft are separate from this project.

## Requirements

- VS Code 1.100 or later on Windows, connected to a trusted Linux x64 WSL workspace through Remote – WSL.
- The official Codex extension installed **in WSL**. This preview was tested with bundled Codex `0.173.0-alpha.4.1` and app-server daemon `0.174.0`. The tested range is bundled Codex `0.171.0` or later with a daemon of `0.172.0` or later on the same or a newer minor release. A pre-release bundle may also be one minor ahead, because the extension ships alphas of the next minor before it has a stable release: a `0.176.0-alpha` bundle is in range on `0.175.x`. The range is advisory. A pair outside it still connects, and the status bar shows a version notice.
- Codex CLI installed and signed in on the WSL host. The setup command can start the managed daemon and show the pairing code privately. [Codex CLI reference](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
- Node.js 22 or later available to the extension host. The extension uses the host's `PATH` or an explicit Node path.

The extension includes its launcher and transport bridge.

## Set up

1. Download the Linux x64 VSIX from the repository's Releases page. Open **Extensions: Install from VSIX…** in a VS Code **WSL** window and select the file. Use **Install in WSL** if prompted.
2. When active Codex work has finished, run **Shared Daemon for Codex: Set Up or Repair**. Review the detected CLI, Codex home, and version pair. The companion makes a private backup of Application settings before changing the executable override.
3. Select **Reload Window** after setup, then start a new Codex chat. Use **Pair Phone** if your phone has not been paired with this host.
4. On your phone, open **Codex** or **Remote** in ChatGPT, select the paired WSL host, and reply in the same chat. Leave VS Code open and send a follow-up there.

The executable setting applies to every window using the same Windows VS Code user data. Use isolated user data for each shared-daemon host and Dev Container when you also use Codex in other windows. Exclude `chatgpt.cliExecutable` from Settings Sync if you sync settings to other setups. [Isolate a VS Code instance](https://code.visualstudio.com/docs/configure/command-line#_isolating-vs-code-instances) · [VS Code Settings Sync](https://code.visualstudio.com/docs/configure/settings-sync)

The launcher starts the selected daemon when it is confirmed stopped. For phone access while VS Code is closed, open **Manage WSL Startup**. You can enable startup, disable it for the next boot, or schedule the service to use a different Codex home. These changes leave the running daemon available for active work. After a home change takes effect, set the same home in VS Code and run **Set Up or Repair** to switch the editor. If you configured `codex-daemon.service`, the companion offers to take over on the next WSL start. [WSL systemd lifecycle](https://learn.microsoft.com/en-us/windows/wsl/systemd)

## Commands

| Command | What it does |
| --- | --- |
| **Shared Daemon for Codex: Set Up or Repair** | Discovers the runtime, checks the versions, and sets up a launcher with rollback. |
| **Shared Daemon for Codex: Diagnose Connection** | Offers recovery actions, a redacted report, and a local timeline of daemon, bridge, container relay, and Remote Control checks. |
| **Shared Daemon for Codex: Check Compatibility** | Shows the bundled Codex, standalone CLI, and running daemon versions alongside the tested pair and the advisory tested range, with release and rollback actions. |
| **Shared Daemon for Codex: Manage WSL Startup** | Shows startup status, enables or disables startup, and schedules a different Codex home. |
| **Shared Daemon for Codex: Pair Phone** | Requests a short-lived pairing code from Codex on WSL. |
| **Shared Daemon for Codex: Prepare Dev Container** | Previews and saves a Git-ignored Compose profile for attaching a trusted container to the WSL daemon. |
| **Shared Daemon for Codex: Remove Local Dev Container Profile** | Removes the generated profile so you can reopen with the original configuration. |
| **Shared Daemon for Codex: Restore Previous Setting** | Restores the previous executable setting, including a custom override you had before enabling. |

Set `codexSharedDaemon.codexPath` or `codexSharedDaemon.nodePath` to an absolute path if VS Code cannot find a binary. Set `codexSharedDaemon.codexHome` to override `CODEX_HOME` from the extension host environment. The launcher stores those resolved selections and queries the selected daemon for its current socket. Run **Set Up or Repair** after changing any selection. If a version manager removes the saved Node or Codex CLI, the launcher falls back to the one on PATH; for Node it then tries the Node that runs the VS Code server, and for daemon commands the daemon's own managed Codex. The launcher follows updates of the official Codex extension: when VS Code moves it to a new folder, the launcher uses the folder that VS Code lists as installed. If an update moves the bundle outside the tested range, Codex still connects. The status bar shows **Shared Daemon** with an info icon, and **Diagnose Connection** names the pair. If a feature then fails, run `codex app-server daemon update` when Codex is idle, or use **Restore Previous Setting** until the daemon catches up. The launcher refuses only an unfamiliar way of starting the app-server, so a second app-server never writes to the same Codex home.

**Check Compatibility** links to the tested daemon release. Published packages can derive the companion releases page from their repository URL. For local builds, set `codexSharedDaemon.releasesUrl` if you have a release page. The connection timeline records the last observed status of the Remote Control relay when Codex reports it. Confirm actual phone access in the ChatGPT app.

## Dev Container preview

This opt-in workflow gives the selected container access to the WSL Codex daemon. Use it with a trusted Compose workspace on a local Docker host that can bind WSL paths. Commands, filesystem operations, and approvals run in the host daemon’s environment. Keep the project path identical on the host and in the editor so Codex can resolve file paths.

1. In the WSL workspace, enable startup through **Manage WSL Startup**, then run **Prepare Dev Container**. Review the diff and save the local profile. It adds a private, read-only socket-directory mount and a matching workspace mount for the selected Compose service. The shared configuration stays intact. The companion uses the repository’s existing Git ignore rules or adds a local exclusion for the generated profile.
2. Open the WSL workspace in a separate Windows VS Code user-data directory and select the configuration ending in **Shared Codex (local)** when reopening it in the container. For example, run this in Windows PowerShell after installing Remote – WSL and Dev Containers in that instance. Enter the actual distro and workspace path when prompted. [VS Code instance isolation](https://code.visualstudio.com/docs/configure/command-line#_isolating-vs-code-instances)

   ```powershell
   wsl --list --quiet
   $distro = [uri]::EscapeDataString((Read-Host 'WSL distro'))
   $folder = ((Read-Host 'Absolute WSL workspace path') -split '/' | ForEach-Object { [uri]::EscapeDataString($_) }) -join '/'
   $data = Join-Path $env:LOCALAPPDATA 'CodexSharedDaemonContainer'
   code --user-data-dir $data --new-window --folder-uri "vscode-remote://wsl+$distro$folder"
   ```

3. Install the official Codex extension and the companion VSIX in the container. Run **Set Up or Repair** and reload. If the mount is present but inaccessible, use **Diagnose Connection** to compare the relay’s owner UID with the container user. Configure the container to run VS Code as the matching user and rebuild.

Use **Restore Previous Setting** inside the isolated instance before running **Remove Local Dev Container Profile** from WSL. Then reopen with the original configuration. The companion rechecks the relay when the local profile starts, and the status bar shows where Codex tools run. When the daemon restarts, for example to install its scheduled update, the bridge reconnects and resumes the chats it had open. A turn the restart cut off shows as failed; send it again. If the daemon stays down for two minutes, reopen the chat when diagnostics reports readiness. [Dev Container mounts](https://code.visualstudio.com/remote/advancedcontainers/add-local-file-mount)

## Existing chats and rollback

A chat already held by a different app-server can be reopened here after that server releases it. Let active work finish in its original client. Codex still owns tool approvals, shell permissions, and thread locks.

Before removing this companion, run **Restore Previous Setting** and reload when Codex is idle. If you already removed it, open the Windows Application Settings JSON and remove `chatgpt.cliExecutable` or restore the value you used before. The companion saves a backup named `settings-before.jsonc` under its WSL extension storage before each edit. Treat these backups as private settings files.

The companion forwards protocol messages locally through an owner-only Unix socket. It uses the existing Codex daemon and remote pairing. It does not collect telemetry or send chat data to its publisher.
