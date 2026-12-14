# dsh-multihost

English | [中文](README.zh.md)

Aggregate dsh from multiple hosts into a single frontend: local and remote workspaces/sessions live in the same official sidebar, and execution always stays on the remote host.

## UI Preview

Local and remote workspaces are grouped by host and shown in the local dsh frontend:

![Official sidebar: workspaces and sessions in three groups — Local / Studio / Office](assets/screenshot-1.png)

Remote hosts can be added and managed in Settings:

![Settings → Remote hosts: host status cards and the add button](assets/screenshot-2.png)

## Compatibility

| Item | Requirement |
| --- | --- |
| DeepSeek Harness (local) | `>=0.3.0-0 <0.4.0-0` |
| Host form | DSH Desktop and `dsh web` |
| Remote | dsh `>=0.3.0-0 <0.4.0-0` on a directly reachable host |

## Installation

### From the plugin marketplace

1. Install the dshmarket plugin: **Plugins → Add plugin**, enter `dshmarket`, click **Install**, then **Enable now** (CLI hosts can also use `dsh plugin --profile <profile> add dshmarket`, or install it from the GitHub source `github:dsh-market/dsh-market`)
2. Open **Plugins → Plugin Market** (dsh 0.2.1+; on earlier versions **Settings → Plugin Market**)
3. Search for `dsh-multihost` and install it

### From GitHub

1. Open DSH Desktop → sidebar **Plugins** → top-right **Add plugin**
2. Enter the repository URL `https://github.com/observer130/dsh-multihost` and click **Install**
3. After installation, click **Enable now**; once host-named groups (e.g. "Local / Studio / Office") appear in the sidebar, the plugin is active

### From a repository directory (for development)

1. Sidebar **Plugins** → top-right **Add plugin**
2. Enter the absolute path to this repository
3. After installation, click **Enable now**

### Upgrading from dsh-peerbar

The package was renamed from `dsh-peerbar` to `dsh-multihost`, and versioning restarted at 0.1.0. Plugins are indexed by package name, so an in-place upgrade is not possible: remove the old plugin on the **Plugins** page, then install this repository again. Host entries are read back from `~/.dsh/dsh-peerbar.json` on first run and saved to `~/.dsh/dsh-multihost.json` afterwards; tokens do not need to be re-entered.

## Usage

1. Start dsh web on the remote host, then get its URL and access token (the string after `?token=` in the startup URL)
2. Go to **Settings → Remote hosts** and add a Host: name, address (e.g. `https://dsh.example.com:3080`), access token
3. If the remote uses a self-signed certificate, enable "Skip certificate verification" (intranet only)

## Notes

- **Write operations run on the remote host**: sending messages, stopping, renaming, archiving/pinning, forking, creating/deleting workspaces, etc.
- **Credentials stay on the local machine**: the token and the exchanged cookie are stored in `~/.dsh/dsh-multihost.json` (mode 0600), and are never returned in plaintext in responses
- **Self-signed certificates**: untrusted certificates are rejected by default. For a self-signed certificate on the LAN, enable "Skip certificate verification" for that Host individually; intranet use only.
- **Direct connectivity required**: no relaying or NAT traversal; only same-subnet or directly reachable addresses are supported
