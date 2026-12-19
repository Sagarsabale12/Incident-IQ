import assert from 'node:assert/strict'
import { mkdtempSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getOpenRouterSettings } from '../env.js'

test('blank process values leave file settings available and a missing file allows runtime-only configuration', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'incident-iq-config-'))
  const file = join(directory, '.env')
  t.after(() => rmdirSync(directory))
  writeFileSync(file, 'OPENROUTER_API_KEY=fixture\nOPENROUTER_MODEL=fixture/primary\nOPENROUTER_FALLBACK_MODELS=fixture/fallback, fixture/other\n')
  try {
    assert.deepEqual(getOpenRouterSettings({ OPENROUTER_API_KEY: ' ' }, file), {
      key: 'fixture', model: 'fixture/primary', fallbackModels: ['fixture/fallback', 'fixture/other'],
    })
  } finally {
    unlinkSync(file)
  }
  assert.equal(getOpenRouterSettings({ OPENROUTER_API_KEY: 'runtime' }, file).key, 'runtime')
})
