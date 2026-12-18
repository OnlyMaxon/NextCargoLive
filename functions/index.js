/**
 * Точка входа Cloud Functions. Сама логика — в maintenance.js.
 */
import { initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { defineBoolean, defineInt } from 'firebase-functions/params'
import { logger } from 'firebase-functions'
import { runMaintenance } from './maintenance.js'

initializeApp()

/**
 * Уборка удаляет аккаунты безвозвратно, поэтому по умолчанию только считает и
 * пишет отчёт. Переключать после первого проверенного прогона — значение
 * задаётся в functions/.env, у параметра есть default, так что деплой ничего
 * не спрашивает.
 */
const dryRun = defineBoolean('MAINTENANCE_DRY_RUN', { default: true })

/** Сколько часов сирота считается незавершённой регистрацией, а не мусором. */
const graceHours = defineInt('MAINTENANCE_GRACE_HOURS', { default: 24 })

export const weeklyMaintenance = onSchedule(
  {
    schedule: 'every monday 03:00',
    timeZone: 'Europe/Warsaw',
    region: 'europe-west1',
    // Проход читает коллекции целиком; дефолтных 60 секунд на выросшей базе
    // может не хватить, а оборванный на середине проход оставит мусор.
    timeoutSeconds: 540,
    memory: '512MiB',
    retryCount: 0
  },
  async () => {
    await runMaintenance({
      auth: getAuth(),
      db: getFirestore(),
      dryRun: dryRun.value(),
      graceHours: graceHours.value(),
      logger
    })
  }
)
