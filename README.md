# dsh-multihost

English | [中文](README.zh.md)

Aggregate multiple dsh hosts into a single frontend: workspaces and sessions from local and remote hosts all live in the same official sidebar, while remote sessions keep running on their own hosts.

## UI Preview

Local and remote workspaces are grouped by host in the local dsh frontend:

![Official sidebar: workspaces and sessions grouped by host](assets/screenshot-1.png)

Remote hosts are added and managed in Settings:

![Settings → Remote hosts: host status cards and the Add button](assets/screenshot-2.png)

## Compatibility

| Item | Requirement |
| --- | --- |
| DeepSeek Harness (local) | `>=0.3.0-0 <0.4.0-0` |
| Host form | DSH Desktop and `dsh web` |
| Remote | dsh `>=0.3.0-0 <0.4.0-0` on a directly reachable host |

## Installation

### From the plugin marketplace

1. Install the dshmarket plugin: **Plugins → Add plugin**, enter `dshmarket`, click **Install**, then **Enable now**. (On CLI-managed `dsh web` hosts, you can also run `dsh plugin --profile <profile> add dshmarket` or install from the GitHub source `github:dsh-market/dsh-market`; on DSH Desktop, use the app UI, because the desktop profile is managed by the app.)
2. Open **Plugins → Plugin Market**
3. Search for `dsh-multihost` and install it

### From GitHub

1. Open DSH Desktop → sidebar **Plugins** → top-right **Add plugin**
2. Enter the repository URL `https://github.com/observer130/dsh-multihost` and click **Install**
3. After installation, click **Enable now**; the plugin is active once workspaces appear grouped by host in the sidebar (e.g. a "This machine" group or a remote host name)

### From a repository directory (for development)

1. Sidebar **Plugins** → top-right **Add plugin**
2. Enter the absolute path to this repository
3. After installation, click **Enable now**

### Upgrading from dsh-peerbar

The package was renamed from `dsh-peerbar` to `dsh-multihost`, and versioning restarted at 0.1.0. Plugins are indexed by package name, so an in-place upgrade is not possible: remove the old plugin on the **Plugins** page, then install this repository again. Host entries are read from `~/.dsh/dsh-peerbar.json` when the new file is absent, and saved to `~/.dsh/dsh-multihost.json` afterwards; tokens do not need to be re-entered.

## Usage

1. Start dsh web on the remote host, then get its URL and access token (the string after `?token=` in the startup URL)
2. Go to **Settings → Remote hosts**, click **Add**, and enter a name, origin (e.g. `https://dsh.example.com:3080`), and access token
3. If the remote uses a self-signed certificate, also check **Skip certificate check (self-signed LAN only)** in the Add form
4. To open the remote dsh Web UI in your default browser, click the host's address on the **Remote hosts** page; the URL carries the saved access token (the address is not clickable until a token is saved)

## Notes

- **Write operations run on the remote host**: sending messages, stopping, renaming, archiving/pinning, forking, creating/deleting workspaces, etc.
- **Credentials are stored locally**: the token and the exchanged cookie are stored in `~/.dsh/dsh-multihost.json` (mode 0600) and are not returned in API responses. **Open in browser** is the only feature that hands the saved token to the local browser: the host composes a remote URL containing the token and opens it in the default browser
- **Self-signed certificates**: untrusted certificates are rejected by default. For a self-signed certificate on the LAN, check **Skip certificate check (self-signed LAN only)** for that host; intranet use only.
- **Direct connectivity required**: no relaying or NAT traversal; only same-subnet or directly reachable addresses are supported
- **Automation tasks are local-only**: remote scheduled tasks are not listed, rescheduled, or deleted through the plugin; manage them in the remote UI
