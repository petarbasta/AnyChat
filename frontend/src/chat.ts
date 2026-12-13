import {
  collection, collectionGroup, deleteDoc, doc, getDoc, limit, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, setDoc, Timestamp, where, type Transaction,
} from 'firebase/firestore'
import type { Backend } from './firebase'

// These limits are also enforced in firestore.rules
export const CHAT_LIFETIME_MS = 10 * 60 * 1000
export const MAX_TOPIC = 40
export const MAX_AUTHOR = 20
export const MAX_TEXT = 500
const MESSAGES_PER_WINDOW = 5
const MESSAGE_WINDOW_MS = 10 * 1000
const TOPICS_PER_WINDOW = 3
const SHOWN_MESSAGES = 50

export class ChatError extends Error {}

// One run of a topic. Data lives at chats/{topic}/runs/{run}/messages/{id}, and finished runs are kept as they ended.
// id is the topic; run is 1 for the first time the topic was chatted about, 2 for the next, and so on.
export type Chat = { id: string, run: number, count: number, startedAt: Timestamp, lastActive: Timestamp, lastMessageId: string }
type Run = { startedAt: Timestamp, lastActive: Timestamp, count: number, lastMessageId: string }
// What happened when the visitor opened a topic or sent a message
export type ChatStart = { run: number, started: boolean }
export type Message = { id: string, author: string, text: string }

const serverNow = (backend: Backend) => Date.now() + backend.clockOffset
const isOver = (since: Timestamp, backend: Backend) => serverNow(backend) >= since.toMillis() + CHAT_LIFETIME_MS

export const timeLeft = (chat: Chat, backend: Backend) =>
  chat.lastActive.toMillis() + CHAT_LIFETIME_MS - serverNow(backend)

// Topics become document IDs, which can't contain "/" or take a few reserved forms.
// They are lowercase, so "Cats" and "cats" are the same topic.
export function toChatId(topic: string): string | null {
  const id = topic.trim().toLowerCase().replace(/\//g, '-').slice(0, MAX_TOPIC).trim()
  return !id || id === '.' || id === '..' || /^__.*__$/.test(id) ? null : id
}

// Letters, numbers, _ - # & and inner spaces; no space at either end
export const isValidName = (name: string) => /^[A-Za-z0-9_#&-]([A-Za-z0-9_#& -]{0,18}[A-Za-z0-9_#&-])?$/.test(name)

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
  if (!isValidName(name)) throw new ChatError('Use 1-20 letters, numbers, spaces, _ - # or &.')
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

// ---- per-visitor limits: 5 messages / 10 s and 3 new topics / 10 min ----

// msgWindowStart and msgCount are missing on documents made before the 5-per-10-seconds limit
type Limits = {
  lastMessageAt: Timestamp, topicWindowStart: Timestamp, topicCount: number, msgWindowStart?: Timestamp, msgCount?: number,
}

export async function ensureLimits(backend: Backend) {
  const ref = doc(backend.db, 'users', backend.uid)
  if (!(await getDoc(ref)).exists()) {
    await setDoc(ref, {
      lastMessageAt: serverTimestamp(), topicWindowStart: serverTimestamp(), topicCount: 0,
      msgWindowStart: serverTimestamp(), msgCount: 0,
    })
  }
}

// What the limits document should become when one more message is sent
function nextMessageCount(limits: Limits, backend: Backend) {
  const start = limits.msgWindowStart ?? limits.lastMessageAt
  const count = limits.msgCount ?? 0
  if (serverNow(backend) >= start.toMillis() + MESSAGE_WINDOW_MS) {
    return { msgWindowStart: serverTimestamp(), msgCount: 1 }
  }
  if (count >= MESSAGES_PER_WINDOW) throw new ChatError('Slow down a little.')
  return { msgWindowStart: start, msgCount: count + 1 }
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

// Every live run of every topic, newest activity first
export function watchChats(backend: Backend, onChats: (chats: Chat[]) => void, onError: (e: Error) => void) {
  const cutoff = Timestamp.fromMillis(serverNow(backend) - CHAT_LIFETIME_MS)
  const live = query(collectionGroup(backend.db, 'runs'),
    where('lastActive', '>', cutoff), orderBy('lastActive', 'desc'), limit(50))
  return onSnapshot(live, snapshot => {
    onChats(snapshot.docs.map(d => ({
      id: d.ref.parent.parent!.id, run: Number(d.id), ...d.data({ serverTimestamps: 'estimate' }),
    } as Chat)))
  }, onError)
}

// Whether a run whose last message was at `lastActiveMs` has ended
export const isChatOver = (lastActiveMs: number, backend: Backend) => serverNow(backend) >= lastActiveMs + CHAT_LIFETIME_MS
export const timeLeftSince = (lastActiveMs: number, backend: Backend) => lastActiveMs + CHAT_LIFETIME_MS - serverNow(backend)

// Calls back with the last messages of the topic's newest run, following it when the topic starts a new run.
// onActive reports when the run last had activity (read once, then taken from the messages themselves),
// so a visitor in a chat can see it end without also listening to the whole chat list.
export function watchMessages(backend: Backend, topic: string,
  onMessages: (messages: Message[], run: number) => void, onActive: (lastActiveMs: number) => void, onError: (e: Error) => void) {
  let run = 0
  let active = 0
  const noteActive = (ms: number) => { if (ms > active) onActive(active = ms) }
  let stopMessages = () => {}
  const stopTopic = onSnapshot(topicRef(backend, topic), snapshot => {
    // Wait for the server's data, which the security rules compare against
    if (!snapshot.exists() || snapshot.metadata.hasPendingWrites) return
    const next: number = snapshot.data().runs
    if (next === run) return
    run = next
    active = 0
    stopMessages()
    onMessages([], next)
    onActive(0)
    getDoc(runRef(backend, topic, next)).then(started => {
      if (run === next && started.exists()) noteActive((started.data().lastActive as Timestamp).toMillis())
    }, onError)
    const recent = query(collection(runRef(backend, topic, next), 'messages'), orderBy('createdAt', 'desc'), limit(SHOWN_MESSAGES))
    stopMessages = onSnapshot(recent, messages => {
      const shown = messages.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) } as Message & { createdAt: Timestamp })).reverse()
      onMessages(shown, next)
      if (shown.length) noteActive(shown[shown.length - 1].createdAt.toMillis())
    }, e => {
      // A finished run's messages are not readable, which just means there is nothing to show
      if ((e as { code?: string }).code !== 'permission-denied') onError(e)
    })
  }, onError)
  return () => { stopTopic(); stopMessages() }
}

// ---- writing ----

const topicRef = (backend: Backend, topic: string) => doc(backend.db, 'chats', topic)
const runRef = (backend: Backend, topic: string, run: number) => doc(backend.db, 'chats', topic, 'runs', String(run))

// The topic's live run, if it has one, and how many runs the topic has had so far
async function findRun(transaction: Transaction, backend: Backend, topic: string) {
  const runs: number = (await transaction.get(topicRef(backend, topic))).data()?.runs ?? 0
  if (runs > 0) {
    const run = await transaction.get(runRef(backend, topic, runs))
    if (run.exists() && !isOver(run.data().lastActive, backend)) return { runs, live: run.data() as Run }
  }
  return { runs, live: null }
}

// Joins the topic's live run, or starts the next run if it is new or its last run is over
export async function openChat(backend: Backend, topic: string): Promise<ChatStart> {
  const limitsRef = doc(backend.db, 'users', backend.uid)
  return runTransaction(backend.db, async transaction => {
    const { runs, live } = await findRun(transaction, backend, topic)
    if (live) return { run: runs, started: false }
    const limits = (await transaction.get(limitsRef)).data() as Limits
    transaction.update(limitsRef, nextTopicCount(limits, backend))
    transaction.set(topicRef(backend, topic), { runs: runs + 1 })
    transaction.set(runRef(backend, topic, runs + 1), {
      startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '',
    })
    return { run: runs + 1, started: true }
  })
}

export async function sendMessage(backend: Backend, topic: string, author: string, text: string): Promise<ChatStart & { messageId: string }> {
  const limitsRef = doc(backend.db, 'users', backend.uid)
  return runTransaction(backend.db, async transaction => {
    const { runs, live } = await findRun(transaction, backend, topic)
    const limits = (await transaction.get(limitsRef)).data() as Limits
    const run = live ? runs : runs + 1
    const ref = runRef(backend, topic, run)
    transaction.update(limitsRef, {
      lastMessageAt: serverTimestamp(),
      ...nextMessageCount(limits, backend),
      ...(live ? {} : nextTopicCount(limits, backend)),
    })
    if (!live) transaction.set(topicRef(backend, topic), { runs: run })
    const message = doc(collection(ref, 'messages'))
    transaction.set(ref, {
      startedAt: live ? live.startedAt : serverTimestamp(),
      lastActive: serverTimestamp(),
      count: live ? live.count + 1 : 1,
      lastMessageId: message.id,
    })
    transaction.set(message, { author, text, createdAt: serverTimestamp() })
    return { run, started: !live, messageId: message.id }
  })
}
