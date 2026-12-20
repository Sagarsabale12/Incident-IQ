import mongoose from 'mongoose'
import { z } from 'zod'

const { ObjectId } = mongoose.Schema.Types
const schema = new mongoose.Schema({
  title: String, summary: String, content: String, category: String, tags: [String],
  status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
  author: { type: ObjectId, ref: 'User' },
}, { timestamps: true })
schema.index({ title: 'text', summary: 'text', content: 'text', tags: 'text', category: 'text' }, { weights: { title: 8, summary: 4, tags: 4 } })
schema.index({ status: 1, category: 1, updatedAt: -1 })
export const Article = mongoose.model('Article', schema)
const voteSchema = new mongoose.Schema({ article: ObjectId, voter: ObjectId, helpful: Boolean }, { timestamps: true })
voteSchema.index({ article: 1, voter: 1 }, { unique: true })
const ArticleVote = mongoose.model('ArticleVote', voteSchema)
const text = (min, max) => z.string().trim().min(min).max(max)
const input = z.strictObject({
  title: text(3, 120), summary: text(3, 350), content: text(1, 12000), category: text(1, 60),
  tags: z.array(text(1, 32)).max(12), status: z.enum(['draft', 'published', 'archived']),
})

export async function searchArticles(user, q, { category, limit = 50, status } = {}) {
  const filter = user.role === 'agent' ? {} : { status: 'published' }
  if (category) filter.category = category
  if (status && user.role === 'agent') filter.status = status
  if (q?.trim()) filter.$text = { $search: q.trim().slice(0, 120) }
  await Article.init()
  const query = Article.find(filter).select('title summary category tags status updatedAt').limit(limit)
  if (filter.$text) query.select({ score: { $meta: 'textScore' } }).sort({ score: { $meta: 'textScore' }, updatedAt: -1 })
  else query.sort('-updatedAt')
  return query.lean()
}

export async function findSupportArticles(...evidence) {
  const terms = (evidence.filter(Boolean).join(' ').match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .map((term) => term.toLowerCase()).filter((term) =>
      !/^(the|and|but|with|for|when|what|where|can|cannot|unable|please|have|this|that|you|your|help|ticket|issue|error|application|after|shows|show|about|using|use|work|works|support|across|multiple|files?)$/.test(term))
  const search = [...new Set(terms)].slice(0, 12).join(' ').slice(0, 120)
  if (!search) return []
  await Article.init()
  const candidates = await Article.find({ status: 'published', $text: { $search: search } })
    .select('title summary content tags category').sort({ score: { $meta: 'textScore' } }).limit(16).lean()
  const keywords = new Set(terms)
  return candidates.filter(({ title, summary, tags, category }) => {
    const articleTerms = [title, summary, category, ...(tags ?? [])].join(' ').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
    const matches = [...new Set(articleTerms)].filter((term) => keywords.has(term))
    return matches.length >= 2 || matches.some((term) => /^\d{3}$/.test(term))
  }).slice(0, 4)

}

export function registerKnowledge(router, requireAgent) {
  const articleId = z.string().regex(/^[a-f0-9]{24}$/i)
  router.get('/articles', async (req, res) => {
    const { q, category, status } = z.object({ q: text(0, 120).optional(), category: text(0, 60).optional(),
      status: z.enum(['draft', 'published', 'archived']).optional() }).parse(req.query)
    const [items, categories] = await Promise.all([
      searchArticles(req.user, q, { category, status }),
      Article.distinct('category', req.user.role === 'agent' ? {} : { status: 'published' }),
    ])
    res.json({ items, categories: categories.sort() })
  })
  router.get('/articles/:articleId', async (req, res) => {
    const id = articleId.parse(req.params.articleId)
    const filter = req.user.role === 'agent' ? {} : { status: 'published' }
    const article = await Article.findOne({ _id: id, ...filter }).populate('author', 'name').lean()
    if (!article) return res.sendStatus(404)
    const [votes, own] = await Promise.all([
      ArticleVote.aggregate([{ $match: { article: article._id } }, { $group: { _id: '$helpful', count: { $sum: 1 } } }]),
      ArticleVote.findOne({ article: id, voter: req.user.id }).select('helpful').lean(),
    ])
    res.json({ ...article, helpful: votes.find((item) => item._id)?.count ?? 0,
      unhelpful: votes.find((item) => !item._id)?.count ?? 0, myVote: own?.helpful ?? null })
  })
  router.post('/articles', requireAgent, async (req, res) => {
    res.status(201).json(await Article.create({ ...input.parse(req.body), author: req.user.id }))
  })
  router.patch('/articles/:articleId', requireAgent, async (req, res) => {
    const article = await Article.findByIdAndUpdate(articleId.parse(req.params.articleId), input.partial().parse(req.body), { returnDocument: 'after' })
    if (!article) return res.sendStatus(404)
    res.json(article)
  })
  router.put('/articles/:articleId/vote', async (req, res) => {
    const id = articleId.parse(req.params.articleId)
    const { helpful } = z.strictObject({ helpful: z.boolean() }).parse(req.body)
    if (!await Article.exists({ _id: id, status: 'published' })) return res.sendStatus(404)
    await ArticleVote.init()
    await ArticleVote.updateOne({ article: id, voter: req.user.id }, { helpful }, { upsert: true })
    res.sendStatus(204)
  })
}
