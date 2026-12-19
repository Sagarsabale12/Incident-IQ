import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { resolve, extname, relative, isAbsolute } from 'node:path'
import { pipeline } from 'node:stream/promises'
import mongoose from 'mongoose'
import multer from 'multer'
import { notify } from './notifications.js'

const { ObjectId } = mongoose.Schema.Types
const schema = new mongoose.Schema({
  ticket: { type: ObjectId, required: true },
  message: ObjectId,
  author: { type: ObjectId, required: true },
  visibility: { type: String, enum: ['public', 'internal'], required: true },
  kind: { type: String, enum: ['ticket', 'message', 'resolution'], required: true },
  key: { type: String, required: true, unique: true, select: false },
  name: String,
  mime: String,
  size: Number,
}, { timestamps: true })
schema.index({ ticket: 1, visibility: 1, createdAt: 1 })
export const Attachment = mongoose.model('Attachment', schema)
const types = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.log': 'text/plain',
}
function httpError(status, message) { return Object.assign(new Error(message), { status }) }

function readFileInfo(file) {
  const name = file.originalname.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(-180)
  const mime = types[extname(name).toLowerCase()]
  const contents = file.buffer
  if (!mime || !contents.length || ![mime, '', 'application/octet-stream', 'application/x-log'].includes(file.mimetype)) {
    throw httpError(415, 'Choose a PNG, JPEG, PDF, TXT or LOG file with a matching content type.')
  }
  let valid
  switch (mime) {
    case 'image/png': valid = contents.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'; break
    case 'image/jpeg': valid = contents.subarray(0, 3).toString('hex') === 'ffd8ff'; break
    case 'application/pdf': valid = contents.subarray(0, 5).toString('ascii') === '%PDF-'; break
    default:
      try { valid = !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(new TextDecoder('utf-8', { fatal: true }).decode(contents)) }
      catch { valid = false }
  }
  if (!valid) throw httpError(415, 'File contents do not match the selected file type.')
  return { name, mime, size: file.size }
}

export function createAttachments(router, environment, findTicket, webRoot, removeFromInvestigation) {
  const root = resolve(environment.ATTACHMENT_DIR || '.local/uploads')
  const fromWebRoot = relative(resolve(webRoot), root)
  if (!fromWebRoot || (!fromWebRoot.startsWith('..') && !isAbsolute(fromWebRoot))) {
    throw new Error('ATTACHMENT_DIR must be outside the public web directory.')
  }
  const maxFiles = Math.min(10, Math.max(1, Number.parseInt(environment.ATTACHMENT_MAX_FILES, 10) || 5))
  const upload = multer({ storage: multer.memoryStorage(), limits: {
    files: maxFiles, fileSize: 10 * 1024 * 1024, fields: 8, fieldSize: 16 * 1024, parts: maxFiles + 8,
  } }).array('files', maxFiles)
  const parse = (req, res, next) => {
    if (!req.is('multipart/form-data')) return next()
    upload(req, res, (error) => {
      if (error instanceof multer.MulterError) return next(httpError(413, 'Upload up to ' + maxFiles + ' files, 10 MB per file.'))
      if (error) return next(httpError(400, 'Invalid upload.'))
      try { req.uploads = req.files.map((file) => ({ ...readFileInfo(file), contents: file.buffer })); next() }
      catch (error) { next(error) }
    })
  }

  async function persist(req, ticket, { kind, message, visibility = 'public' }, save) {
    if (!req.uploads?.length) return save()
    const written = []
    const items = req.uploads.map(({ contents, ...info }) => ({
      contents, metadata: { ...info, _id: new mongoose.Types.ObjectId(), key: randomUUID(), ticket: ticket._id,
        author: req.user.id, message, kind, visibility },
    }))
    try {
      await mkdir(root, { recursive: true })
      for (const { contents, metadata } of items) {
        await writeFile(resolve(root, metadata.key), contents, { flag: 'wx', mode: 0o600 })
        written.push(metadata)
      }
      await Attachment.insertMany(written)
      return await save()
    } catch (error) {
      await Attachment.deleteMany({ _id: { $in: written.map(({ _id }) => _id) } }).catch(() => {})
      await Promise.allSettled(written.map(({ key }) => unlink(resolve(root, key))))
      throw error
    }
  }
  const scope = (req, ticket) => ({ ticket: ticket._id, ...(req.user.role === 'agent' ? {} : { visibility: 'public' }) })
  router.get('/upload-limits', (req, res) => res.json({ maxFiles, maxBytes: 10 * 1024 * 1024 }))
  router.get('/tickets/:id/attachments', async (req, res) => {
    const ticket = await findTicket(req)
    res.json(await Attachment.find(scope(req, ticket)).select('-__v').sort('createdAt').lean())
  })
  router.get('/tickets/:id/attachments/:fileId', async (req, res) => {
    const ticket = await findTicket(req)
    if (!mongoose.isObjectIdOrHexString(req.params.fileId)) return res.sendStatus(404)
    const file = await Attachment.findOne({ ...scope(req, ticket), _id: req.params.fileId }).select('+key').lean()
    if (!file || !/^[a-f0-9-]{36}$/.test(file.key)) return res.sendStatus(404)
    const path = resolve(root, file.key)
    const stream = createReadStream(path)
    await new Promise((resolve, reject) => { stream.once('open', resolve); stream.once('error', reject) })
      .catch(() => { throw httpError(404, 'The attachment file is unavailable.') })
    res.attachment(file.name)
    const preview = req.query.preview === '1' && ['image/png', 'image/jpeg'].includes(file.mime)
    if (preview) res.set('Content-Disposition', 'inline')
    res.set({
      'Content-Type': preview ? file.mime : 'application/octet-stream',
      'Content-Length': String(file.size), 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    })
    await pipeline(stream, res)
  })
  router.delete('/tickets/:id/attachments/:fileId', async (req, res) => {
    const ticket = await findTicket(req)
    if (!mongoose.isObjectIdOrHexString(req.params.fileId)) return res.sendStatus(404)
    const filter = { ...scope(req, ticket), _id: req.params.fileId }
    if (req.user.role !== 'agent') filter.author = req.user.id
    const existing = await Attachment.findOne(filter).select('visibility message').lean()
    if (!existing) return res.sendStatus(404)
    const file = await removeFromInvestigation(ticket, existing, () => Attachment.findOneAndDelete(filter).select('+key').lean())
    if (!file) return res.sendStatus(404)
    if (/^[a-f0-9-]{36}$/.test(file.key)) await unlink(resolve(root, file.key)).catch((error) => {
      if (error.code !== 'ENOENT') console.error('Attachment cleanup failed', error.code)
    })
    await notify(ticket, 'Attachment removed', { internal: file.visibility === 'internal' })
    res.sendStatus(204)
  })
  return { parse, persist }
}
