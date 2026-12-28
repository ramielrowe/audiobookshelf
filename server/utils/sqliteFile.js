const Path = require('path')
const { DataTypes, QueryTypes } = require('sequelize')

const packageJson = require('../../package.json')
const sqliteEngine = require('../databaseEngines/sqlite')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const MigrationManager = require('../managers/MigrationManager')
const copyDatabase = require('./copyDatabase')

const COLUMN_SETTINGS = ['allowNull', 'defaultValue', 'primaryKey', 'unique', 'references', 'onDelete', 'onUpdate']

/**
 * Create the tables and indexes of the server that a SQLite database does not have yet. The models themselves can only
 * be connected to one database, which is the one the server is using.
 *
 * @param {import('sequelize').Sequelize} postgres
 * @param {import('sequelize').Sequelize} sqlite
 */
async function createMissingTables(postgres, sqlite) {
  for (const model of Object.values(postgres.models)) {
    const attributes = {}
    for (const [name, attribute] of Object.entries(model.rawAttributes)) {
      // The type of an attribute is specific to Postgres, and the one in DataTypes is not
      attributes[name] = { type: attribute.sqliteType || DataTypes[attribute.type.key] }
      // Sequelize treats an undefined setting differently from a missing one
      for (const setting of COLUMN_SETTINGS) if (attribute[setting] !== undefined) attributes[name][setting] = attribute[setting]
    }
    // The attributes already include the timestamps
    sqlite.define(model.name, attributes, { tableName: model.getTableName(), indexes: model.options.sqliteIndexes, timestamps: false })
  }
  await sqlite.sync()
}

/**
 * @param {import('sequelize').Sequelize} postgres
 * @param {import('sequelize').Sequelize} sqlite - Empty
 */
async function createDatabase(postgres, sqlite) {
  await createMissingTables(postgres, sqlite)
  await sqliteEngine.addTriggers(sqlite)

  // The version tells the server which migrations to run when it restores the file
  await sqlite.getQueryInterface().createTable('migrationsMeta', { key: { type: DataTypes.STRING, allowNull: false }, value: { type: DataTypes.STRING, allowNull: false } })
  const rows = await postgres.query('SELECT key, value FROM "migrationsMeta"', { type: QueryTypes.SELECT })
  await sqlite.getQueryInterface().bulkInsert('migrationsMeta', rows)
}

/**
 * Save everything in a Postgres database to a new SQLite file, which is the same as if the server had used SQLite.
 * The server can be running.
 *
 * @param {import('sequelize').Sequelize} postgres - With the models of the server
 * @param {string} path
 */
async function exportToSqlite(postgres, path) {
  await fs.remove(path)
  const sqlite = sqliteEngine.createSequelize(path, { logging: false })
  try {
    await createDatabase(postgres, sqlite)
    const { problems } = await copyDatabase(postgres, sqlite)
    for (const { table, column, action, count } of problems) Logger.warn(`[sqliteFile] ${table}.${column}: ${action} (${count} rows)`)
  } catch (error) {
    // The first error is the useful one
    await sqlite.close().catch(() => {})
    await fs.remove(path)
    throw error
  }
  await sqlite.close()
}

/**
 * Throws an error if this is not a database of the server. A migration or a copy might succeed on an empty one.
 *
 * @param {import('sequelize').Sequelize} sqlite
 */
async function checkContents(sqlite) {
  const tables = await sqlite.getQueryInterface().showAllTables()
  const isComplete = ['users', 'libraryItems', 'settings'].every((name) => tables.includes(name))
  // Every server has a user, because someone has to set it up
  const users = isComplete ? await sqlite.query('SELECT id FROM users LIMIT 1', { type: QueryTypes.SELECT }) : []
  if (!users.length) throw new Error('The SQLite file does not have the data of an Audiobookshelf server')
}

/**
 * Replace everything in a Postgres database with the data of a SQLite database, which can be of another server version.
 * If anything fails, the Postgres database is not changed.
 *
 * @param {import('sequelize').Sequelize} postgres - With the models of the server
 * @param {string} directory - Has the file absdatabase.sqlite, which is upgraded to this server version
 * @param {object} [options]
 * @param {() => Promise<void>} [options.beforeCopy] - Runs when the file is ready to be copied
 * @param {import('sequelize').Sequelize} [options.target] - Another connection to the same database, which is needed if
 *   `beforeCopy` disconnects the server
 * @param {boolean} [options.dryRun] - See copyDatabase
 * @param {boolean} [options.onlyIfEmpty] - See copyDatabase
 * @returns {Promise<import('./copyDatabase').CopyReport>}
 */
async function importFromSqlite(postgres, directory, { beforeCopy, target = postgres, ...copyOptions } = {}) {
  // Going back to an older version needs the migrations of the newer one, which that server saved here
  const savedMigrations = Path.join(global.ConfigPath, 'migrations')
  if (await fs.pathExists(savedMigrations)) await fs.copy(savedMigrations, Path.join(directory, 'migrations'))

  const sqlite = sqliteEngine.createSequelize(Path.join(directory, 'absdatabase.sqlite'), { logging: false })
  try {
    await checkContents(sqlite)
    const migrationManager = new MigrationManager(sqlite, false, directory)
    await migrationManager.init(packageJson.version)
    await migrationManager.runMigrations({ exitOnFailure: false })
    await createMissingTables(postgres, sqlite)
    await beforeCopy?.()
    return await copyDatabase(sqlite, target, copyOptions)
  } finally {
    // A failed migration has already closed it, and closing it twice throws
    await sqlite.close().catch(() => {})
  }
}

module.exports = { exportToSqlite, importFromSqlite }
