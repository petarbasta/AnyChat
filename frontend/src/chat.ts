import {
  collection, doc, limit, onSnapshot, orderBy, query, runTransaction,
  serverTimestamp, Timestamp, where,
} from 'firebase/firestore'
import type { Backend } from './firebase'

// These limits are also enforced in firestore.rules
export const CHAT_LIFETIME_MS = 10 * 60 * 1000
export const MAX_TOPIC = 60
export const MAX_AUTHOR = 20
export const MAX_TEXT = 500
const SHOWN_MESSAGES = 50

export type Chat = { id: string, count: number, startedAt: Timestamp, lastActive: Timestamp }
export type Message = { id: string, author: string, text: string }

export const timeLeft = (chat: Chat, backend: Backend) =>
  chat.lastActive.toMillis() + CHAT_LIFETIME_MS - (Date.now() + backend.clockOffset)

// Topics become document IDs, which can't contain "/" or take a few reserved forms
export function toChatId(topic: string): string | null {
  const id = topic.trim().replace(/\//g, '-').slice(0, MAX_TOPIC).trim()
  return !id || id === '.' || id === '..' || /^__.*__$/.test(id) ? null : id
}

export function watchChats(backend: Backend, onChats: (chats: Chat[]) => void, onError: (e: Error) => void) {
  const cutoff = Timestamp.fromMillis(Date.now() + backend.clockOffset - CHAT_LIFETIME_MS)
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

// Starts the chat if it is new or has expired
export async function openChat(backend: Backend, chatId: string) {
  const ref = doc(backend.db, 'chats', chatId)
  await runTransaction(backend.db, async transaction => {
    const snapshot = await transaction.get(ref)
    if (snapshot.exists() && timeLeft(snapshot.data() as Chat, backend) > 0) return
    transaction.set(ref, {
      startedAt: serverTimestamp(), lastActive: serverTimestamp(), count: 0, lastMessageId: '',
    })
  })
}

export async function sendMessage(backend: Backend, chatId: string, author: string, text: string) {
  const ref = doc(backend.db, 'chats', chatId)
  const message = doc(collection(ref, 'messages'))
  await runTransaction(backend.db, async transaction => {
    const snapshot = await transaction.get(ref)
    const alive = snapshot.exists() && timeLeft(snapshot.data() as Chat, backend) > 0
    transaction.set(ref, {
      startedAt: alive ? snapshot.data()!.startedAt : serverTimestamp(),
      lastActive: serverTimestamp(),
      count: alive ? snapshot.data()!.count + 1 : 1,
      lastMessageId: message.id,
    })
    transaction.set(message, { author, text, createdAt: serverTimestamp() })
  })
}
