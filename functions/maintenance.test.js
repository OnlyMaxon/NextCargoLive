/**
 * Проверка логики уборки на подделках Auth и Firestore: node --test.
 *
 * Эмулятор здесь не нужен и даже вреден — проверяется решение «кого считать
 * сиротой», а не умение Firestore удалять документы. Зато так тест ловит самое
 * опасное: удаление того, что трогать нельзя.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runMaintenance } from './maintenance.js'

const HOUR = 3600_000
const now = Date.now()
const old = now - 48 * HOUR
const fresh = now - 60_000

const quietLogger = { info: () => {}, error: () => {} }

/** Подделка Admin Auth: отдаёт список и запоминает удаления. */
const fakeAuth = (users, deleted) => ({
  async listUsers() {
    return {
      users: users.map((user) => ({
        uid: user.uid,
        email: user.email,
        metadata: { creationTime: new Date(user.createdAtMs).toUTCString() }
      })),
      pageToken: undefined
    }
  },
  async deleteUsers(uids) {
    deleted.push(...uids)
    return { successCount: uids.length, failureCount: 0, errors: [] }
  }
})

/** Подделка Firestore: select/get по коллекциям и запись удалений bulkWriter. */
const fakeDb = (collections, deleted) => ({
  collection(name) {
    return {
      select() { return this },
      async get() {
        return {
          docs: (collections[name] || []).map((document) => ({
            id: document.id,
            createTime: { toMillis: () => document.createdAtMs },
            data: () => ({ userId: document.userId })
          }))
        }
      },
      doc(id) {
        return { path: `${name}/${id}` }
      }
    }
  },
  bulkWriter() {
    return {
      delete(ref) { deleted.push(ref.path) },
      async close() {}
    }
  }
})

const scenario = () => {
  const authDeleted = []
  const docsDeleted = []
  return {
    authDeleted,
    docsDeleted,
    auth: fakeAuth([
      { uid: 'good', email: 'ok@x.com', createdAtMs: now - 72 * HOUR },
      { uid: 'orphanOld', email: 'stuck@x.com', createdAtMs: old },
      { uid: 'orphanFresh', email: 'inflight@x.com', createdAtMs: fresh }
    ], authDeleted),
    db: fakeDb({
      users: [
        { id: 'good', createdAtMs: old },
        { id: 'noAuth', createdAtMs: old }
      ],
      fin_index: [
        { id: 'AAAAAA1', userId: 'good', createdAtMs: old },
        { id: 'DEADFIN', userId: 'goneUser', createdAtMs: old },
        { id: 'FRESHFN', userId: 'orphanFresh', createdAtMs: fresh },
        { id: 'HELDFIN', userId: 'orphanOld', createdAtMs: old }
      ],
      notifications: [
        { id: 'nGood', userId: 'good', createdAtMs: old },
        { id: 'nDead', userId: 'goneUser', createdAtMs: old }
      ],
      orders: [
        { id: 'oGood', userId: 'good', createdAtMs: old },
        { id: 'oDead', userId: 'goneUser', createdAtMs: old }
      ],
      maintenance_runs: []
    }, docsDeleted)
  }
}

const run = (overrides = {}) => {
  const s = scenario()
  return runMaintenance({
    auth: s.auth,
    db: s.db,
    dryRun: false,
    graceHours: 24,
    logger: quietLogger,
    ...overrides
  }).then((report) => ({ ...s, report }))
}

test('удаляет аккаунт без профиля и освобождает его email', async () => {
  const { report, authDeleted } = await run()
  assert.deepEqual(report.deleted.orphanAuthUsers, [{ uid: 'orphanOld', email: 'stuck@x.com' }])
  assert.deepEqual(authDeleted, ['orphanOld'])
})

test('не трогает аккаунт моложе grace-периода: это идущая регистрация', async () => {
  const { authDeleted } = await run()
  assert.ok(!authDeleted.includes('orphanFresh'))
})

test('не трогает здоровый аккаунт с профилем', async () => {
  const { authDeleted, docsDeleted } = await run()
  assert.ok(!authDeleted.includes('good'))
  assert.ok(!docsDeleted.includes('fin_index/AAAAAA1'))
})

test('освобождает FIN аккаунта, удаляемого в этом же проходе', async () => {
  // Если проверять занятость по списку аккаунтов до удаления, HELDFIN останется
  // занят до следующего запуска — то есть ещё на неделю.
  const { docsDeleted } = await run()
  assert.ok(docsDeleted.includes('fin_index/HELDFIN'))
  assert.ok(docsDeleted.includes('fin_index/DEADFIN'))
})

test('не трогает FIN идущей регистрации', async () => {
  const { docsDeleted } = await run()
  assert.ok(!docsDeleted.includes('fin_index/FRESHFN'))
})

test('чистит уведомления исчезнувших пользователей', async () => {
  const { docsDeleted } = await run()
  assert.ok(docsDeleted.includes('notifications/nDead'))
  assert.ok(!docsDeleted.includes('notifications/nGood'))
})

test('заказы и профили только помечает, но не удаляет', async () => {
  const { report, docsDeleted } = await run()
  assert.deepEqual(report.flagged.orphanOrders, [{ orderId: 'oDead', userId: 'goneUser' }])
  assert.deepEqual(report.flagged.profilesWithoutAuth, ['noAuth'])
  assert.ok(!docsDeleted.some((path) => path.startsWith('orders/')))
  assert.ok(!docsDeleted.some((path) => path.startsWith('users/')))
})

test('dry run считает то же самое, но ничего не удаляет', async () => {
  const { report, authDeleted, docsDeleted } = await run({ dryRun: true })
  assert.deepEqual(report.deleted.orphanAuthUsers, [{ uid: 'orphanOld', email: 'stuck@x.com' }])
  assert.equal(report.deleted.orphanFinCodes.length, 2)
  assert.deepEqual(authDeleted, [])
  assert.deepEqual(docsDeleted, [])
})
