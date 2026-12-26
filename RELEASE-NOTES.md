# Antigravity–Codex Bridge v0.3.0 (Windows Preview)

Coordinate work and exchange messages in both directions between Antigravity and existing Codex desktop chats.

## Changes

- Configure routine reports, normal turn endings, and interruptions independently. Apply exceptions to selected Codex chats.
- Deliver a watched turn's final answer to the requester when an explicitly requested report is missing. Recover eligible reports from wrapped native command output by checking the report, request, thread, and turn.
- Return the originating Antigravity conversation ID in wait results. Reject an unregistered ID before dispatch and allow a retry with the same arguments after registration.
- Reconnect the Windows desktop transport when the local registration file is missing and the original host is reachable. Keep the existing wait cursor during daily worker restarts.
- Limit repeated reminders for missing waits. A malformed status request returns a validation error without declaring the desktop offline.
- Shorten the plugin's MCP server name to `c` so qualified tool names fit Antigravity's limit. Update any automation that references the old `mcp_codex-conversation-bridge_coordinator_` prefix. The plugin ID is unchanged.

## Install or upgrade

Download the Windows ZIP and its SHA-256 file from Assets. Verify the checksum and follow the [English README](https://github.com/OverDustD7/antigravity-codex-bridge/blob/v0.3.0/README.md) or [简体中文说明](https://github.com/OverDustD7/antigravity-codex-bridge/blob/v0.3.0/README.zh-CN.md). You need Windows, Node.js 24 or later, and the official Codex and Antigravity clients.

New chats use native App Server permission defaults. Sidebar assignment can require confirmation in Codex. The preview shows reply notifications according to Windows settings. Full desktop installation on a fresh Windows account and integrated browser compatibility remain unverified.

The original bridge code and documentation are available under MIT. Codex, Antigravity, and Node.js are installed separately under their own terms.
