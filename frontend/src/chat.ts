import {
  collection, deleteDoc, doc, getDoc, limit, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, setDoc, Timestamp, where,
} from 'firebase/firestore'
import type { Backend } from './firebase'

// These limits are also enforced in firestore.rules
export const CHAT_LIFETIME_MS = 10 * 60 * 1000
export const MAX_TOPIC = 40
export const MAX_AUTHOR = 20
export const MAX_TEXT = 500
const MESSAGE_GAP_MS = 2000
const TOPICS_PER_WINDOW = 3
const SHOWN_MESSAGES = 50

export class ChatError extends Error {}

export type Chat = { id: string, count: number, startedAt: Timestamp, lastActive: Timestamp }
export type Message = { id: string, author: string, text: string }

const serverNow = (backend: Backend) => Date.now() + backend.clockOffset
const isOver = (since: Timestamp, backend: Backend) => serverNow(backend) >= since.toMillis() + CHAT_LIFETIME_MS

export const timeLeft = (chat: Chat, backend: Backend) =>
  chat.lastActive.toMillis() + CHAT_LIFETIME_MS - serverNow(backend)

// Topics become document IDs, which can't contain "/" or take a few reserved forms
export function toChatId(topic: string): string | null {
  const id = topic.trim().replace(/\//g, '-').slice(0, MAX_TOPIC).trim()
  return !id || id === '.' || id === '..' || /^__.*__$/.test(id) ? null : id
}

export const isValidName = (name: string) => /^[A-Za-z0-9_-]{1,20}$/.test(name)

const ADJECTIVES = ['Brave', 'Calm', 'Clever', 'Cosmic', 'Curious', 'Eager', 'Fuzzy', 'Gentle', 'Happy', 'Jolly',
  'Lucky', 'Mellow', 'Nimble', 'Plucky', 'Quiet', 'Rapid', 'Sleepy', 'Sunny', 'Witty', 'Zesty']
const ANIMALS = ['Otter', 'Panda', 'Fox', 'Koala', 'Falcon', 'Gecko', 'Heron', 'Lynx', 'Moose', 'Newt',
  'Owl', 'Quokka', 'Raven', 'Seal', 'Tiger', 'Walrus', 'Wombat', 'Yak', 'Zebra', 'Beaver']
const pick = (items: string[]) => items[Math.floor(Math.random() * items.length)]

// e.g. "BraveOtter42" (at most 16 characters)
export const randomName = () => `${pick(ADJECTIVES)}${pick(ANIMALS)}${Math.floor(Math.random() * 100)}`

// Claims a random free name, trying again if one is taken
export async function claimRandomName(backend: Backend): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const name = randomName()
    try {
      await claimName(backend, name)
      return name
    } catch (e) {
      if (!(e instanceof ChatError) || attempt >= 9) throw e
    }
  }
}

// ---- username: one visitor per name across the whole site ----

const claimRef = (backend: Backend, name: string) => doc(backend.db, 'usernames', name.toLowerCase())

// Held while the visitor stays active; frees up after 10 quiet minutes
export async function claimName(backend: Backend, name: string) {
  if (!isValidName(name)) throw new ChatError('Use 1-20 letters, numbers, _ or -.')
  const ref = claimRef(backend, name)
  await runTransaction(backend.db, async transaction => {
    const snapshot = await transaction.get(ref)
    const held = snapshot.exists() && snapshot.data().uid !== backend.uid && !isOver(snapshot.data().lastActive, backend)
    if (held) throw new ChatError('That username is taken. Try another.')
    transaction.set(ref, { uid: backend.uid, name, lastActive: serverTimestamp() })
  })
}

export async function releaseName(backend: Backend, name: string) {
  const ref = claimRef(backend, name)
  const snapshot = await getDoc(ref)
  if (snapshot.exists() && snapshot.data().uid === backend.uid) await deleteDoc(ref)
}

// ---- per-visitor limits: 1 message / 2 s and 3 new topics / 10 min ----

type Limits = { lastMessageAt: Timestamp, topicWindowStart: Timestamp, topicCount: number }

export async function ensureLimits(backend: Backend) {
  const ref = doc(backend.db, 'users', backend.uid)
  if (!(await getDoc(ref)).exists()) {
    await setDoc(ref, { lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0 })
  }
}

// What the limits document should become when one more topic is created
function nextTopicCount(limits: Limits, backend: Backend) {
  if (isOver(limits.topicWindowStart, backend)) {
    return { topicWindowStart: serverTimestamp(), topicCount: 1 }
  }
  if (limits.topicCount >= TOPICS_PER_WINDOW) {
    throw new ChatError('You can start 3 new topics every 10 minutes. Join an existing chat or try again soon.')
  }
  return { topicCount: limits.topicCount + 1 }
}

// ---- watching ----

export function watchChats(backend: Backend, onChats: (chats: Chat[]) => void, onError: (e: Error) => void) {
  const cutoff = Timestamp.fromMillis(serverNow(backend) - CHAT_LIFETIME_MS)
  const live = query(collection(backend.db, 'chats'),
    where('lastActive', '>', cutoff), orderBy('lastActive', 'desc'), limit(50))
  return onSnapshot(live, snapshot => {
    onChats(snapshot.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) } as Chat)))
  }, onError)
}

// Calls back with the last messages since the chat (re)started
export function watchMessages(backend: Backend, chatId: string,
  onMessages: (messages: Message[]) => void, onError: (e: Error) => void) {
  let startedAt: Timestamp | null = null
  let stopMessages = () => {}
  const stopChat = onSnapshot(doc(backend.db, 'chats', chatId), snapshot => {
    // Wait for the server's timestamp, which the security rules compare against
    if (!snapshot.exists() || snapshot.metadata.hasPendingWrites) return
    const next: Timestamp = snapshot.data().startedAt
    if (startedAt?.isEqual(next)) return
    startedAt = next
    stopMessages()
    const recent = query(collection(backend.db, 'chats', chatId, 'messages'),
      where('createdAt', '>=', next), orderBy('createdAt', 'desc'), limit(SHOWN_MESSAGES))
    stopMessages = onSnapshot(recent, messages => {
      onMessages(messages.docs.map(d => ({ id: d.id, ...d.data() } as Message)).reverse())
    }, onError)
  }, onError)
  return () => { stopChat(); stopMessages() }
}

// ---- writing ----

// Starts the chat if it is new or has expired
export async function openChat(backend: Backend, chatId: string) {
  const ref = doc(backend.db, 'chats', chatId)
  const limitsRef = doc(backend.db, 'users', backend.uid)
  await runTransaction(backend.db, async transaction => {
    const snapshot = await transaction.get(ref)
    if (snapshot.exists() && !isOver(snapshot.data().lastActive, backend)) return
    const limits = (await transaction.get(limitsRef)).data() as Limits
    transaction.update(limitsRef, nextTopicCount(limits, backend))
    transaction.set(ref, {
      startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '',
    })
  })
}

export async function sendMessage(backend: Backend, chatId: string, author: string, text: string) {
  const ref = doc(backend.db, 'chats', chatId)
  const limitsRef = doc(backend.db, 'users', backend.uid)
  const message = doc(collection(ref, 'messages'))
  await runTransaction(backend.db, async transaction => {
    const snapshot = await transaction.get(ref)
    const limits = (await transaction.get(limitsRef)).data() as Limits
    if (serverNow(backend) < limits.lastMessageAt.toMillis() + MESSAGE_GAP_MS) {
      throw new ChatError('Slow down a little.')
    }
    const alive = snapshot.exists() && !isOver(snapshot.data().lastActive, backend)
    transaction.update(limitsRef, {
      lastMessageAt: serverTimestamp(),
      ...(alive ? {} : nextTopicCount(limits, backend)),
    })
    transaction.set(ref, {
      startedAt: alive ? snapshot.data()!.startedAt : serverTimestamp(),
      lastActive: serverTimestamp(),
      count: alive ? snapshot.data()!.count + 1 : 1,
      lastMessageId: message.id,
    })
    transaction.set(message, { author, text, createdAt: serverTimestamp() })
  })
}
