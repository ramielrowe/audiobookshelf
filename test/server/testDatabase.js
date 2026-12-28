const { Sequelize } = require('sequelize')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const { LogLevel } = require('../../server/utils/constants')
const { connectToPostgres } = require('./postgresTestDatabase')

/** Set this only when using scripts/test-postgres.js, which also deletes the database afterwards */
const POSTGRES_URL = process.env.TEST_POSTGRES_URL

/**
 * Point the Database singleton at a new, empty database: SQLite in memory, or Postgres if TEST_POSTGRES_URL is set.
 * Creates the same tables, indexes and triggers that Database.init creates for a new install.
 *
 * Call this from `beforeEach` and `teardownTestDatabase` from `afterEach`.
 */
async function setupTestDatabase() {
  if (POSTGRES_URL) {
    Object.assign(Database, await connectToPostgres(POSTGRES_URL))
  } else {
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
  }
  Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
  await Database.buildModels()

  // addTriggers logs each trigger it creates, which would bury the test report
  const logLevel = Logger.logLevel
  Logger.logLevel = LogLevel.WARN
  try {
    await Database.addTriggers()
  } finally {
    Logger.logLevel = logLevel
  }
}

/**
 * Close the database opened by `setupTestDatabase`, discarding its data.
 */
async function teardownTestDatabase() {
  await Database.sequelize?.close()
  Database.sequelize = null
}

module.exports = { setupTestDatabase, teardownTestDatabase }
