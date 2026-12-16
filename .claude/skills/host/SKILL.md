---
name: host
description: Start the Firebase emulators and the Vite dev server on fake data, and print the URLs to open the app on this PC and on a phone over Tailscale. Use only when the user types /host.
disable-model-invocation: true
---

Run the app on emulator data (never production) and print the URLs. The dev server uses port 5180, the emulators use 8080 (Firestore) and 9099 (Auth), bound to 127.0.0.1, plus `tailscale serve` TCP forwards that expose the same three ports to the tailnet only (never the Wi-Fi/LAN, never 0.0.0.0).

It serves the checkout the session is working in (`git rev-parse --show-toplevel`), which is a worktree under `.claude/worktrees/<name>` when one is in use. Run every command below from that folder, never from another checkout.

0. Update from main first: `git fetch origin`, then if the current branch is not `main` and is behind `origin/main`, run `git merge --no-edit origin/main` (uncommitted changes are fine unless they conflict). If the merge conflicts or fails, run `git merge --abort`, say so, and continue with the branch as it is. If it is `main` itself, `git pull --ff-only`. Say in one line what was pulled, or that it was already up to date. (Creating a new worktree for this work: base it on `origin/main` after the fetch, e.g. `git worktree add -b <name> .claude/worktrees/<name> origin/main`.)
1. Get the Tailscale IP: the IPv4 address of the adapter named `Tailscale` (in 100.64.0.0/10). Do not offer or bind a Wi-Fi/LAN address. The emulators and Vite can each bind only one address, so they all bind 127.0.0.1 and `tailscale serve` relays the tailnet to them (the app picks the emulator host from the page's hostname, so the phone's emulator traffic comes through the forwards too). If there is no Tailscale adapter, skip the forwards.
1b. Check what already listens on 5180, 8080 and 9099 (`Get-NetTCPConnection -LocalPort 5180,8080,9099 -State Listen`), and read each owner's command line (`Get-CimInstance Win32_Process`). Reuse a server only if its command line points into this checkout's folder; never start a duplicate. If it is running from a different checkout or worktree of this project, stop it by its process id (and the child holding the port) and start a fresh one here, and say so. If a port is held by something unrelated to this project, say so and use another port for the dev server (never stop unrelated programs). The chosen port then replaces 5180 in every later step (start command, `tailscale serve` forward, HTTP check, printed URLs, firewall note and shutdown), so the unrelated program is never exposed to the tailnet or has its forward removed.
2. If 8080/9099 are free, make sure both emulators in `firebase.lan.json` have `host` `127.0.0.1`, then start the emulators from this checkout's root as a background process:
   `$env:JAVA_TOOL_OPTIONS = "-Djdk.net.unixdomain.tmpdir=C:/nonexistent"; npx --yes firebase-tools@latest emulators:start --only firestore,auth --project demo-anychat --config firebase.lan.json`
   (The installed `firebase` CLI is too old for `--config`, hence npx. `firebase.lan.json` is the untracked emulator config, bound to 127.0.0.1.) Wait until both ports listen.
3. If 5180 is free, start `npm --prefix frontend run dev -- --host 127.0.0.1 --port 5180 --strictPort` as a background process.
3b. If there is a Tailscale IP, run `tailscale serve --bg --tcp <port> tcp://127.0.0.1:<port>` for each of 5180, 8080 and 9099 (check `tailscale serve status` first; leave any other serve config alone).
4. Confirm HTTP 200 on localhost and on the Tailscale address, then print only:
   - `http://localhost:5180/` (this PC)
   - `http://<Tailscale IP>:5180/` (phone, Tailscale app on and signed in to the same account, at home or away); if there is no Tailscale adapter, say so and print only the localhost line
5. Add: this is fake data that resets when the emulators stop, so test chats never reach production. If the phone gets stuck, Windows Firewall may be blocking ports 5180, 8080 or 9099 on the Tailscale adapter. Never change firewall settings without asking first.
6. The servers keep running until stopped. Tell the user to say "stop the server", and then remove the forwards with `tailscale serve --tcp=<port> off` for 5180, 8080 and 9099 (never `tailscale serve reset`), then stop the dev server and emulators by their process ids (including the child processes holding the ports), and nothing else.
