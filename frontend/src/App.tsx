import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react'
import { connect, type Backend } from './firebase'
import {
  MAX_AUTHOR, MAX_TEXT, MAX_TOPIC, openChat, sendMessage, timeLeft, toChatId,
  watchChats, watchMessages, type Chat, type Message,
} from './chat'
import logo from './logo.jpg'

const font: CSSProperties = { fontFamily: 'Courier' }
const panel: CSSProperties = { border: '2px solid grey', backgroundColor: '#FFE4C4' }
const button: CSSProperties = { ...font, backgroundColor: '#FF7F50', border: '2px solid grey', margin: '0 4px' }

// Same name, same colour
function authorColor(author: string) {
  let hash = 0
  for (const char of author) hash = (hash * 31 + char.charCodeAt(0)) % 360
  return `hsl(${hash}, 70%, 35%)`
}

const clock = (ms: number) => {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export default function App() {
  const [backend, setBackend] = useState<Backend | null>(null)
  const [chats, setChats] = useState<Chat[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [topic, setTopic] = useState('')
  const [username, setUsername] = useState(() => localStorage.getItem('username') ?? '')
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [, setTick] = useState(0)
  const bottom = useRef<HTMLDivElement>(null)

  const fail = (e: Error) => {
    console.error(e)
    setError('Something went wrong. Please try again in a moment.')
  }

  useEffect(() => {
    connect().then(setBackend, fail)
    // Re-render every second for the countdowns
    const timer = setInterval(() => setTick(t => t + 1), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => backend ? watchChats(backend, setChats, fail) : undefined, [backend])

  useEffect(() => {
    setMessages([])
    return backend && current ? watchMessages(backend, current, setMessages, fail) : undefined
  }, [backend, current])

  useEffect(() => { bottom.current?.scrollIntoView({ block: 'nearest' }) }, [messages])

  const live = backend ? chats.filter(chat => timeLeft(chat, backend) > 0) : []
  const currentChat = live.find(chat => chat.id === current)
  const visible = currentChat ? messages : []

  const name = username.trim()

  function changeUsername(value: string) {
    setUsername(value)
    localStorage.setItem('username', value.trim())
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
    openChat(backend, id).catch(fail)
  }

  function startTopic(event: FormEvent) {
    event.preventDefault()
    join(topic)
    setTopic('')
  }

  function send(event: FormEvent) {
    event.preventDefault()
    const text = draft.trim()
    if (!backend || !current || !text || !name) return
    setError('')
    setDraft('')
    sendMessage(backend, current, name, text).catch(e => {
      setDraft(text)
      fail(e)
    })
  }

  return (
    <div className="d-flex flex-wrap" style={{ minHeight: '100vh', backgroundColor: '#FDB694' }}>
      <div className="d-flex flex-column align-items-center p-3" style={{ flex: '1 1 340px' }}>
        <img src={logo} alt="AnyChat" style={{ width: '60%', maxWidth: 320 }} />
        <input className="form-control rounded-pill text-center mt-3" maxLength={MAX_AUTHOR}
          style={{ ...font, ...panel, backgroundColor: '#FDB694' }}
          placeholder="Choose a username to start" value={username} onChange={e => changeUsername(e.target.value)} />
        <form className="w-100 text-center mt-2" onSubmit={startTopic}>
          <input className="form-control rounded-pill text-center" style={panel} maxLength={MAX_TOPIC}
            placeholder="Pick a new topic!" value={topic} onChange={e => setTopic(e.target.value)} />
          <button className="btn mt-2" style={button} type="submit" disabled={!name}>Talk about it</button>
          <button className="btn mt-2" style={button} type="button" disabled={!live.length || !name}
            onClick={() => join(live[Math.floor(Math.random() * live.length)].id)}>Random :)</button>
        </form>
        <h2 className="mt-4" style={font}>Live Chats</h2>
        <div className="rounded-lg w-100" style={{ ...panel, maxHeight: 320, overflowY: 'auto' }}>
          <table className="table table-hover table-striped text-center mb-0" style={{ wordBreak: 'break-word' }}>
            <thead style={font}><tr><th>Topic</th><th>Number of Messages</th><th>Time left</th></tr></thead>
            <tbody>
              {live.map(chat => (
                <tr key={chat.id} onClick={() => join(chat.id)} style={{ cursor: name ? 'pointer' : 'not-allowed' }}>
                  <td>{chat.id}</td>
                  <td>{chat.count}</td>
                  <td>{clock(timeLeft(chat, backend!))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="d-flex flex-column p-3" style={{ flex: '1 1 420px', height: '100vh' }}>
        <div className="rounded-lg d-flex flex-column flex-grow-1 p-3" style={{ ...panel, minHeight: 0 }}>
          <h1 className="text-center h3" style={{ ...font, wordBreak: 'break-word' }}>
            {current ? `Chatting about: ${current}` : 'Select a topic to begin chatting'}
          </h1>
          <hr className="w-100 mt-1" />
          <div className="flex-grow-1" style={{ ...font, minHeight: 0, overflowY: 'auto', wordBreak: 'break-word' }}>
            {visible.map(message => (
              <div key={message.id} style={{ whiteSpace: 'pre-wrap' }}>
                <span style={{ color: authorColor(message.author) }}>{message.author}:</span> {message.text}
              </div>
            ))}
            <div ref={bottom} />
          </div>
          <small className="text-muted text-center">Chats disappear after 10 quiet minutes. Don't share anything private.</small>
        </div>
        {error && <div className="alert alert-danger mt-2 mb-0">{error}</div>}
        <form className="d-flex mt-2" onSubmit={send}>
          <textarea className="rounded-lg flex-grow-1 p-2" style={{ ...panel, height: 80 }} maxLength={MAX_TEXT}
            placeholder="Send a message" value={draft} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                e.currentTarget.form!.requestSubmit()
              }
            }} />
          <button className="btn" style={button} type="submit" disabled={!current || !name}>Send</button>
        </form>
      </div>
    </div>
  )
}
