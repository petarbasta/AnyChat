import { readFileSync } from 'node:fs'
import { after, beforeEach, test } from 'node:test'
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, deleteDoc, doc, getDoc, getDocs, query, serverTimestamp, setDoc, Timestamp, updateDoc, where, writeBatch,
} from 'firebase/firestore'

const env = await initializeTestEnvironment({
  projectId: 'demo-anychat',
  firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') },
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
  { lastMessageAt: ago(1), topicWindowStart: ago(1), topicCount: 0, ...over }))
const seedName = (over = {}) => seed(db => setDoc(doc(db, 'usernames/sam'),
  { uid: 'u1', name: 'Sam', lastActive: ago(1), ...over }))
// A chat with one old message, last active the given number of minutes ago
const seedChat = minutes => seed(async db => {
  await setDoc(doc(db, 'chats/cats'), { startedAt: ago(30), lastActive: ago(minutes), count: 1, lastMessageId: 'old' })
  await setDoc(doc(db, 'chats/cats/messages/old'), { author: 'Sam', text: 'hi', createdAt: ago(20) })
})
const startedAt = () => seed(async db => (await getDoc(doc(db, 'chats/cats'))).data().startedAt)
const userCounters = () => seed(async db => (await getDoc(doc(db, 'users/u1'))).data())

async function ready(user = {}, name = {}) {
  await seedUser(user)
  await seedName(name)
}

// One batch the way the app writes it: chat + message + visitor counters
async function send({ id = 'm1', chat = {}, message = {}, user = {}, who = me() } = {}) {
  const batch = writeBatch(who)
  batch.set(doc(who, 'chats/cats'), { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 1, lastMessageId: id, ...chat })
  batch.set(doc(who, `chats/cats/messages/${id}`), { author: 'Sam', text: 'hi', createdAt: serverTimestamp(), ...message })
  batch.update(doc(who, 'users/u1'), { lastMessageAt: serverTimestamp(), ...user })
  return batch.commit()
}

// Opens a chat without a message (counts as creating a topic)
function open({ chat = {}, user = {} } = {}) {
  const batch = writeBatch(me())
  batch.set(doc(me(), 'chats/cats'), { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '', ...chat })
  batch.update(doc(me(), 'users/u1'), { topicCount: 1, ...user })
  return batch.commit()
}

const readSince = (who, since) => getDocs(query(collection(who, 'chats/cats/messages'), where('createdAt', '>=', since)))

// ---- signing in ----
test('nothing works without signing in', async () => {
  await ready()
  await assertFails(getDoc(doc(anon(), 'chats/cats')))
  await assertFails(getDoc(doc(anon(), 'usernames/sam')))
})

test('a visitor can create their own limits document once, and only fresh', async () => {
  await assertSucceeds(setDoc(doc(me(), 'users/u1'),
    { lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0 }))
  await assertFails(setDoc(doc(stranger(), 'users/u1'),
    { lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0 }))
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

test('invalid usernames are rejected', async () => {
  await assertFails(setDoc(doc(me(), 'usernames/has space'), { uid: 'u1', name: 'has space', lastActive: serverTimestamp() }))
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
  batch.set(doc(me(), `chats/${long}`), { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '' })
  batch.update(doc(me(), 'users/u1'), { topicCount: 1 })
  await assertFails(batch.commit())
})

// ---- messages ----
test('the first message can create a chat', async () => {
  await ready()
  await assertSucceeds(send({ user: { topicCount: 1 } }))
})

test('a live chat accepts a message without using the topic limit', async () => {
  await ready()
  await seedChat(5)
  await assertSucceeds(send({ chat: { startedAt: await startedAt(), count: 2 } }))
})

test('messages faster than every 2 seconds are refused', async () => {
  await ready({ lastMessageAt: ago(0, 1) })
  await seedChat(5)
  await assertFails(send({ chat: { startedAt: await startedAt(), count: 2 } }))
})

test('a message must be written with the visitor limits update', async () => {
  await ready()
  await seedChat(5)
  const batch = writeBatch(me())
  batch.set(doc(me(), 'chats/cats'), { startedAt: await startedAt(), lastActive: serverTimestamp(), count: 2, lastMessageId: 'm1' })
  batch.set(doc(me(), 'chats/cats/messages/m1'), { author: 'Sam', text: 'hi', createdAt: serverTimestamp() })
  await assertFails(batch.commit())
})

test('a message cannot use a name held by someone else, an idle name or an unclaimed name', async () => {
  await ready({}, { uid: 'u2' })
  await seedChat(5)
  await assertFails(send({ chat: { startedAt: await startedAt(), count: 2 } }))
  await seedName({ lastActive: ago(11) })
  await assertFails(send({ chat: { startedAt: await startedAt(), count: 2 } }))
  await seedName()
  await assertFails(send({ chat: { startedAt: await startedAt(), count: 2 }, message: { author: 'Bob' } }))
  await assertSucceeds(send({ chat: { startedAt: await startedAt(), count: 2 } }))
})

test('a live chat cannot be reset or kept alive without a message', async () => {
  await ready()
  await seedChat(5)
  await assertFails(open())
  await assertFails(setDoc(doc(me(), 'chats/cats'), { startedAt: await startedAt(), lastActive: serverTimestamp(), count: 2, lastMessageId: 'old' }))
})

test('an expired chat restarts with a message and counts as a new topic', async () => {
  await ready()
  await seedChat(11)
  await assertSucceeds(send({ user: { topicCount: 1 } }))
  await seedChat(11)
  await seedUser({ topicCount: 3 })
  await assertFails(send({ user: { topicCount: 4 } }))
})

test('bad messages are rejected', async () => {
  await ready()
  await assertFails(send({ user: { topicCount: 1 }, message: { text: 'x'.repeat(501) } }))
  await assertFails(send({ user: { topicCount: 1 }, message: { text: '' } }))
  await assertFails(send({ user: { topicCount: 1 }, message: { createdAt: ago(1) } }))
  await assertFails(setDoc(doc(me(), 'chats/cats/messages/loose'), { author: 'Sam', text: 'hi', createdAt: serverTimestamp() }))
})

// ---- reading ----
test('messages are readable while the chat is live', async () => {
  await seedChat(5)
  await assertSucceeds(readSince(me(), await startedAt()))
})

test('messages of an expired chat are not readable', async () => {
  await seedChat(11)
  await assertFails(readSince(me(), await startedAt()))
})

test('messages from before a restart are not readable', async () => {
  await ready()
  await seedChat(11)
  await send({ user: { topicCount: 1 } })
  await assertSucceeds(readSince(me(), await startedAt()))
  await assertFails(readSince(me(), ago(60)))
})
