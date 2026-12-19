import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import MongoStore from 'connect-mongo'
import mongoose from 'mongoose'
import { createApp } from '../app.js'
import { getRegistrationRoles } from '../env.js'
import { User } from '../models.js'
import { hashPassword, verifyPassword } from '../password.js'

const developerSettings = { NODE_ENV: 'development', ALLOW_AGENT_REGISTRATION: 'true' }
const productionSettings = { ...developerSettings, NODE_ENV: 'production' }

test('agent registration requires explicit loopback development settings', () => {
  assert.deepEqual(getRegistrationRoles({}), ['requester'])
  assert.deepEqual(getRegistrationRoles(productionSettings), ['requester'])
  assert.deepEqual(getRegistrationRoles({ NODE_ENV: 'development' }), ['requester'])
  assert.deepEqual(getRegistrationRoles({ ...developerSettings, HOST: '0.0.0.0' }), ['requester'])
  assert.deepEqual(getRegistrationRoles({ ...developerSettings, APP_ORIGIN: 'https://support.example.com' }), ['requester'])
  assert.deepEqual(getRegistrationRoles({ ...developerSettings, APP_ORIGIN: 'http://localhost:5173' }), ['requester', 'agent'])
})

test('public registration, sessions, and account permissions with MongoDB', {
  skip: !process.env.MONGO_TEST_URI && 'Set MONGO_TEST_URI to run database integration tests.',
}, async (t) => {
  const dbName = `incident_iq_test_${randomUUID().replaceAll('-', '')}`
  await mongoose.connect(process.env.MONGO_TEST_URI, { dbName, serverSelectionTimeoutMS: 5000 })
  const sessionStore = MongoStore.create({ mongoUrl: process.env.MONGO_TEST_URI, dbName })
  const servers = []
  t.after(async () => {
    try {
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
      await sessionStore.close()
      await mongoose.connection.dropDatabase()
    } finally {
      await mongoose.disconnect()
    }
  })

  async function startApp(environment) {
    const server = createApp({ sessionStore, secret: 'registration-test-session-secret', environment }).listen(0, '127.0.0.1')
    servers.push(server)
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/api`
    return (path, { cookie, role, method = 'GET', body } = {}) => fetch(base + (role ? `/${role}` : '') + path, {
      method,
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    })
  }

  const production = await startApp(productionSettings)
  const development = await startApp(developerSettings)
  const password = 'Testing-Only!12'
  const input = {
    firstName: '  Casey  Anne ', lastName: ' Rivera ', email: '  CASEY@EXAMPLE.COM ',
    role: 'requester', password, confirmPassword: password,
  }
  const register = (call, values = {}) => call('/auth/register', { method: 'POST', body: { ...input, ...values } })

  assert.deepEqual((await (await production('/auth/registration')).json()).roles, ['requester'])
  assert.deepEqual((await (await development('/auth/registration')).json()).roles, ['requester', 'agent'])

  for (const [changes, field] of [
    [{ email: 'invalid-email' }, 'email'],
    [{ confirmPassword: 'Different!12' }, 'confirmPassword'],
    [{ password: 'aaaaaaaaaaaa', confirmPassword: 'aaaaaaaaaaaa' }, 'password'],
    [{ role: 'admin' }, 'role'],
  ]) {
    const response = await register(production, changes)
    assert.equal(response.status, 400)
    assert.ok((await response.json()).issues.some((issue) => issue.field === field))
  }
  assert.equal((await register(production, { role: 'agent' })).status, 403)
  assert.equal(await User.countDocuments(), 0)

  const created = await register(production)
  assert.equal(created.status, 201)
  assert.equal(created.headers.get('set-cookie'), null)
  assert.deepEqual(await created.json(), { message: 'Account created. Sign in to continue.' })
  const account = await User.findOne({ email: 'casey@example.com' }).select('+passwordHash').lean()
  assert.equal(account.name, 'Casey Anne Rivera')
  assert.equal(account.firstName, 'Casey Anne')
  assert.equal(account.lastName, 'Rivera')
  assert.equal(account.role, 'requester')
  assert.notEqual(account.passwordHash, password)
  assert.equal(await verifyPassword(password, account.passwordHash), true)
  assert.equal(account.confirmPassword, undefined)

  assert.equal((await register(production, { email: 'casey@example.com' })).status, 409)
  const racing = await Promise.all(['RACE@example.com', 'race@example.com'].map((email) => register(production, { email })))
  assert.deepEqual(racing.map((response) => response.status).sort(), [201, 409])
  assert.equal(await User.countDocuments({ email: 'race@example.com' }), 1)

  const agentEmail = 'new-agent@example.com'
  assert.equal((await register(development, { email: agentEmail, role: 'agent' })).status, 201)
  assert.equal((await User.findOne({ email: agentEmail })).role, 'agent')

  const legacy = await User.create({
    name: 'Legacy Account', email: 'Legacy@EXAMPLE.COM', role: 'requester', passwordHash: await hashPassword(password),
  })
  assert.equal((await register(production, { email: 'legacy@example.com' })).status, 409)

  async function login(call, email, role) {
    const response = await call('/auth/login', { method: 'POST', body: { email, password } })
    assert.equal(response.status, 200)
    const cookie = response.headers.get('set-cookie').split(';')[0]
    const user = await response.json()
    assert.equal(user.role, role)
    assert.equal(user.passwordHash, undefined)
    assert.deepEqual(await (await call('/auth/me', { cookie, role })).json(), user)
    return { cookie, role, user }
  }

  const requester = await login(production, ' CASEY@EXAMPLE.COM ', 'requester')
  const agent = await login(production, agentEmail, 'agent')
  const oldAccount = await login(production, 'legacy@example.com', 'requester')
  assert.equal(oldAccount.user._id, legacy.id)
  assert.equal(oldAccount.user.name, legacy.name)
  assert.equal((await production('/agents', requester)).status, 403)
  assert.equal((await production('/agents', agent)).status, 200)

  const ticket = await production('/tickets', {
    ...requester, method: 'POST', body: { title: 'Registration workflow', description: 'A new requester can still open tickets.' },
  })
  assert.equal(ticket.status, 201)
  const { _id: id } = await ticket.json()
  const path = `/tickets/${id}`
  assert.equal((await production(path, { ...requester, method: 'PATCH', body: { status: 'In Progress' } })).status, 403)
  assert.equal((await production(path, { ...agent, method: 'PATCH', body: { status: 'In Progress' } })).status, 204)
  const privateNote = { body: 'Internal debugging details.', visibility: 'internal' }
  assert.equal((await production(path + '/messages', { ...requester, method: 'POST', body: privateNote })).status, 403)
  assert.equal((await production(path + '/messages', { ...agent, method: 'POST', body: privateNote })).status, 201)
  assert.equal((await (await production(path + '/messages', agent)).json()).length, 1)
  assert.deepEqual(await (await production(path + '/messages', requester)).json(), [])

  const limitedRegistration = await register(production, { email: 'limited@example.com' })
  assert.equal(limitedRegistration.status, 429)
  assert.ok(Number(limitedRegistration.headers.get('retry-after')) > 0)
  for (let attempt = 0; attempt < 17; attempt++) {
    const failed = await production('/auth/login', { method: 'POST', body: { email: input.email, password: 'wrong' } })
    assert.equal(failed.status, 401)
  }
  const limitedLogin = await production('/auth/login', { method: 'POST', body: { email: input.email, password } })
  assert.equal(limitedLogin.status, 429)
  assert.ok(Number(limitedLogin.headers.get('retry-after')) > 0)
})
