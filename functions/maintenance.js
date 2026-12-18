/**
 * Еженедельная уборка базы.
 *
 * Регистрация состоит из трёх шагов в разных системах: аккаунт в Firebase Auth,
 * захват FIN-кода в fin_index, профиль в users. Прервись она посередине — и
 * остаётся «сирота»: auth-аккаунт без профиля навсегда занимает email, а запись
 * в fin_index навсегда занимает FIN-код. Клиент после этого не может
 * зарегистрироваться ни с тем же email, ни с тем же FIN, и причину не видит.
 *
 * Откат внутри register() закрывает только те обрывы, которые происходят при
 * живой вкладке. Закрытый браузер, потерянная сеть или удаление клиента руками
 * из консоли оставляют мусор, который подобрать может только внешний проход.
 *
 * Чужие auth-аккаунты нельзя ни перечислить, ни удалить из клиентского SDK —
 * это умеет только Admin SDK, то есть код обязан жить на сервере.
 *
 * auth и db передаются аргументами, а не берутся из модуля: так логику можно
 * прогнать на подделках, не поднимая эмулятор и не трогая живую базу.
 */

/** deleteUsers за раз принимает не больше 1000 uid. */
const AUTH_DELETE_BATCH = 1000

/** Все аккаунты Firebase Auth как { uid, email, createdAtMs }. */
async function listAllAuthUsers(auth) {
  const users = []
  let pageToken

  do {
    const page = await auth.listUsers(1000, pageToken)
    for (const user of page.users) {
      users.push({
        uid: user.uid,
        email: user.email || '',
        createdAtMs: Date.parse(user.metadata.creationTime)
      })
    }
    pageToken = page.pageToken
  } while (pageToken)

  return users
}

/**
 * Документы коллекции как { id, createdAtMs, ...выбранные поля }.
 *
 * select() ограничивает выдачу нужными полями: профиль целиком здесь не нужен,
 * а тянуть FIN-коды и даты рождения ради проверки существования — лишнее.
 */
async function listCollection(db, collection, fields = []) {
  const snapshot = await db.collection(collection).select(...fields).get()
  return snapshot.docs.map((document) => ({
    id: document.id,
    // createTime выставляет сам Firestore — в отличие от поля createdAt его
    // нельзя забыть записать или подделать с клиента.
    createdAtMs: document.createTime.toMillis(),
    ...document.data()
  }))
}

/**
 * Основной проход. При dryRun ничего не удаляет — первый запуск стоит сделать
 * именно так и посмотреть отчёт, прежде чем разрешать удаление.
 */
export async function runMaintenance({ auth, db, dryRun, graceHours, logger = console }) {
  const startedAt = Date.now()
  // Незавершённая регистрация — тоже сирота. Пауза отделяет её от настоящего
  // мусора, чтобы проход не снёс аккаунт человека, который заполняет форму.
  const cutoff = startedAt - graceHours * 3600_000

  const [authUsers, profiles, finCodes, notifications, orders] = await Promise.all([
    listAllAuthUsers(auth),
    listCollection(db, 'users'),
    listCollection(db, 'fin_index', ['userId']),
    listCollection(db, 'notifications', ['userId']),
    listCollection(db, 'orders', ['userId'])
  ])

  const profileIds = new Set(profiles.map((profile) => profile.id))
  const authIds = new Set(authUsers.map((user) => user.uid))

  // Аккаунт есть, профиля нет: email занят, войти невозможно. Удаляем аккаунт —
  // это единственное, что возвращает человеку возможность зарегистрироваться.
  const orphanAuthUsers = authUsers
    .filter((user) => !profileIds.has(user.uid) && user.createdAtMs < cutoff)
    .map((user) => ({ uid: user.uid, email: user.email }))

  // Аккаунты, которые этот проход удаляет, FIN удерживать уже не должны: иначе
  // код остался бы занят до следующего запуска, то есть ещё на неделю.
  const doomedAuthIds = new Set(orphanAuthUsers.map((user) => user.uid))

  // FIN-код, занятый несуществующим пользователем. Учитываем и профили, и
  // аккаунты: пока аккаунт жив, его FIN трогать нельзя.
  const orphanFinCodes = finCodes
    .filter((document) => {
      const userId = document.userId || ''
      const authAlive = authIds.has(userId) && !doomedAuthIds.has(userId)
      return !profileIds.has(userId) && !authAlive && document.createdAtMs < cutoff
    })
    .map((document) => ({ finCode: document.id, userId: document.userId || '' }))

  const orphanNotifications = notifications
    .filter((document) => !profileIds.has(document.userId || '') && document.createdAtMs < cutoff)
    .map((document) => document.id)

  // Заказы удалённых клиентов не трогаем: это коммерческие данные, за ними
  // стоит реальная посылка. Решение об их судьбе — за человеком.
  const orphanOrders = orders
    .filter((document) => !profileIds.has(document.userId || ''))
    .map((document) => ({ orderId: document.id, userId: document.userId || '' }))

  // Профиль без аккаунта: клиент не войдёт, но данные в нём настоящие. Удалять
  // автоматически нельзя — восстановить их будет неоткуда.
  const profilesWithoutAuth = profiles
    .filter((profile) => !authIds.has(profile.id))
    .map((profile) => profile.id)

  if (!dryRun) {
    for (let i = 0; i < orphanAuthUsers.length; i += AUTH_DELETE_BATCH) {
      const batch = orphanAuthUsers.slice(i, i + AUTH_DELETE_BATCH).map((user) => user.uid)
      const result = await auth.deleteUsers(batch)
      if (result.failureCount) {
        logger.error('Failed to delete some auth accounts', { errors: result.errors })
      }
    }

    const writer = db.bulkWriter()
    for (const { finCode } of orphanFinCodes) {
      writer.delete(db.collection('fin_index').doc(finCode))
    }
    for (const id of orphanNotifications) {
      writer.delete(db.collection('notifications').doc(id))
    }
    await writer.close()
  }

  const report = {
    startedAt: new Date(startedAt),
    durationMs: Date.now() - startedAt,
    dryRun,
    graceHours,
    totals: {
      authUsers: authUsers.length,
      profiles: profiles.length,
      finCodes: finCodes.length,
      orders: orders.length,
      notifications: notifications.length
    },
    deleted: { orphanAuthUsers, orphanFinCodes, orphanNotifications },
    flagged: { orphanOrders, profilesWithoutAuth }
  }

  logger.info(`Maintenance ${dryRun ? '(dry run) ' : ''}finished`, report)

  try {
    // История проходов: без неё единственный след — логи, которые живут
    // ограниченное время, а отчёт нужен и через месяц.
    const documentId = new Date(startedAt).toISOString().replace(/[:.]/g, '-')
    await db.collection('maintenance_runs').doc(documentId).set(report)
  } catch (error) {
    // Отчёт — вспомогательная вещь; уборка уже прошла, ронять запуск из-за него
    // значит показать в консоли ошибку там, где всё сработало.
    logger.error('Failed to save maintenance report', error)
  }

  return report
}
