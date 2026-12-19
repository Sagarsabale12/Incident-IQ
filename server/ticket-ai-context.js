import { redact } from './ai-privacy.js'

export function cleanTicketText(value) {
  return redact(value, { ticketText: true })?.replace(/\bIQ-\d+\b/gi, '[ticket reference omitted]').trim()
}

export function ticketAiContext(ticket) {
  return {
    title: cleanTicketText(ticket.title),
    description: cleanTicketText(ticket.description),
    version: cleanTicketText(ticket.version),
    reproduction: cleanTicketText(ticket.reproduction),
  }
}

export function findTicketQuote(quote, ...sources) {
  if (!quote) return undefined
  const pattern = quote.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
  const match = new RegExp(pattern, 'iu')
  for (const source of sources) {
    const original = source?.match(match)?.[0]
    if (original) return original
  }
}
