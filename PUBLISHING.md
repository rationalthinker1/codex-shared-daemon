# Publish Shared Daemon for Codex

The GitHub release target is a Linux x64 VSIX for Windows + WSL. The Dev Container workflow is an opt-in preview for trusted local Compose workspaces. The package contains the launcher, bridge, host startup runtime, and third-party notices.

## Build and verify

Run from a clean checkout with Node.js 22 or later and Codex CLI `0.174.0` available for the integration test. Use `CODEX_TEST_BIN` to select an explicit Codex executable. The integration test uses a disposable Codex home and a loopback model fixture.

```sh
npm ci
npm test
npm run test:integration
npm run package
cd release
unzip -t codex-shared-daemon-0.1.0.vsix
sha256sum codex-shared-daemon-0.1.0.vsix > codex-shared-daemon-0.1.0.vsix.sha256
```

The **Test and package** GitHub Actions workflow runs these checks and uploads the VSIX and checksum for the supported `0.174.0` job. It also probes the previous `0.172.0` daemon as an experimental integration job. Approve a new pair only after checking the official VS Code bundle and passing the same end-to-end smoke tests. Take the release file from the successful supported workflow run for the commit you intend to tag.

## Test the exact VSIX

1. Install the VSIX in an isolated Windows VS Code instance connected to a fresh WSL distro. Verify a new user can install the official extension with bundled Codex `0.173.0-alpha.4.1` and daemon `0.174.0`. Validate a new pair before changing the tested versions or the compatibility rule in `src/launcher.ts`. Update the official extension in place and confirm that the existing launcher follows it without Set Up or Repair.
2. Run **Set Up or Repair** with a custom Codex home and a workspace path containing spaces. Open two windows and verify that they use one daemon. Pair a phone and send messages in both directions in a disposable chat.
3. Stop only the disposable daemon and verify the notice, timeline, and recovery. Enable startup through **Manage WSL Startup**, restart the disposable distro, and verify that it starts on boot. Schedule a different home and disable startup while the service is active. Check that both actions leave the active process available. Exercise a missing executable and an unsupported version pair, then verify rollback with the daemon down.
4. For the Compose pilot, review the local profile, rebuild in isolated user data, and connect from the container with the matching UID. Check that a harmless command runs on WSL. Restart the disposable host daemon and confirm that the container can reconnect without rebuild. Check the timeline when the mount is missing or the UID differs. Remove the local profile and confirm the shared configuration stays intact.

## Publish to GitHub

1. Confirm the GitHub owner, repository name, and MIT license. Add the public repository and issue tracker URLs to `package.json` and rebuild after the manifest change.
2. Review the original Git history and all files intended for upload. Keep private settings backups, logs, machine-specific notes, and generated packages outside tracked source. Review the current `.gitignore`. [GitHub import guide](https://docs.github.com/en/migrations/importing-source-code/using-the-command-line-to-import-source-code/adding-locally-hosted-code-to-github)
3. Push the reviewed source to the public repo. Tag the tested commit `v0.1.0` and attach its VSIX and SHA-256 checksum to a GitHub prerelease. Document the tested Codex versions and environments in the release notes. Verify that the README and download are accessible while signed out. [GitHub Releases guide](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

## Local development

Run `npm run diagnose -- --codex /path/to/codex --codex-home /path/to/state` to check an explicit daemon. The path flags are optional when the current host's environment supplies them. Share the redacted report from VS Code when opening an issue.
