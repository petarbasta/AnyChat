import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import './overlay-scroll.css'

const GAP = 6 // space between the thumb and the header / bottom edge
const HIDE_AFTER_MS = 900

// A scrolling box whose thumb floats over the content while you scroll or hover. It starts below the
// sticky <thead>, so it only runs alongside the rows.
export default function OverlayScroll({ style, className, outerClassName = 'w-100', outerStyle, children }: {
  style?: CSSProperties, className?: string, outerClassName?: string, outerStyle?: CSSProperties, children: ReactNode
}) {
  const area = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState({ top: 0, height: 0 })
  const [shown, setShown] = useState(false)
  const hideTimer = useRef(0)
  const drag = useRef<{ startY: number, startScroll: number } | null>(null)

  // Where the thumb goes: the track runs from just under the header to just above the bottom
  function geometry(el: HTMLDivElement) {
    const trackTop = el.clientTop + (el.querySelector<HTMLElement>(':scope > table > thead')?.offsetHeight ?? 0) + GAP
    const track = el.clientTop + el.clientHeight - GAP - trackTop
    const overflow = el.scrollHeight - el.clientHeight
    const height = Math.max(36, track * el.clientHeight / el.scrollHeight)
    return { trackTop, track, overflow, height }
  }

  function measure() {
    const el = area.current
    if (!el) return
    const { trackTop, track, overflow, height } = geometry(el)
    if (overflow <= 1 || track <= height) return setThumb({ top: 0, height: 0 })
    setThumb({ top: trackTop + el.scrollTop / overflow * (track - height), height })
  }

  function flash() {
    setShown(true)
    clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => { if (!drag.current) setShown(false) }, HIDE_AFTER_MS)
  }

  useEffect(() => {
    const el = area.current!
    const watcher = new ResizeObserver(measure)
    watcher.observe(el)
    const watchChildren = () => { for (const child of Array.from(el.children)) watcher.observe(child) }
    watchChildren()
    // Children come and go (e.g. the username form), so re-watch and re-measure when they change
    const mutations = new MutationObserver(() => { watchChildren(); measure() })
    mutations.observe(el, { childList: true, subtree: true })
    measure()
    return () => { watcher.disconnect(); mutations.disconnect(); clearTimeout(hideTimer.current) }
  }, [])

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { startY: event.clientY, startScroll: area.current!.scrollTop }
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const el = area.current
    if (!drag.current || !el) return
    const { track, overflow, height } = geometry(el)
    el.scrollTop = drag.current.startScroll + (event.clientY - drag.current.startY) * overflow / (track - height)
  }

  function endDrag() {
    drag.current = null
    flash()
  }

  return (
    <div className={outerClassName} style={{ position: 'relative', display: 'flex', flex: '1 1 auto', minHeight: 160, minWidth: 0, ...outerStyle }}
      onMouseEnter={() => { clearTimeout(hideTimer.current); setShown(true) }} onMouseLeave={flash}>
      <div ref={area} className={`overlay-scroll-area ${className ?? ''}`} style={{ flex: 1, minWidth: 0, overflowY: 'auto', ...style }}
        onScroll={() => { measure(); flash() }}>
        {children}
      </div>
      {thumb.height > 0 && (
        <div className="overlay-scroll-thumb" aria-hidden="true"
          style={{ top: thumb.top, height: thumb.height, opacity: shown ? 0.92 : 0, pointerEvents: shown ? 'auto' : 'none' }}
          onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} />
      )}
    </div>
  )
}
