const { DataTypes, QueryTypes } = require('sequelize')

const sqliteEngine = require('../databaseEngines/sqlite')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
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

module.exports = { exportToSqlite }
