# AnyChat

Web app for live chatting with strangers. Winner of Wellness award at McGill Code.Jam(2020) hackathon.

## Description

Create or join a chat about any topic. A chat disappears after 10 minutes without a new message; while it is live, the last 50 messages are shown.

## Demo

https://www.youtube.com/watch?v=DdfomUNeLIk

## Development

The site is in `frontend/` (React + Vite) and stores chats in Firestore, protected by `firestore.rules`.
`backend/` holds the original hackathon WebSocket server and is no longer used.

You need Node, Java and the Firebase CLI. Run `npm install` in `frontend/`, then:

- Database: `firebase emulators:start --only firestore --project demo-anychat`
- Website: `npm --prefix frontend run dev`
- Rules tests: `firebase emulators:exec --only firestore --project demo-anychat "npm --prefix frontend run test:rules"`

On Windows, if the emulator fails with "Unable to establish loopback connection", first run
`$env:JAVA_TOOL_OPTIONS = "-Djdk.net.unixdomain.tmpdir=C:/nonexistent"`.

## Deploy

`firebase deploy --project <project-id>`
