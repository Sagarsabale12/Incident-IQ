export function redact(value, { ticketText = false } = {}) {
  if (typeof value !== 'string') return value
  return value
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted key]')
    .replace(/\b(?:password|passwd|pwd|secret|api[-_ ]?key|access[-_ ]?token|cookie|session[-_ ]?id|authorization)\b\s*[:=]\s*[^\r\n]+/gi, '[redacted credential]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted token]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{18,}|AKIA[A-Z0-9]{16}|eyJ[\w.-]{24,})\b/g, '[redacted token]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, '[redacted URL]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[redacted email]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted IP]')
    .split(/\r?\n/).filter((line) => !(ticketText
      ? /^\s*(?:at\s+\S+.*:\d+|Traceback \(most recent call last\):|\[[^\]]+\]\s*(?:DEBUG|TRACE|WARN|ERROR):|(?:DEBUG|TRACE|WARN):)/i
      : /^\s*(?:at\s+\S+.*:\d+|traceback|[^\n]{0,28}\b(?:DEBUG|TRACE|WARN|ERROR)\b[:\s])/i).test(line)).join('\n')
}
