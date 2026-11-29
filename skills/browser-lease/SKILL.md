---
name: browser-lease
description: 'Use the Ratchet browser lease for headless Chrome instead of starting a browser directly. Covers run, acquire, release, status, reap, and protected profiles.'
license: MIT
metadata:
  tags: "browser, chrome, automation, cleanup"
  category: "engineering"
---

# browser-lease

Use the lease for any headless browser work. It owns the process, hands back a debugging address, and cleans up when the session ends.

## The rule

Never run Chrome, Chromium, Edge, or a bundled headless browser directly. Do not pass a headless flag to a browser binary. Start through the lease.

For one command:

    ratchet browser run -- <command>

The command receives the browser address, the lease id and the temporary profile in its environment. Use the address with Playwright, chrome-devtools-mcp, or a raw CDP client. When the command exits, the lease is released and the temporary profile is deleted.

For a long task:

    ratchet browser acquire --purpose "..."
    ratchet browser release <lease-id>

Inspect and clean:

    ratchet browser status
    ratchet browser reap --dry-run
    ratchet browser reap

## Outside the lease

T3's internal browser and the preview tools are owned by the T3 app. The user's own Chrome is owned by the user. Never point the lease at them, never kill them, never delete their profiles.

## Protected profiles

The lease may delete only profiles it created under its own state directory. Treat these as read-only:

- T3 app data and its internal browser profile
- the user's Google Chrome profile
- any named project profile declared with `--profile`

A reap pass reports a browser outside the lease. It does not kill or delete it.

## If the lease is unavailable

Stop and report the error. Do not fall back to starting Chrome yourself. The sandbox denies direct browser execution, and the task close refuses a leftover browser or profile.

## Why

A browser started by a session dies with the session's cleanup, and a killed session leaves it running. The lease moves ownership outside the session, so the supervisor survives and reaps the browser. Direct launches are the leak this replaces.
