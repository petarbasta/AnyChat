// Sends an event to Google Analytics (the gtag snippet lives in index.html).
// Does nothing if the snippet is blocked, so the app never breaks because of tracking.
export function track(name: string, params?: Record<string, string | number | boolean>) {
  try {
    const gtag = (window as any).gtag
    if (typeof gtag === 'function') gtag('event', name, params)
  } catch {
    // ignore
  }
}
