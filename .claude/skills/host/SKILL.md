---
name: host
description: Start the Firebase emulators and the Vite dev server on fake data, and print the URLs to open the app on this PC and on a phone over Tailscale. Use only when the user types /host.
disable-model-invocation: true
---

From the checkout the session is working in (a worktree when one is in use), run:

`powershell -NoProfile -File .claude/skills/host/host.ps1`

Show the user its update line, any notes and the URLs. When they say "stop the server", run it again with `-Stop`.

If it prints `ERROR:`, look into it (server logs are in `$env:TEMP\anychat-host`). Never stop unrelated programs, bind anything but 127.0.0.1, run `tailscale serve reset`, or change firewall settings without asking first.
