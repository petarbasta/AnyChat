# AnyChat

Web app for live chatting with strangers. Winner of Wellness award at McGill Code.Jam(2020) hackathon.

## Description

Create or join a chat about any topic. A chat disappears after 10 minutes without a new message; while it is live, the last 50 messages are shown. Visitors sign in anonymously, pick a username that is unique across the site, and are limited to 5 messages every 10 seconds and 3 new topics every 10 minutes (enforced in `firestore.rules`).

## Demo

https://www.youtube.com/watch?v=DdfomUNeLIk

## Development

The site (React + Vite, source in `src/`) and stores chats in Firestore, protected by `firestore.rules`.
`backend/` holds the original hackathon WebSocket server and is no longer used.

You need Node, Java and a recent Firebase CLI (use `npx firebase-tools@latest` if yours is old; the sign-in emulator needs a new one). Run `npm install` in the project root, then:

- Database: `firebase emulators:start --only firestore,auth --project demo-anychat`
- Website: `npm run dev`
- Rules tests: `firebase emulators:exec --only firestore --project demo-anychat "npm run test:rules"`

Git worktrees under `.claude/worktrees/` use the main checkout's `node_modules`; one whose `package-lock.json` differs needs its own `npm ci`.

On Windows, if the emulator fails with "Unable to establish loopback connection", first run
`$env:JAVA_TOOL_OPTIONS = "-Djdk.net.unixdomain.tmpdir=C:/nonexistent"`.

## Deploy

`firebase deploy --project <project-id>`
