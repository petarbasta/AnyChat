import { readFileSync } from 'node:fs'
import { after, beforeEach, test } from 'node:test'
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing'
import {
  collection, doc, getDocs, query, serverTimestamp, setDoc, Timestamp, where, writeBatch,
} from 'firebase/firestore'

const env = await initializeTestEnvironment({
  projectId: 'demo-anychat',
  firestore: { host: '127.0.0.1', port: 8080, rules: readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8') },
})
beforeEach(() => env.clearFirestore())
after(() => env.cleanup())

const db = () => env.unauthenticatedContext().firestore()
const ago = minutes => Timestamp.fromMillis(Date.now() - minutes * 60_000)
const fresh = { startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '' }

// A chat with one old message, last active the given number of minutes ago
const seed = minutes => env.withSecurityRulesDisabled(async context => {
  const admin = context.firestore()
  await setDoc(doc(admin, 'chats/cats'), { startedAt: ago(30), lastActive: ago(minutes), count: 1, lastMessageId: 'old' })
  await setDoc(doc(admin, 'chats/cats/messages/old'), { author: 'a', text: 'hi', createdAt: ago(20) })
})

function send(id, chat, message = {}) {
  const store = db()
  const batch = writeBatch(store)
  batch.set(doc(store, 'chats/cats'), { ...fresh, count: 1, lastMessageId: id, ...chat })
  batch.set(doc(store, `chats/cats/messages/${id}`), { author: 'a', text: 'hi', createdAt: serverTimestamp(), ...message })
  return batch.commit()
}

const readSince = startedAt => getDocs(query(collection(db(), 'chats/cats/messages'), where('createdAt', '>=', startedAt)))

test('a new chat can be opened and written to', async () => {
  await assertSucceeds(setDoc(doc(db(), 'chats/cats'), fresh))
})

test('the first message can create the chat', async () => {
  await assertSucceeds(send('m1', {}))
})

test('a live chat accepts a message', async () => {
  await seed(5)
  await assertSucceeds(send('m2', { startedAt: (await startedAt()), count: 2 }))
})

async function startedAt() {
  let value
  await env.withSecurityRulesDisabled(async context => {
    const { getDoc } = await import('firebase/firestore')
    value = (await getDoc(doc(context.firestore(), 'chats/cats'))).data().startedAt
  })
  return value
}

test('a live chat cannot be reset or kept alive without a message', async () => {
  await seed(5)
  await assertFails(setDoc(doc(db(), 'chats/cats'), fresh))
  await assertFails(setDoc(doc(db(), 'chats/cats'), { ...fresh, startedAt: await startedAt(), count: 2, lastMessageId: 'old' }))
})

test('an expired chat restarts', async () => {
  await seed(11)
  await assertSucceeds(send('m2', {}))
})

test('messages are readable while the chat is live', async () => {
  await seed(5)
  await assertSucceeds(readSince(await startedAt()))
})

test('messages of an expired chat are not readable', async () => {
  await seed(11)
  await assertFails(readSince(await startedAt()))
})

test('messages from before a restart are not readable', async () => {
  await seed(11)
  await send('m2', {})
  await assertSucceeds(readSince(await startedAt()))
  await assertFails(readSince(ago(60)))
})

test('bad messages are rejected', async () => {
  await assertFails(send('m1', {}, { text: 'x'.repeat(501) }))
  await assertFails(send('m1', {}, { author: '' }))
  await assertFails(send('m1', {}, { createdAt: ago(1) }))
  await assertFails(setDoc(doc(db(), 'chats/cats/messages/loose'), { author: 'a', text: 'hi', createdAt: serverTimestamp() }))
})
