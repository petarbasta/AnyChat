import { readFileSync } from 'node:fs'
import { after, beforeEach, test } from 'node:test'
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, collectionGroup, deleteDoc, doc, getDoc, getDocs, orderBy, query, serverTimestamp, setDoc, Timestamp, updateDoc, where,
  writeBatch,
} from 'firebase/firestore'

// emulators:exec tells us where the emulator is; otherwise use the default port
const [emulatorHost, emulatorPort] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':')
const env = await initializeTestEnvironment({
  projectId: 'demo-anychat',
  firestore: { host: emulatorHost, port: Number(emulatorPort), rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') },
})
beforeEach(() => env.clearFirestore())
after(() => env.cleanup())

const meDb = env.authenticatedContext('u1').firestore()
const strangerDb = env.authenticatedContext('u2').firestore()
const anonDb = env.unauthenticatedContext().firestore()
const me = () => meDb
const stranger = () => strangerDb
const anon = () => anonDb
const ago = (minutes, seconds = 0) => Timestamp.fromMillis(Date.now() - minutes * 60_000 - seconds * 1000)

// Seed documents with the rules switched off
const seed = async fn => {
  let result
  await env.withSecurityRulesDisabled(async context => { result = await fn(context.firestore()) })
  return result
}
const seedUser = (over = {}) => seed(db => setDoc(doc(db, 'users/u1'),
  { lastMessageAt: ago(1), topicWindowStart: ago(1), topicCount: 0, msgWindowStart: ago(1), msgCount: 0, ...over }))
const seedName = (over = {}) => seed(db => setDoc(doc(db, 'usernames/sam'),
  { uid: 'u1', name: 'Sam', lastActive: ago(1), ...over }))
// A topic on its Nth run (default the first), last active the given number of minutes ago, holding one old message
const seedChat = (minutes, run = 1) => seed(async db => {
  await setDoc(doc(db, 'chats/cats'), { runs: run })
  await setDoc(doc(db, `chats/cats/runs/${run}`), { startedAt: ago(30), lastActive: ago(minutes), count: 1, lastMessageId: 'old' })
  await setDoc(doc(db, `chats/cats/runs/${run}/messages/old`), { author: 'Sam', text: 'hi', createdAt: ago(20) })
})
const startedAt = (run = 1) => seed(async db => (await getDoc(doc(db, `chats/cats/runs/${run}`))).data().startedAt)
const userCounters = () => seed(async db => (await getDoc(doc(db, 'users/u1'))).data())
const runData = (run = 1) => seed(async db => (await getDoc(doc(db, `chats/cats/runs/${run}`))).data())

async function ready(user = {}, name = {}) {
  await seedUser(user)
  await seedName(name)
}

// One batch the way the app writes it: run + message + visitor counters (+ the topic when a run starts)
async function send({ id = 'm1', run = 1, starts = true, topic = {}, data = {}, message = {}, user = {}, who = me() } = {}) {
  const batch = writeBatch(who)
  if (starts) batch.set(doc(who, 'chats/cats'), { runs: run, ...topic })
  batch.set(doc(who, `chats/cats/runs/${run}`),
    { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 1, lastMessageId: id, ...data })
  batch.set(doc(who, `chats/cats/runs/${run}/messages/${id}`), { author: 'Sam', text: 'hi', createdAt: serverTimestamp(), ...message })
  batch.update(doc(who, 'users/u1'), { lastMessageAt: serverTimestamp(), msgWindowStart: serverTimestamp(), msgCount: 1, ...user })
  return batch.commit()
}

// A message into the live run the seed made
const sendLive = async (extra = {}) => send({ starts: false, data: { startedAt: await startedAt(), count: 2 }, ...extra })

// Opens a run without a message (counts as creating a topic)
function open({ run = 1, topic = {}, data = {}, user = {} } = {}) {
  const batch = writeBatch(me())
  batch.set(doc(me(), 'chats/cats'), { runs: run, ...topic })
  batch.set(doc(me(), `chats/cats/runs/${run}`),
    { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '', ...data })
  batch.update(doc(me(), 'users/u1'), { topicCount: 1, ...user })
  return batch.commit()
}

const readMessages = (who, run = 1) => getDocs(query(collection(who, `chats/cats/runs/${run}/messages`), orderBy('createdAt', 'desc')))

// ---- signing in ----
test('nothing works without signing in', async () => {
  await ready()
  await assertFails(getDoc(doc(anon(), 'chats/cats')))
  await assertFails(getDoc(doc(anon(), 'usernames/sam')))
})

test('a visitor can create their own limits document once, and only fresh', async () => {
  await assertSucceeds(setDoc(doc(me(), 'users/u1'),
    { lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0, msgWindowStart: serverTimestamp(), msgCount: 0 }))
  await assertFails(setDoc(doc(stranger(), 'users/u1'),
    { lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0, msgWindowStart: serverTimestamp(), msgCount: 0 }))
})

test('a visitor cannot reset their own limits', async () => {
  await seedUser({ topicCount: 3 })
  await assertFails(updateDoc(doc(me(), 'users/u1'), { topicCount: 0 }))
  await assertFails(updateDoc(doc(me(), 'users/u1'), { topicWindowStart: serverTimestamp(), topicCount: 0 }))
  await assertFails(updateDoc(doc(me(), 'users/u1'), { lastMessageAt: ago(60) }))
})

// ---- usernames ----
test('a free username can be claimed', async () => {
  await seedUser()
  await assertSucceeds(setDoc(doc(me(), 'usernames/sam'), { uid: 'u1', name: 'Sam', lastActive: serverTimestamp() }))
})

test('an active username cannot be taken by someone else', async () => {
  await seedName({ uid: 'u2' })
  await assertFails(setDoc(doc(me(), 'usernames/sam'), { uid: 'u1', name: 'Sam', lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/sam'), { uid: 'u1', name: 'SAM', lastActive: serverTimestamp() }))
})

test('an idle username can be taken over, and the holder can refresh and release it', async () => {
  await seedName({ uid: 'u2', lastActive: ago(11) })
  await assertSucceeds(setDoc(doc(me(), 'usernames/sam'), { uid: 'u1', name: 'Sam', lastActive: serverTimestamp() }))
  await assertSucceeds(setDoc(doc(me(), 'usernames/sam'), { uid: 'u1', name: 'Sam', lastActive: serverTimestamp() }))
  await assertFails(deleteDoc(doc(stranger(), 'usernames/sam')))
  await assertSucceeds(deleteDoc(doc(me(), 'usernames/sam')))
})

test('usernames can hold #, & and inner spaces', async () => {
  await seedUser()
  for (const name of ['olga#1 fan', 'R&B', 'a b']) {
    await assertSucceeds(setDoc(doc(me(), 'usernames/' + name.toLowerCase()), { uid: 'u1', name, lastActive: serverTimestamp() }))
  }
})

test('invalid usernames are rejected', async () => {
  await assertFails(setDoc(doc(me(), 'usernames/ sam'), { uid: 'u1', name: ' sam', lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/sam '), { uid: 'u1', name: 'sam ', lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/a.b'), { uid: 'u1', name: 'a.b', lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/' + 'a'.repeat(21)), { uid: 'u1', name: 'a'.repeat(21), lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/other'), { uid: 'u1', name: 'Sam', lastActive: serverTimestamp() }))
  await assertFails(setDoc(doc(me(), 'usernames/sam'), { uid: 'u2', name: 'Sam', lastActive: serverTimestamp() }))
})

// ---- topics ----
test('a new topic can be opened and counts toward the limit', async () => {
  await ready()
  await assertSucceeds(open())
  assertCounters(await userCounters(), 1)
})

function assertCounters(data, count) {
  if (data.topicCount !== count) throw new Error(`expected topicCount ${count}, got ${data.topicCount}`)
}

test('a fourth new topic in 10 minutes is refused', async () => {
  await ready({ topicCount: 3 })
  await assertFails(open({ user: { topicCount: 4 } }))
  await assertFails(open({ user: { topicCount: 3 } }))
})

test('opening a topic without counting it is refused', async () => {
  await ready()
  await assertFails(open({ user: { topicCount: 0 } }))
})

test('the topic limit resets after 10 minutes', async () => {
  await ready({ topicCount: 3, topicWindowStart: ago(11) })
  await assertSucceeds(open({ user: { topicCount: 1, topicWindowStart: serverTimestamp() } }))
})

test('topic names are limited to 40 characters', async () => {
  await ready()
  const long = 'a'.repeat(41)
  const batch = writeBatch(me())
  batch.set(doc(me(), `chats/${long}`), { runs: 1 })
  batch.set(doc(me(), `chats/${long}/runs/1`), { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '' })
  batch.update(doc(me(), 'users/u1'), { topicCount: 1 })
  await assertFails(batch.commit())
})

test('topic names must be lowercase', async () => {
  await ready()
  const batch = writeBatch(me())
  batch.set(doc(me(), 'chats/Cats'), { runs: 1 })
  batch.set(doc(me(), 'chats/Cats/runs/1'), { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '' })
  batch.update(doc(me(), 'users/u1'), { topicCount: 1 })
  await assertFails(batch.commit())
})

test('a topic cannot be created without its first run, or with a different run number', async () => {
  await ready()
  await assertFails(setDoc(doc(me(), 'chats/cats'), { runs: 1 }))
  await assertFails(open({ run: 2, topic: { runs: 2 } }))
  await assertFails(open({ topic: { runs: 2 } }))
})

// ---- runs ----
test('the first message can create a topic and its first run', async () => {
  await ready()
  await assertSucceeds(send({ user: { topicCount: 1 } }))
})

test('a live run accepts a message without using the topic limit', async () => {
  await ready()
  await seedChat(5)
  await assertSucceeds(sendLive())
})

test('a live run cannot be reset, restarted or kept alive without a message', async () => {
  await ready()
  await seedChat(5)
  await assertFails(open())
  await assertFails(open({ run: 2, topic: { runs: 2 } }))
  await assertFails(setDoc(doc(me(), 'chats/cats/runs/1'), { startedAt: await startedAt(), lastActive: serverTimestamp(), count: 2, lastMessageId: 'old' }))
})

test('an expired run restarts as a new run next to the old one, and counts as a new topic', async () => {
  await ready()
  await seedChat(11)
  const before = await runData(1)
  await assertSucceeds(send({ run: 2, user: { topicCount: 1 } }))
  const after = await runData(1)
  if (after.count !== before.count || !after.startedAt.isEqual(before.startedAt) || !after.lastActive.isEqual(before.lastActive)) {
    throw new Error('the old run changed')
  }
  const second = await runData(2)
  if (second.count !== 1) throw new Error('the new run should have one message')
  await seed(async db => {
    if ((await getDoc(doc(db, 'chats/cats/runs/1/messages/old'))).data().text !== 'hi') throw new Error('old message changed')
  })
})

test('a run cannot be restarted over the old one, or skip a number', async () => {
  await ready()
  await seedChat(11)
  await assertFails(send({ run: 1, starts: false, user: { topicCount: 1 } }))
  await assertFails(send({ run: 3, topic: { runs: 3 }, user: { topicCount: 1 } }))
})

test('restarting a topic is limited like any other new topic', async () => {
  await ready({ topicCount: 3 })
  await seedChat(11)
  await assertFails(send({ run: 2, user: { topicCount: 4 } }))
})

test('a finished run no longer takes messages', async () => {
  await ready()
  await seedChat(11)
  await assertFails(sendLive())
})

test('a topic cannot start a new run while its last run is still live', async () => {
  await ready()
  await seedChat(5)
  await assertFails(send({ run: 2, user: { topicCount: 1 } }))
})

test('a topic from before runs existed starts its first run', async () => {
  await ready()
  await seed(db => setDoc(doc(db, 'chats/cats'), { startedAt: ago(60), lastActive: ago(50), count: 3, lastMessageId: 'x' }))
  await assertSucceeds(send({ user: { topicCount: 1 } }))
})

// ---- messages ----
test('the fifth message in a 10 second window is accepted', async () => {
  const start = ago(0, 3)
  await ready({ msgWindowStart: start, msgCount: 4 })
  await seedChat(5)
  await assertSucceeds(sendLive({ user: { msgWindowStart: start, msgCount: 5 } }))
})

test('the sixth message in a 10 second window is refused', async () => {
  const start = ago(0, 3)
  await ready({ msgWindowStart: start, msgCount: 5 })
  await seedChat(5)
  await assertFails(sendLive({ user: { msgWindowStart: start, msgCount: 6 } }))
  await assertFails(sendLive({ user: { msgWindowStart: serverTimestamp(), msgCount: 1 } }))
})

test('a message cannot skip counting against the window', async () => {
  const start = ago(0, 3)
  await ready({ msgWindowStart: start, msgCount: 2 })
  await seedChat(5)
  await assertFails(sendLive({ user: { msgWindowStart: start, msgCount: 2 } }))
})

test('a new window opens after 10 seconds', async () => {
  await ready({ msgWindowStart: ago(0, 11), msgCount: 5 })
  await seedChat(5)
  await assertSucceeds(sendLive())
})

test('a message must be written with the visitor limits update', async () => {
  await ready()
  await seedChat(5)
  const batch = writeBatch(me())
  batch.set(doc(me(), 'chats/cats/runs/1'), { startedAt: await startedAt(), lastActive: serverTimestamp(), count: 2, lastMessageId: 'm1' })
  batch.set(doc(me(), 'chats/cats/runs/1/messages/m1'), { author: 'Sam', text: 'hi', createdAt: serverTimestamp() })
  await assertFails(batch.commit())
})

test('a message cannot use a name held by someone else, an idle name or an unclaimed name', async () => {
  await ready({}, { uid: 'u2' })
  await seedChat(5)
  await assertFails(sendLive())
  await seedName({ lastActive: ago(11) })
  await assertFails(sendLive())
  await seedName()
  await assertFails(sendLive({ message: { author: 'Bob' } }))
  await assertSucceeds(sendLive())
})

test('bad messages are rejected', async () => {
  await ready()
  await assertFails(send({ user: { topicCount: 1 }, message: { text: 'x'.repeat(501) } }))
  await assertFails(send({ user: { topicCount: 1 }, message: { text: '' } }))
  await assertFails(send({ user: { topicCount: 1 }, message: { createdAt: ago(1) } }))
  await assertFails(setDoc(doc(me(), 'chats/cats/runs/1/messages/loose'), { author: 'Sam', text: 'hi', createdAt: serverTimestamp() }))
})

// ---- reading ----
test('the live chat list can query the runs of every topic', async () => {
  await seedChat(5)
  await assertSucceeds(getDocs(query(collectionGroup(me(), 'runs'), where('lastActive', '>', ago(10)), orderBy('lastActive', 'desc'))))
  await assertFails(getDocs(query(collectionGroup(anon(), 'runs'), where('lastActive', '>', ago(10)))))
})

test('messages are readable while the run is live', async () => {
  await seedChat(5)
  await assertSucceeds(readMessages(me()))
})

test('messages of a finished run are not readable on the site', async () => {
  await seedChat(11)
  await assertFails(readMessages(me()))
})

test('after a restart only the new run is readable, and the old one stays stored', async () => {
  await ready()
  await seedChat(11)
  await send({ run: 2, user: { topicCount: 1 } })
  await assertSucceeds(readMessages(me(), 2))
  await assertFails(readMessages(me(), 1))
  await seed(async db => {
    if ((await getDocs(collection(db, 'chats/cats/runs/1/messages'))).size !== 1) throw new Error('old run lost its message')
  })
})

test('runs cannot be deleted', async () => {
  await seedChat(11)
  await assertFails(deleteDoc(doc(me(), 'chats/cats/runs/1')))
  await assertFails(deleteDoc(doc(me(), 'chats/cats')))
})
