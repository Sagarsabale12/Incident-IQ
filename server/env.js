import { existsSync, readFileSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

const serverEnv = fileURLToPath(new URL('.env', import.meta.url))
const rootEnv = fileURLToPath(new URL('../.env', import.meta.url))

export function getEnvFile() {
  return existsSync(serverEnv) ? serverEnv : rootEnv
}

export function loadAppEnv() {
  const path = getEnvFile()
  if (existsSync(path)) loadEnvFile(path)
}

export function getRegistrationRoles({ NODE_ENV, ALLOW_AGENT_REGISTRATION, HOST = '127.0.0.1', APP_ORIGIN } = process.env) {
  const roles = ['requester']
  const loopbackHosts = ['127.0.0.1', 'localhost', '::1', '[::1]']
  if (NODE_ENV === 'development' && ALLOW_AGENT_REGISTRATION === 'true'
    && loopbackHosts.includes(HOST) && (!APP_ORIGIN || loopbackHosts.includes(URL.parse(APP_ORIGIN)?.hostname))) {
    roles.push('agent')
  }
  return roles
}

export function getOpenRouterSettings(environment = process.env, path = getEnvFile()) {
  const fileSettings = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {}
  const read = (name) => environment[name]?.trim() || fileSettings[name]?.trim()
  return {
    key: read('OPENROUTER_API_KEY'),
    model: read('OPENROUTER_MODEL'),
    fallbackModels: read('OPENROUTER_FALLBACK_MODELS')?.split(',').map((model) => model.trim()).filter(Boolean),
  }
}
