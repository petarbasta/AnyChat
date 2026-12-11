import { initializeApp } from 'firebase/app'
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore'

export type Backend = {
  db: Firestore
  // Server time minus this device's time, so a wrong device clock doesn't break expiry
  clockOffset: number
}

export async function connect(): Promise<Backend> {
  if (import.meta.env.DEV) {
    const db = getFirestore(initializeApp({ projectId: 'demo-anychat' }))
    connectFirestoreEmulator(db, '127.0.0.1', 8080)
    return { db, clockOffset: 0 }
  }
  // Firebase Hosting serves the project's web config at this URL
  const response = await fetch('/__/firebase/init.json', { cache: 'no-store' })
  const serverDate = response.headers.get('date')
  const clockOffset = serverDate ? Date.parse(serverDate) - Date.now() : 0
  return { db: getFirestore(initializeApp(await response.json())), clockOffset }
}
