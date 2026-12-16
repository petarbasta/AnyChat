import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth, signInAnonymously, signOut } from 'firebase/auth'
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore'

export type Backend = {
  db: Firestore
  // Anonymous, invisible to the visitor; it identifies one browser
  uid: string
  // Server time minus this device's time, so a wrong device clock doesn't break expiry
  clockOffset: number
}

// Errors that mean the saved sign-in can't be used again
const GONE = ['auth/invalid-refresh-token', 'auth/user-not-found', 'auth/user-disabled', 'auth/user-token-expired']

export async function connect(): Promise<Backend> {
  let config: object = { projectId: 'demo-anychat', apiKey: 'demo' }
  let clockOffset = 0
  if (!import.meta.env.DEV) {
    // Firebase Hosting serves the project's web config at this URL
    const response = await fetch('/__/firebase/init.json', { cache: 'no-store' })
    const serverDate = response.headers.get('date')
    if (serverDate) clockOffset = Date.parse(serverDate) - Date.now()
    config = await response.json()
  }
  const app = initializeApp(config)
  const auth = getAuth(app)
  const db = getFirestore(app)
  if (import.meta.env.DEV) {
    // The emulators run on the same machine as the dev server, so a phone using that machine's address finds them too
    const host = location.hostname === 'localhost' ? '127.0.0.1' : location.hostname
    connectAuthEmulator(auth, `http://${host}:9099`, { disableWarnings: true })
    connectFirestoreEmulator(db, host, 8080)
  }
  // Reuses the same anonymous account on later visits
  await auth.authStateReady()
  let user = auth.currentUser
  if (user) {
    try {
      await user.getIdToken()
    } catch (e) {
      // The saved account no longer exists (always the case after the emulators restart), so start a new one
      if (!GONE.includes((e as { code?: string }).code ?? '')) throw e
      await signOut(auth)
      user = null
    }
  }
  user ??= (await signInAnonymously(auth)).user
  return { db, uid: user.uid, clockOffset }
}
