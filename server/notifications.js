import mongoose from 'mongoose'
import { User } from './models.js'

const { ObjectId } = mongoose.Schema.Types
const schema = new mongoose.Schema({
  recipient: { type: ObjectId, required: true },
  ticket: { type: ObjectId, required: true },
  number: Number,
  event: String,
  key: String,
  createdAt: { type: Date, default: Date.now },
  readAt: Date,
})
schema.index({ recipient: 1, key: 1 }, { unique: true })
schema.index({ recipient: 1, createdAt: -1, _id: -1 })
schema.index({ recipient: 1, readAt: 1 })
export const Notification = mongoose.model('Notification', schema)

export async function notify(ticket, event, { internal = false, key = new mongoose.Types.ObjectId().toString() } = {}) {
  const agents = await User.find({ role: 'agent' }).select('_id').lean()
  const recipients = agents.map(({ _id }) => _id)
  if (!internal && ticket.requester) recipients.push(ticket.requester)
  if (!recipients.length) return
  await Notification.init()
  await Notification.bulkWrite(recipients.map((recipient) => ({
    updateOne: {
      filter: { recipient, key },
      update: { $setOnInsert: { ticket: ticket._id, number: ticket.number, event, createdAt: new Date() } },
      upsert: true,
    },
  })))
}

function notifications(user) {
  return Notification.find({ recipient: user.id }).select('-recipient -key -__v').sort({ createdAt: -1, _id: -1 })
}

export function registerNotifications(router, sessionStore) {
  router.get('/notifications', async (req, res) => {
    const [items, unread] = await Promise.all([
      notifications(req.user).limit(100).lean(),
      Notification.countDocuments({ recipient: req.user.id, readAt: null }),
    ])
    res.json({ items, unread })
  })
  router.post('/notifications/read', async (req, res) => {
    await Notification.updateMany({ recipient: req.user.id, readAt: null }, { readAt: new Date() })
    res.sendStatus(204)
  })
  router.post('/notifications/:id/read', async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400)
    const item = await Notification.updateOne({ _id: req.params.id, recipient: req.user.id }, { readAt: new Date() })
    res.sendStatus(item.matchedCount ? 204 : 404)
  })
  router.get('/events', (req, res) => {
    const origin = req.get('Origin')
    if (req.get('Sec-Fetch-Site') === 'cross-site' || (origin && origin !== `${req.protocol}://${req.get('host')}`)) return res.sendStatus(403)
    const { user, sessionID } = req
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    let latest
    let closed = false
    let timer
    const send = (event) => res.write(`event: ${event}\ndata: {}\n\n`)
    const poll = async () => {
      try {
        const session = await new Promise((resolve, reject) => sessionStore.get(sessionID, (error, data) => error ? reject(error) : resolve(data)))
        if (closed) return
        if (session?.userId !== user.id || session.role !== user.role ||
            new Date(session.cookie?.expires).getTime() <= Date.now() || !await User.exists({ _id: user.id, role: user.role })) {
          if (!closed) { send('expired'); res.end() }
          return
        }
        const item = await notifications(user).select('_id').findOne().lean()
        if (closed) return
        const id = item?._id.toString() ?? ''
        if (latest !== id) { latest = id; send('refresh') }
        else res.write(': heartbeat\n\n')
        timer = setTimeout(poll, 2000)
      } catch {
        if (!closed) res.end()
      }
    }
    res.once('close', () => { closed = true; clearTimeout(timer) })
    void poll()
  })
}
