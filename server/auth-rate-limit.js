export function authRateLimit(limit, windowMs) {
  const clients = new Map()
  let resetsAt = 0
  const maxClients = 10000

  return (request, response, next) => {
    const now = Date.now()
    if (now >= resetsAt) {
      clients.clear()
      resetsAt = now + windowMs
    }

    const ip = request.ip
    const attempts = clients.get(ip) ?? 0
    if (attempts >= limit || (!clients.has(ip) && clients.size >= maxClients)) {
      response.set('Retry-After', String(Math.ceil((resetsAt - now) / 1000)))
      return response.status(429).json({ message: 'Too many attempts. Try again later.' })
    }
    clients.set(ip, attempts + 1)
    next()
  }
}
