import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { connect, type Backend } from './firebase'
import {
  ChatError, claimName, claimRandomName, ensureLimits, MAX_AUTHOR, MAX_TEXT, MAX_TOPIC, openChat, releaseName, sendMessage,
  isChatOver, timeLeft, timeLeftSince, toChatId, watchChats, watchMessages, type Chat, type ChatStart, type Message,
} from './chat'
import OverlayScroll from './OverlayScroll'
import { track } from './analytics'
import logo from './logo.jpg'
import './save-feedback.css'

const font: CSSProperties = { fontFamily: 'Courier' }
const panel: CSSProperties = { border: '2px solid grey', backgroundColor: '#FFE4C4' }
const button: CSSProperties = { ...font, backgroundColor: '#FF7F50', border: '2px solid grey', margin: '0 4px' }
// A held username frees up after 10 quiet minutes, so keep refreshing it while the page is open
const KEEP_NAME_MS = 4 * 60 * 1000
// Wide enough to show the list beside the chat
const WIDE = '(min-width: 950px)'
const RIGHT_MIN_HEIGHT = 460 // px of window height below which the chat side scrolls

// Same name, same colour
// Chats this browser has posted in, by topic and run, with the newest message it has seen there.
// Kept for an hour, well past any chat's end, so the list can mark chats with something new.
type Seen = Record<string, { id: string, at: number }>
const SEEN_KEY = 'seen'
const SEEN_FOR_MS = 60 * 60 * 1000
const runKey = (id: string, run: number) => `${id}/${run}`
function loadSeen(): Seen {
  try {
    const all = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Seen
    return Object.fromEntries(Object.entries(all).filter(([, entry]) => entry.at > Date.now() - SEEN_FOR_MS))
  } catch {
    return {}
  }
}
const DOT_PX = 12 // outline included

function authorColor(author: string) {
  let hash = 0
  for (const char of author) hash = (hash * 31 + char.charCodeAt(0)) % 360
  return `hsl(${hash}, 70%, 35%)`
}

// Topic names sent to analytics: lowercase and short, so the reports stay tidy
const label = (topic: string) => topic.toLowerCase().slice(0, MAX_TOPIC)

const clock = (ms: number) => {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const URGENT_MS = 2 * 60 * 1000

// Time left in the open chat: a quiet outline, then filled red in its last two minutes
function ChatTimer({ ms, className, style }: { ms: number, className?: string, style?: CSSProperties }) {
  const urgent = ms <= URGENT_MS
  return (
    <span className={className} role="timer" title="Time left before this chat disappears" style={{
      ...style, ...font, display: 'inline-flex', alignItems: 'center', gap: 5, lineHeight: 1, padding: '4px 10px', borderRadius: 999,
      fontSize: '.9rem', fontWeight: urgent ? 'bold' : 'normal',
      ...(urgent
        ? { backgroundColor: '#E24B4A', color: 'white', border: '2px solid grey' }
        : { color: 'dimgrey', border: '2px solid grey' }),
    }}>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
      </svg>
      {clock(ms)}
    </span>
  )
}

export default function App() {
  const [backend, setBackend] = useState<Backend | null>(null)
  const [chats, setChats] = useState<Chat[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [seen, setSeen] = useState(loadSeen)
  const [activeAt, setActiveAt] = useState(0) // when the open chat last had a message, 0 until known
  const [topic, setTopic] = useState('')
  const [name, setName] = useState('') // the username this visitor holds, once claimed
  const [nameDraft, setNameDraft] = useState('')
  const [editingName, setEditingName] = useState(false)
  const [nameSave, setNameSave] = useState<'idle' | 'saving'>('idle') // feedback on the username check button
  const [search, setSearch] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false) // a message is on its way to the server
  const [error, setError] = useState('')
  const [, setTick] = useState(0)
  const bottom = useRef<HTMLDivElement>(null)
  const sentOne = useRef(false) // whether this visit has sent a message yet

  const fail = (e: unknown) => {
    console.error(e)
    setError(e instanceof ChatError ? e.message : 'Something went wrong. Please try again in a moment.')
  }

  // Connect, sign in invisibly, and take back the saved username if it's still free
  useEffect(() => {
    connect().then(async connected => {
      await ensureLimits(connected)
      setBackend(connected)
      const saved = localStorage.getItem('username')
      let chosen = ''
      if (saved) {
        try {
          await claimName(connected, saved)
          lastClaim.current = Date.now()
          chosen = saved
        } catch (e) {
          if (!(e instanceof ChatError)) throw e
        }
      }
      // New visitors, or ones whose name was taken meanwhile, get a random name
      if (!chosen) {
        chosen = await claimRandomName(connected)
        lastClaim.current = Date.now()
      }
      localStorage.setItem('username', chosen)
      setName(chosen)
    }, fail)
    // Re-render every second for the countdowns
    const timer = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(timer)
  }, [])

  // Desktop shows the list beside the chat, so it stays live. On a phone it is only live on the list screen.
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches)
  useEffect(() => {
    const query = window.matchMedia(WIDE)
    const update = () => setWide(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  const listLive = wide || !current
  useEffect(() => backend && listLive ? watchChats(backend, setChats, fail) : undefined, [backend, listLive])

  useEffect(() => {
    setMessages([])
    setActiveAt(0)
    if (!backend || !current) return
    return watchMessages(backend, current, (shown, run) => {
      setMessages(shown)
      if (shown.length) markSeen(runKey(current, run), shown[shown.length - 1].id, false)
    }, setActiveAt, fail)
  }, [backend, current])

  useEffect(() => localStorage.setItem(SEEN_KEY, JSON.stringify(seen)), [seen])
  // Records the newest message seen in a run; `posted` starts tracking a run this browser just posted in
  function markSeen(key: string, id: string, posted: boolean) {
    setSeen(all => (posted || key in all) && all[key]?.id !== id ? { ...all, [key]: { id, at: Date.now() } } : all)
  }
  // Something new in a chat this browser posted in, since it last had the chat open
  const isUnread = (chat: Chat) => {
    const entry = seen[runKey(chat.id, chat.run)]
    return !!entry && chat.id !== current && chat.lastMessageId !== entry.id
  }

  // Claiming the name again keeps it held; remember when so a send doesn't have to
  const lastClaim = useRef(0)
  async function holdName(wanted: string) {
    await claimName(backend!, wanted)
    lastClaim.current = Date.now()
  }

  useEffect(() => {
    if (!backend || !name) return
    const timer = setInterval(() => holdName(name).catch(fail), KEEP_NAME_MS)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, name])

  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [messages])

  // Count searches once the visitor stops typing, without recording what they typed
  useEffect(() => {
    if (!search.trim()) return
    const timer = setTimeout(() => track('search_used'), 1500)
    return () => clearTimeout(timer)
  }, [search])

  const live = backend ? chats.filter(chat => timeLeft(chat, backend) > 0) : []
  const needle = search.trim().toLowerCase()
  const shown = needle ? live.filter(chat => chat.id.toLowerCase().includes(needle)) : live
  const openLeft = backend && activeAt ? timeLeftSince(activeAt, backend) : 0
  // The open chat's messages show until its run ends
  const visible = backend && activeAt && !isChatOver(activeAt, backend) ? messages : []

  async function chooseName(event: FormEvent) {
    event.preventDefault()
    const wanted = nameDraft.trim()
    if (!backend || !wanted || nameSave !== 'idle') return
    setError('')
    setNameSave('saving')
    try {
      await holdName(wanted)
      if (name && name.toLowerCase() !== wanted.toLowerCase()) await releaseName(backend, name)
      localStorage.setItem('username', wanted)
      if (wanted !== name) track('name_changed')
      setName(wanted)
      setEditingName(false)
    } catch (e) {
      fail(e)
    } finally {
      setNameSave('idle')
    }
  }

  function startChangingName() {
    setError('')
    setNameDraft(name)
    setEditingName(true)
  }

  // A topic's first run creates the topic; a later run brings an old topic back
  function noteStart(id: string, start: ChatStart) {
    if (!start.started) return
    track(start.run === 1 ? 'topic_created' : 'topic_recreated', { topic: label(id), run: start.run })
  }

  function join(topicName: string) {
    const id = toChatId(topicName)
    if (!backend || !id) return
    if (!name) {
      setError('Choose a username first.')
      return
    }
    setError('')
    setCurrent(id)
    track('chat_opened', { topic: label(id) })
    openChat(backend, id).then(start => noteStart(id, start), e => {
      setCurrent(null)
      fail(e)
    })
  }

  function startTopic(event: FormEvent) {
    event.preventDefault()
    join(topic)
    setTopic('')
  }

  async function send(event: FormEvent) {
    event.preventDefault()
    const text = draft.trim()
    if (!backend || !current || !text || !name || sending) return
    setError('')
    setDraft('')
    setSending(true)
    try {
      // Only if the page was asleep long enough that the name could have lapsed
      if (Date.now() - lastClaim.current > KEEP_NAME_MS) await holdName(name)
      const start = await sendMessage(backend, current, name, text)
      markSeen(runKey(current, start.run), start.messageId, true)
      track('message_sent', { topic: label(current) })
      if (!sentOne.current) {
        sentOne.current = true
        track('first_message', { topic: label(current) })
      }
      noteStart(current, start)
    } catch (e) {
      setDraft(typed => typed || text) // keep anything typed since
      fail(e)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="d-flex flex-wrap" style={{ height: '100vh', maxHeight: '100dvh', overflow: 'hidden', backgroundColor: '#FDB694' }}>
      <OverlayScroll className="d-flex flex-column align-items-center p-3" outerClassName={wide || !current ? '' : 'd-none'}
        outerStyle={{ flex: '1 1 340px', height: '100vh', maxHeight: '100dvh', minHeight: 0, ...(wide || !current ? {} : { display: 'none' }) }}>
        <img src={logo} alt="AnyChat" style={{ width: '60%', maxWidth: 320 }} />
        {editingName ? (
          <form className="mt-3 w-100" onSubmit={chooseName}
            style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', containerType: 'inline-size' }}
            onBlur={e => { if (nameSave === 'idle' && !e.currentTarget.contains(e.relatedTarget as Node | null)) setEditingName(false) }}
            onKeyDown={e => { if (e.key === 'Escape' && nameSave === 'idle') setEditingName(false) }}>
            <span />
            <input className="form-control rounded-pill text-center" maxLength={MAX_AUTHOR} autoFocus
              aria-label="Username" enterKeyHint="done"
              style={{ ...font, ...panel, backgroundColor: '#FDB694', width: 'clamp(160px, calc(100cqw - 190px), 320px)' }}
              placeholder="Choose a username" value={nameDraft}
              onFocus={e => e.target.select()}
              onChange={e => setNameDraft(e.target.value)} />
            <span className="d-flex flex-nowrap">
              <button className={`btn btn-sm ml-1 save-btn ${nameSave === 'saving' ? 'saving' : ''}`} style={button} type="submit" aria-label="Save username"
                aria-busy={nameSave === 'saving'} onMouseDown={e => e.preventDefault()} disabled={!nameDraft.trim()}>&#10003;</button>
              <button className={`btn btn-sm ml-1 cancel-btn ${nameSave === 'saving' ? 'saving' : ''}`} style={button} type="button" aria-label="Cancel"
                onMouseDown={e => e.preventDefault()} onClick={() => setEditingName(false)}>&#10005;</button>
            </span>
          </form>
        ) : (
          <div className="mt-3" style={font}>
            {name ? <>Chatting as{' '}
              <button type="button" className="btn btn-link p-0 align-baseline" title="Change username" onClick={startChangingName}
                style={{ ...font, color: authorColor(name), fontWeight: 'bold', textDecoration: 'none' }}>
                {name}<span aria-hidden="true" style={{ fontWeight: 'normal', fontSize: '1.3em', lineHeight: 1, display: 'inline-block', verticalAlign: '-0.13em', width: 0, whiteSpace: 'nowrap', marginLeft: '0.35em' }}>&#9998;</span>
              </button></> : 'Getting you a username... '}
          </div>
        )}
        <form className="w-100 text-center mt-2" onSubmit={startTopic}>
          <input className="form-control rounded-pill text-center" style={panel} maxLength={MAX_TOPIC}
            placeholder="Pick a new topic!" value={topic} onChange={e => setTopic(e.target.value)} />
          <button className="btn mt-2" style={button} type="submit" disabled={!name || !topic.trim()}>Talk about it</button>
          <button className="btn mt-2" style={button} type="button" disabled={!live.length || !name}
            onClick={() => join(live[Math.floor(Math.random() * live.length)].id)}>Random :)</button>
        </form>
        <h2 className="mt-4 mb-1" style={font}>Live Chats</h2>
        <label className="d-flex align-items-center mb-0 px-2" style={{
          ...panel, alignSelf: 'flex-end', width: 'max(28%, 7rem)', borderBottom: 'none', marginBottom: -2, position: 'relative', zIndex: 6,
          borderRadius: '12px 12px 0 0', cursor: 'text',
        }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="grey" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="10" cy="10" r="6.5" /><path d="M15 15l6 6" />
          </svg>
          <input className="form-control form-control-sm border-0 bg-transparent shadow-none px-2" style={font} maxLength={MAX_TOPIC}
            type="search" aria-label="Search live chats" placeholder="Search" value={search} onChange={e => setSearch(e.target.value)} />
        </label>
        <OverlayScroll style={{ ...panel, borderRadius: '16px 0 16px 16px' }}>
          {/* Fixed column widths, so a long topic wraps instead of moving the other columns */}
          <table className="table table-hover table-striped text-center mb-0" style={{ tableLayout: 'fixed' }}>
            <thead style={font}><tr>{[['', '8%'], ['Topic', '57%'], ['Time left', '35%']].map(([h, width]) => (
              <th key={h} style={{ width, position: 'sticky', top: 0, zIndex: 1, whiteSpace: 'nowrap', padding: '.75rem .25rem', backgroundColor: '#FFE4C4', boxShadow: 'inset 0 -2px 0 grey' }}>{h}</th>
            ))}</tr></thead>
            <tbody>
              {shown.map(chat => (
                <tr key={chat.id} onClick={() => join(chat.id)} style={{ cursor: name ? 'pointer' : 'not-allowed' }}>
                  <td className="px-0">
                    {isUnread(chat) && <span role="img" aria-label="New messages" title="New messages" style={{
                      display: 'inline-block', width: DOT_PX, height: DOT_PX, borderRadius: '50%', backgroundColor: '#FF7F50', border: '1.5px solid #993C1D', verticalAlign: 'middle',
                    }} />}
                  </td>
                  <td style={{ overflowWrap: 'anywhere' }}>{chat.id}</td>
                  <td>{clock(timeLeft(chat, backend!))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!shown.length && (
            <p className="text-center text-muted my-2" style={font}>
              {live.length ? 'No chats match your search.' : 'No live chats yet. Start one!'}
            </p>
          )}
        </OverlayScroll>
      </OverlayScroll>

      {/* Below RIGHT_MIN_HEIGHT the chat side stops shrinking and scrolls instead */}
      <OverlayScroll outerClassName={wide || current ? '' : 'd-none'}
        outerStyle={{ flex: '1 1 420px', height: '100vh', maxHeight: '100dvh', minHeight: 0, ...(wide || current ? {} : { display: 'none' }) }}>
      <div className="d-flex flex-column p-3" style={{ height: '100%', minHeight: RIGHT_MIN_HEIGHT, boxSizing: 'border-box' }}>
        <div className="rounded-lg d-flex flex-column flex-grow-1 p-3" style={{ ...panel, minHeight: 0 }}>
          {/* On a phone the timer shares the back button's row; on desktop it sits level with the title */}
          {!wide && (
            <div className="d-flex align-items-center mb-2">
              <button className="btn btn-sm" style={button} type="button"
                onClick={() => setCurrent(null)}>&larr; Topics</button>
              {openLeft > 0 && <ChatTimer ms={openLeft} className="ml-auto" />}
            </div>
          )}
          <div className="mb-2" style={{ position: 'relative' }}>
            {wide && openLeft > 0 && (
              <ChatTimer ms={openLeft} style={{ position: 'absolute', right: 0, top: '50%', transform: 'translateY(-50%)' }} />
            )}
            {/* Side padding on desktop keeps a long title clear of the timer and still centred */}
            <h1 className="text-center h3 mb-0" style={{ ...font, padding: wide ? '0 5.5rem' : undefined }} title={current ?? undefined}>
              {current ? <>
                <small className="d-block text-muted" style={{ fontSize: '.75rem', letterSpacing: '.12em', textTransform: 'uppercase' }}>
                  Chatting about
                </small>
                {/* Two lines at most; the full name shows on hover */}
                <span style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' }}>
                  {current}
                </span>
              </> : 'Select a topic to begin chatting'}
            </h1>
          </div>
          <hr className="w-100 mt-1" />
          {/* Same floating thumb as Live Chats; one wrapper div so it re-measures as messages arrive */}
          <OverlayScroll style={{ ...font, wordBreak: 'break-word', paddingRight: 16 }}>
            <div>
              {visible.map(message => (
                <div key={message.id} style={{ whiteSpace: 'pre-wrap' }}>
                  <span style={{ color: authorColor(message.author) }}>{message.author}:</span> {message.text}
                </div>
              ))}
              <div ref={bottom} />
            </div>
          </OverlayScroll>
          <small className="text-muted text-center">
            Chats disappear after 10 quiet minutes. Don't share anything private.{' '}
            <a href="/privacy.html">Privacy</a>
          </small>
        </div>
        {error && <div className="alert alert-danger mt-2 mb-0">{error}</div>}
        <form className="d-flex mt-2" onSubmit={send}>
          <textarea className="rounded-lg flex-grow-1 p-2" style={{ ...panel, height: 80, fontSize: 16, resize: 'none' }} maxLength={MAX_TEXT}
            placeholder="Send a message" value={draft} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                e.currentTarget.form!.requestSubmit()
              }
            }} />
          <button className={`btn send-btn ${sending ? 'saving' : ''}`} style={button} type="submit" aria-busy={sending}
            disabled={!current || !name}>Send</button>
        </form>
      </div>
      </OverlayScroll>
    </div>
  )
}
