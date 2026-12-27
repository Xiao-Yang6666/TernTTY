<div align="center">
  <img src="icons/terntty.png" width="100" alt="TernTTY">
  <h1>TernTTY</h1>
  <p><strong>SSH for you. Per-device permissions for your AI agents.</strong></p>
  <p>
    <a href="https://github.com/Xiao-Yang6666/TernTTY/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Xiao-Yang6666/TernTTY?style=flat-square&color=37b898&label=download"></a>
    <a href="https://github.com/Xiao-Yang6666/TernTTY/actions/workflows/release.yml"><img alt="Desktop build" src="https://img.shields.io/github/actions/workflow/status/Xiao-Yang6666/TernTTY/release.yml?style=flat-square&label=desktop"></a>
    <a href="LICENSE"><img alt="MITNC-1.0" src="https://img.shields.io/badge/license-MITNC--1.0-7e8cda?style=flat-square"></a>
    <img alt="Rust and Tauri" src="https://img.shields.io/badge/Rust-Tauri_2-303743?style=flat-square&logo=rust">
  </p>
  <p><a href="README.md">简体中文</a> · English</p>
  <p><a href="https://github.com/Xiao-Yang6666/TernTTY/releases/latest">Download</a> · <a href="docs/guide.md">User guide (中文)</a> · <a href="https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md">Plugin SDK</a> · <a href="CONTRIBUTING.md">Contribute</a></p>
</div>

TernTTY is a Rust desktop terminal for SSH, SFTP and local shells. Browse remote files, forward a local port and check Linux host metrics without leaving a session. A local Model Context Protocol (MCP) server gives agents access to selected hosts under independent rules.

![SSH workspace with Linux metrics and a remote file browser](docs/images/workspace.png)

The current UI is in Simplified Chinese. Screenshots show the bundled frontend with synthetic hosts and sample output.

## Install

Choose a [release](https://github.com/Xiao-Yang6666/TernTTY/releases/latest) and compare its SHA-256 digest with `SHA256SUMS.txt`.

- **Windows x64** — installer or portable ZIP. Requires OpenSSH and WebView2. The portable build stores data next to the executable.
- **macOS** — choose the Apple silicon or Intel disk image. These builds use ad hoc signing and are not notarized.
- **Linux x64** — Debian package for Ubuntu 22.04 desktops with Secret Service and polkit.

Choose **新建 SSH** to add your first connection. Clicking a connected device returns to its session. Select **文件** to load SFTP on demand. Use the plus button for recent connections and local shells or `Ctrl + Shift + D` to split the pane.

## Everyday workflows

- Press **Ctrl + Shift + P** to search actions and save a named workspace. Restore tabs, splits, remote directories and Docker tabs without storing terminal output. **Ctrl + Shift + J** toggles focus mode.
- In Files, choose **Dual** to browse the SSH host on the left and this computer on the right. Drag files between panes or select several and use the transfer bar. Drag a folder between the two panes to copy its contents. Skip, rename or explicitly replace conflicting regular files. The transfer center supports cancellation and retry.
- Docker supports Compose groups, resource samples, live logs, case-sensitive and regular expression searches, and a second log snapshot. Scrolling up pauses the display. Click the new-lines indicator to resume.
- Mark production hosts to confirm multiline pastes. Reconnect on network loss is opt-in. Use the tmux action only on hosts that already have tmux installed.
- An English preview for primary controls is available under Settings → General → Language. Some dialogs and plugin messages remain in Chinese.

## Approve an agent request

Open the shield next to a device. Choose **只读** for read-only access and **逐次确认** to review every request. Enable **设置 → MCP 接入**, then copy the stdio or HTTP configuration into a trusted client. Keep its token private. Ask for `df -h` to try a read-only request.

![Review an MCP request alongside the terminal](docs/images/approval.png)

Devices are hidden from agents by default. Access levels control queries, file writes and service operations. Approval modes control when to ask. File overwrites and service changes always require approval. These rules apply only to requests made through TernTTY's MCP server.

## Updates, backups and plugins

Check for stable releases in Settings → General. The Windows installer supports confirmed restarts. Portable, macOS and Linux users can download verified packages for manual installation. The plugin center lists compatible updates.

The SSH toolbar keeps files, tunnels and Docker within reach even when the panel is collapsed. Drag to resize, dock on the right, float or maximize it. Edit remote YAML and other UTF-8 text files, preview Markdown, and combine log levels with text search. The plugin center opens over the current workspace.

Docker 1.2.1 adds container terminals and a two-pane file manager. MCP can list containers, analyze logs, manage files under the device root and control services. Overwrites and service changes always require approval. Interactive shells are desktop-only. Enable access per device in the plugin permissions. These tools are off by default and follow the device approval policy. See the [plugin SDK](https://github.com/Xiao-Yang6666/TernTTY-Plugins/blob/main/plugins/README.md) for the manifest and parameters.

Windows Setup creates a desktop shortcut by default. Background startup is opt-in. Upgrades preserve the two choices independently.

Encrypted backups support local storage, WebDAV, OneDrive, Google Drive, GitHub and Gitee. Cloud drives require desktop OAuth configuration. Use private repositories. Named workspaces, language, remote folder bookmarks and container stars are included. Restore merges additions and asks about conflicts. SSH passwords, private key contents, MCP tokens and plugin binaries stay out of the archive. Reinstall and authorize plugins separately.

Windows Setup and Portable builds use the signed `Portable.zip` for in-place replacement and restart after the update. Linux and macOS users manually install packages after checking SHA-256. For offline restore, fully exit the app, keep the database and all sidecar files together, validate the snapshot in an isolated directory, and never combine a new database with an old WAL. Credentials remain tied to the original system account, and a local safety snapshot is not a cross-device backup.

MCP exposes fixed templates and paths under each device root. Approval tickets default to 90 seconds and accept settings from 30 through 300 seconds, with at most 24 pending tickets. Device listings include environment and risk capabilities, while tray notifications open the approval page without approving a request. Network reconnect is off by default and retries at most three times after 3, 7 and 15 seconds. tmux sessions are isolated by pane key.

## Develop

Install stable Rust, Node.js 22 and [platform dependencies](docs/guide.md#发行包构建), then run `npm ci` and `npm run dev`. See [contributing](CONTRIBUTING.md), [plugin examples](https://github.com/Xiao-Yang6666/TernTTY-Plugins/tree/main/plugins/overview), [security](SECURITY.md) and the [MITNC-1.0 license](LICENSE).
