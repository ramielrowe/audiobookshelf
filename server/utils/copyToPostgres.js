const Path = require('path')
const { QueryTypes } = require('sequelize')
const sqlite3 = require('sqlite3')

const Database = require('../Database')
const { chooseEngine } = require('../databaseEngines')
const sqliteEngine = require('../databaseEngines/sqlite')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const { checkIsEmpty } = require('./copyDatabase')
const { importFromSqlite } = require('./sqliteFile')

const TEMP_PREFIX = 'copy-temp-'
/** Any number that other applications are unlikely to use */
const LOCK_ID = 7261538401
/** The longest time that a timer can wait */
const MAX_TIMEOUT = 2 ** 31 - 1

/**
 * Copy a SQLite database file, including changes that are still in its journal, without writing to it
 *
 * @param {string} from
 * @param {string} to
 */
async function copyFile(from, to) {
  const run = (start) => new Promise((resolve, reject) => start((error) => (error ? reject(error) : resolve())))
  let db
  await run((done) => (db = new sqlite3.Database(from, sqlite3.OPEN_READONLY, done)))
  try {
    await run((done) => db.run('VACUUM INTO ?', to, done))
  } catch (error) {
    if (error.code === 'SQLITE_BUSY') throw new Error('The SQLite database is in use. Stop the server and try again', { cause: error })
    // Undoing an unfinished change would write to the file
    if (['SQLITE_READONLY', 'SQLITE_CANTOPEN'].includes(error.code)) throw new Error(`The SQLite database can't be read, maybe because the server was stopped while saving. Start and stop the server on SQLite, and then try again (${error.message})`, { cause: error })
    throw error
  } finally {
    await run((done) => db.close(done))
  }
}

/** @returns {Promise<string|undefined>} The server version that last used a SQLite database. New ones have no settings yet */
async function readServerVersion(path) {
  const sqlite = sqliteEngine.createSequelize(path, { logging: false })
  try {
    const [[setting]] = await sqlite.query(`SELECT value FROM settings WHERE key = 'server-settings'`)
    return setting && JSON.parse(setting.value).version
  } finally {
    await sqlite.close()
  }
}

/** @returns {Promise<string[]>} Names of all tables that the server uses */
async function readServerTables() {
  Database.sequelize = sqliteEngine.createSequelize(':memory:', { logging: false })
  try {
    await Database.buildModels()
    return [...Object.values(Database.sequelize.models).map((model) => model.getTableName()), 'migrationsMeta', 'SequelizeMeta']
  } finally {
    await Database.sequelize.close()
  }
}

/**
 * Throws an error if the server can't use the Postgres database, or if there is data that copying would replace. This
 * must be known before the server connects, because it changes the database when it starts.
 *
 * @param {import('sequelize').Sequelize} postgres
 * @param {string[]} existingTables - The tables of the server that exist
 */
async function checkTarget(postgres, existingTables) {
  if (!existingTables.length) return
  const isServerDatabase = ['migrationsMeta', 'users', 'libraries', 'libraryItems'].every((table) => existingTables.includes(table))
  if (!isServerDatabase) throw new Error(`The Postgres database has tables of something else with names that the server needs: ${existingTables.join(', ')}. Use another database`)
  await checkIsEmpty(postgres)
}

/** @returns {Promise<{ tables: string[], hasCollation: boolean }>} */
async function inspectTarget(postgres, serverTables) {
  const tables = await postgres.getQueryInterface().showAllTables()
  const collations = await postgres.query(`SELECT 1 FROM pg_collation WHERE collname = 'NOCASE' AND collnamespace = current_schema()::regnamespace`, { type: QueryTypes.SELECT })
  return { tables: tables.filter((table) => serverTables.includes(table)), hasCollation: collations.length > 0 }
}

/**
 * Delete what the server created in the Postgres database since it was inspected. Nothing else is deleted, and nothing
 * at all if someone has set up a server on the database in the meantime.
 *
 * @param {import('sequelize').Sequelize} postgres
 * @param {string[]} serverTables
 * @param {Awaited<ReturnType<typeof inspectTarget>>} before
 * @param {string[]} functionNames
 */
async function removeNewTables(postgres, serverTables, before, functionNames) {
  const { tables } = await inspectTarget(postgres, serverTables)
  const newTables = tables.filter((table) => !before.tables.includes(table)).map((table) => `"${table}"`)
  await postgres.transaction(async (transaction) => {
    if (newTables.length) {
      await postgres.query(`LOCK TABLE ${newTables.join(', ')} IN ACCESS EXCLUSIVE MODE`, { transaction })
      if (tables.includes('users') && tables.includes('libraries')) await checkIsEmpty(postgres, transaction)
      // Fails if a table of something else refers to one of these
      await postgres.query(`DROP TABLE ${newTables.join(', ')}`, { transaction })
    }
    if (before.tables.length) return
    for (const name of functionNames) await postgres.query(`DROP FUNCTION IF EXISTS "${name}"()`, { transaction })
    if (!before.hasCollation) await postgres.query('DROP COLLATION IF EXISTS "NOCASE"', { transaction })
  })
}

/**
 * Copy the SQLite database in the config folder to an empty Postgres database. The SQLite database is not changed.
 *
 * @param {object} options
 * @param {string} options.databaseUrl
 * @param {boolean} [options.dryRun] - Copy everything to find out what would happen, and then undo it
 * @returns {Promise<import('./copyDatabase').CopyReport>}
 */
async function copyToPostgres({ databaseUrl, dryRun = false }) {
  const engine = chooseEngine(databaseUrl)
  if (engine === sqliteEngine) throw new Error('Set DATABASE_URL to the Postgres database to copy to')

  const sqlitePath = Path.join(global.ConfigPath, 'absdatabase.sqlite')
  if (!(await fs.pathExists(sqlitePath))) throw new Error(`There is no SQLite database at "${sqlitePath}"`)

  // One connection that stays open, because Postgres releases the lock when it is closed
  const postgres = engine.createSequelize(null, { logging: false, pool: { max: 1, min: 1, idle: MAX_TIMEOUT, evict: MAX_TIMEOUT } })
  let directory
  try {
    const [{ isLocked }] = await postgres.query(`SELECT pg_try_advisory_lock(${LOCK_ID}) AS "isLocked"`, { type: QueryTypes.SELECT })
    if (!isLocked) throw new Error('Another copy to this Postgres database is running')

    // An interrupted copy leaves its folder behind
    for (const name of await fs.readdir(global.ConfigPath)) {
      if (name.startsWith(TEMP_PREFIX)) await fs.remove(Path.join(global.ConfigPath, name))
    }

    const serverTables = await readServerTables()
    const before = await inspectTarget(postgres, serverTables)
    await checkTarget(postgres, before.tables)

    // The copy is upgraded if the last server to use it was an older version
    directory = await fs.mkdtemp(Path.join(global.ConfigPath, TEMP_PREFIX))
    const copyPath = Path.join(directory, 'absdatabase.sqlite')
    await copyFile(sqlitePath, copyPath)
    const version = await readServerVersion(copyPath)
    // The server patches the data of these versions when it starts, and can only do that on SQLite
    if (version && Database.compareVersions(version, '2.3.3') <= 0) throw new Error(`The SQLite database is from server version ${version}. Start this version of the server on SQLite once, and then try again`)

    let isCopied = false
    try {
      // Without the path, it does not warn that the SQLite database is not used
      Database.engine = { ...engine, databaseExists: () => engine.databaseExists() }
      await Database.init()
      const report = await importFromSqlite(Database.sequelize, directory, { dryRun, onlyIfEmpty: true })
      isCopied = !dryRun
      return report
    } finally {
      await Database.sequelize?.close().catch(() => {})
      if (!isCopied) await removeNewTables(postgres, serverTables, before, engine.functionNames).catch((error) => Logger.error('[copyToPostgres] Left the new tables in the Postgres database', error))
    }
  } finally {
    await postgres.close()
    if (directory) await fs.remove(directory)
  }
}

/** @param {import('./copyDatabase').CopyReport} report */
function describeReport({ rows, problems }, dryRun) {
  const total = Object.values(rows).reduce((sum, count) => sum + count, 0)
  const lines = [dryRun ? `Dry run finished. ${total} rows can be copied, and nothing was saved.` : `Copied ${total} rows to Postgres. The SQLite database was not changed.`]
  if (!problems.length) lines.push('All data fits.')
  else lines.push(`Postgres can't store some of the data as it is:`)
  for (const { table, column, action, count, examples } of problems) lines.push(`- ${table}.${column}: ${action} (${count} rows, such as ${examples.join(', ')})`)
  return lines.join('\n')
}

/**
 * Run the command and end the process
 *
 * @param {{ dryRun: boolean }} options
 */
async function runCommand({ dryRun }) {
  try {
    const report = await copyToPostgres({ databaseUrl: process.env.DATABASE_URL, dryRun })
    console.log(`\n${describeReport(report, dryRun)}`)
    process.exit(0)
  } catch (error) {
    console.error(`\nNothing was copied. ${error?.message || error}`)
    process.exit(1)
  }
}

module.exports = { copyToPostgres, describeReport, runCommand }
