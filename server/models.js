import mongoose from 'mongoose'

const { Schema } = mongoose
const userRef = { type: Schema.Types.ObjectId, ref: 'User' }

export const statuses = ['Open', 'In Progress', 'Waiting for Requester', 'Resolved']
export const priorities = ['P1', 'P2', 'P3', 'P4']
export const tags = ['authentication', 'billing', 'performance', 'ui', 'integration', 'data', 'access', 'feature-request']

const userSchema = new Schema({
  name: String,
  firstName: String,
  lastName: String,
  email: { type: String, required: true, unique: true },
  passwordHash: { type: String, required: true, select: false },
  role: { type: String, enum: ['agent', 'requester'], required: true },
}, { timestamps: true })

const historySchema = new Schema({
  actor: userRef,
  action: String,
  createdAt: { type: Date, default: Date.now },
}, { _id: false })

const cycleSchema = new Schema({
  startedAt: Date,
  policy: String,
  warningPercent: Number,
  responseDue: Date,
  resolutionDue: Date,
  firstResponseAt: Date,
  resolvedAt: Date,
}, { _id: false })

const ticketSchema = new Schema({
  number: { type: Number, required: true, unique: true },
  title: { type: String, required: true },
  description: { type: String, required: true },
  version: String,
  reproduction: String,
  status: { type: String, enum: statuses, default: 'Open' },
  priority: { type: String, enum: priorities, default: null },
  tags: [{ type: String, enum: tags }],
  requester: { ...userRef, required: true },
  category: { type: String, trim: true, maxlength: 60 },
  assignee: { ...userRef, default: null },
  resolution: { type: String, default: '' },
  sla: cycleSchema,
  previousCycles: { type: [cycleSchema], default: undefined },
  resolutionCycle: { type: Number, default: 0 },
  reopenedCount: { type: Number, default: 0 },
  resolvedAt: Date,
  nextSlaCheck: Date,
  incident: { type: Schema.Types.ObjectId, ref: 'Incident' },
  investigationRevision: { type: Number, default: 0, select: false },
  investigationReview: { type: new Schema({
    summary: String, impact: String, possibleCause: String, troubleshooting: String,
    questions: String, nextAction: String, solutions: String, majorIncident: String,
  }, { _id: false }), select: false },
  investigation: {
    current: { type: Schema.Types.Mixed, select: false },
    dueAt: { type: Date, select: false },
    leaseUntil: { type: Date, select: false },
    attempts: { type: [Date], default: undefined, select: false },
    writes: { type: [new Schema({ token: String, expiresAt: Date }, { _id: false })], default: undefined, select: false },
    issue: { type: String, select: false },
  },
  history: [historySchema],
}, { timestamps: true, optimisticConcurrency: true })
ticketSchema.index({ requester: 1, updatedAt: -1 })
ticketSchema.index({ status: 1, updatedAt: -1 })
ticketSchema.index({ priority: 1, updatedAt: -1 })
ticketSchema.index({ nextSlaCheck: 1 }, { sparse: true })
ticketSchema.index({ createdAt: 1 })
ticketSchema.index({ incident: 1 }, { sparse: true })
ticketSchema.index({ 'investigation.dueAt': 1 }, { sparse: true })
ticketSchema.index({ 'investigation.leaseUntil': 1 }, { sparse: true })

const messageSchema = new Schema({
  ticket: { type: Schema.Types.ObjectId, ref: 'Ticket', required: true },
  author: { ...userRef, required: true },
  body: { type: String, required: true },
  visibility: { type: String, enum: ['public', 'internal'], required: true },
  supportReply: { type: Boolean, select: false },
  cycleStartedAt: { type: Date, select: false },
  investigationEvidence: { type: String, enum: ['observation', 'verified'], select: false },
}, { timestamps: true })
messageSchema.index({ ticket: 1, createdAt: 1 })
messageSchema.index({ ticket: 1, cycleStartedAt: 1, supportReply: 1, createdAt: 1 }, { sparse: true })

const Counter = mongoose.model('Counter', new Schema({ _id: String, value: Number }))
export const User = mongoose.model('User', userSchema)
export const Ticket = mongoose.model('Ticket', ticketSchema)
export const Message = mongoose.model('Message', messageSchema)

const investigationHistory = new Schema({
  ticket: { type: Schema.Types.ObjectId, required: true },
  revision: { type: Number, required: true },
  analyzedAt: { type: Date, required: true },
  output: { type: Schema.Types.Mixed, required: true },
}, { versionKey: false })
investigationHistory.index({ ticket: 1, revision: -1 }, { unique: true })
export const InvestigationHistory = mongoose.model('InvestigationHistory', investigationHistory)

export async function nextTicketNumber() {
  const counter = await Counter.findOneAndUpdate(
    { _id: 'tickets' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' },
  )
  return counter.value
}
