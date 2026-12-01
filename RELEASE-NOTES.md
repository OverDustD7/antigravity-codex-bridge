# Antigravity–Codex Bridge v0.2.2 (Windows Preview)

This update improves bidirectional coordination between the original Codex and Antigravity chats on Windows.

## Changes

- Keep receipt watches attached to later Codex turns and recover missed completions after a reconnect. A thread-specific inbox shows the native chat status when the desktop is reachable.
- Allow Antigravity to create a Codex chat with its initial handoff. If the desktop was unreachable or the project roots disagreed before creation, retry with the original request ID and arguments once that condition is resolved. Once accepted, a repeated request returns the same chat and turn.
- Report mismatches between saved and native project roots before sending work. New-chat results distinguish confirmed desktop sidebar assignments from pending ones, and approval notices link to the original Codex chat.
- Show a short Windows notification preview of Antigravity's latest visible reply when a Codex wait moves to the background. The optional quota-saving mode remains available for routine Codex receipts.

## Install or upgrade

Download the v0.2.2 Windows ZIP and its SHA-256 file from Assets. Verify the checksum and follow the upgrade steps in the [English README](README.md) or [简体中文说明](README.zh-CN.md). The preview uses Windows, Node.js 24 or later, and the official Codex and Antigravity clients.

New chats use the native App Server permission defaults. Sidebar placement can require confirmation in Codex. The bridge does not repair Codex's integrated browser ownership errors. The Windows notification preview requires Antigravity notifications to be enabled, and this preview does not link those notifications to the Antigravity chat.

The portable package was tested with an isolated Antigravity installation, and the bridge was tested with the local Codex App Server and a deterministic provider. Full desktop installation on a fresh Windows account remains unverified.

The bridge's original code and documentation are MIT-licensed. Codex, Antigravity, and Node.js are installed separately under their own terms.
