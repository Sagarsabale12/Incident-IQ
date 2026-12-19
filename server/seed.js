import mongoose from 'mongoose'
import { nextTicketNumber, Ticket, User } from './models.js'
import { hashPassword } from './password.js'
import { loadAppEnv } from './env.js'

const accounts = [
  { name: 'Alex Morgan', email: 'agent@example.com', role: 'agent' },
  { name: 'Sam Rivera', email: 'sam@example.com', role: 'agent' },
  { name: 'Jamie Chen', email: 'requester@example.com', role: 'requester' },
]
const examples = [
  ['Users cannot sign in after the latest release', 'The entire workspace receives an authentication error when signing in. There is no known workaround.', 'Open', 'P1', ['authentication', 'access']],
  ['Invoice export returns a blank PDF', 'The invoice download is empty for this workspace. The web view still shows the correct totals.', 'Open', 'P3', ['billing']],
  ['Add CSV download to the audit history', 'The finance team would like to export a filtered audit history for internal reviews.', 'Open', null, ['feature-request']],
  ['Dashboard takes too long to load', 'The overview takes over twenty seconds to load for workspaces with several active projects.', 'In Progress', 'P2', ['performance']],
  ['Webhook delivery retries after success', 'The integration receives duplicate payloads after returning a success response.', 'In Progress', 'P2', ['integration']],
  ['Invite link expires immediately', 'A new teammate opened their invite link and saw an expired message. Support requested the invitation timestamp.', 'Waiting for Requester', 'P3', ['access']],
  ['Date filter resets on refresh', 'Refreshing the activity view resets the selected date range.', 'Waiting for Requester', 'P4', ['ui']],
  ['Profile changes show an outdated avatar', 'The avatar cache continued serving an old profile image. The cache is now invalidated on upload.', 'Resolved', 'P4', ['ui']],
  ['Search misses archived records', 'Archived records were missing from filtered results. The archived records index was rebuilt.', 'Resolved', 'P3', ['data']],
]

try {
  loadAppEnv()
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in .env before seeding.')
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 })
  const password = process.env.DEMO_PASSWORD || 'Demo-IQ!2026'
  if (process.env.NODE_ENV === 'production' && !process.env.DEMO_PASSWORD) {
    throw new Error('Set DEMO_PASSWORD before seeding a production environment.')
  }
  const passwordHash = await hashPassword(password)
  const [agent, secondAgent, requester] = await Promise.all(accounts.map((account) => User.findOneAndUpdate(
    { email: account.email }, { $setOnInsert: { ...account, passwordHash } }, { upsert: true, returnDocument: 'after' },
  )))
  for (const [index, [title, description, status, priority, tags]] of examples.entries()) {
    if (await Ticket.exists({ title, requester: requester.id })) continue
    await Ticket.create({
      number: await nextTicketNumber(), title, description, status, priority, tags, requester: requester.id,
      assignee: status === 'Open' ? null : [agent.id, secondAgent.id][index % 2],
      resolution: status === 'Resolved' ? description : '',
      history: [{ actor: requester.id, action: 'Created ticket' }],
    })
  }
  console.log('Seeded Incident-IQ demo accounts and tickets.')
} catch (error) {
  console.error('Unable to seed Incident-IQ.', error.message)
  process.exitCode = 1
} finally {
  await mongoose.disconnect()
}
