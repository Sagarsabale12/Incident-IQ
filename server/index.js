import mongoose from 'mongoose'
import MongoStore from 'connect-mongo'
import { createApp } from './app.js'
import { getOpenRouterSettings, loadAppEnv } from './env.js'
import { startSlaMonitor } from './sla.js'

try {
  loadAppEnv()
  const { MONGODB_URI, SESSION_SECRET, APP_ORIGIN, HOST = '127.0.0.1', PORT = 3001 } = process.env
  if (!MONGODB_URI || !SESSION_SECRET || SESSION_SECRET.length < 24 || SESSION_SECRET === 'replace-with-a-long-random-value') {
    throw new Error('Set MONGODB_URI and a unique SESSION_SECRET of at least 24 characters in .env.')
  }
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 5000 })
  const sessionStore = MongoStore.create({ mongoUrl: MONGODB_URI })
  sessionStore.on('error', (error) => console.error('Session store error', error.name))
  const app = createApp({
    sessionStore,
    secret: SESSION_SECRET,
    appOrigin: APP_ORIGIN,
    openRouter: getOpenRouterSettings(),
  })
  app.listen(Number(PORT), HOST, () => console.log(`Incident-IQ available at http://${HOST}:${PORT}`))
  app.locals.startInvestigations()
  startSlaMonitor()
} catch (error) {
  console.error('Unable to start Incident-IQ.', error.message)
  process.exit(1)
}
