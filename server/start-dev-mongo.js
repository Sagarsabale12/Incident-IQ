import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadAppEnv } from './env.js'

loadAppEnv()

const uri = URL.parse(process.env.MONGODB_URI ?? '')
const usesBundledEndpoint = uri?.protocol === 'mongodb:'
  && uri.host === '127.0.0.1:27028' && uri.pathname === '/incident_iq'
const local = new URL('../.local/', import.meta.url)
const hasBundledFiles = existsSync(new URL('mongod.exe', local))
  || existsSync(new URL('mongo-preview', local))

if (process.platform === 'win32' && usesBundledEndpoint && hasBundledFiles) {
  const helper = fileURLToPath(new URL('../Start-IncidentIQMongo.ps1', import.meta.url))
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper], {
    stdio: 'inherit',
  })
  if (result.error) console.error('Unable to run the bundled MongoDB startup helper.')
  process.exitCode = result.status ?? 1
}
