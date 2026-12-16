// All-time numbers straight from the database: node scripts/stats.mjs
// Every run of every topic is kept (chats/{topic}/runs/{n}), so these never reset.
import { initializeApp } from 'firebase/app'
import { getAuth, signInAnonymously } from 'firebase/auth'
import {
  collection, collectionGroup, count, getAggregateFromServer, getFirestore, query, sum, where,
} from 'firebase/firestore'

const SITE = process.argv[2] ?? 'https://anychat-now.web.app'
const config = await (await fetch(`${SITE}/__/firebase/init.json`)).json()
const app = initializeApp(config)
await signInAnonymously(getAuth(app))
const db = getFirestore(app)

const runs = collectionGroup(db, 'runs')
const [topics, all, empty] = await Promise.all([
  getAggregateFromServer(query(collection(db, 'chats'), where('runs', '>', 0)), { n: count() }),
  getAggregateFromServer(runs, { runs: count(), messages: sum('count') }),
  getAggregateFromServer(query(runs, where('count', '==', 0)), { n: count() }),
])

const { runs: runCount, messages } = all.data()
console.log(`Topics ever created:     ${topics.data().n}`)
console.log(`Chats (runs) ever held:  ${runCount}`)
console.log(`Messages ever sent:      ${messages}`)
console.log(`Chats nobody spoke in:   ${empty.data().n}`)
console.log(`Messages per chat (avg): ${runCount ? (messages / runCount).toFixed(1) : 0}`)
process.exit(0)
