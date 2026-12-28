const os = require('os')
const Path = require('path')
const sqlite3 = require('sqlite3')

const Database = require('../../server/Database')
const fs = require('../../server/libs/fsExtra')

/** Globals that Database.init sets, to put back afterwards */
const originalGlobals = {}

/**
 * Point the server at a new, empty config directory, so that a test can use a real database file.
 * Call `Database.init()` afterwards to create or open the database.
 */
async function setupConfigDirectory() {
  Object.assign(originalGlobals, { ConfigPath: global.ConfigPath, MetadataPath: global.MetadataPath, ServerSettings: global.ServerSettings })
  global.ConfigPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-config-'))
  global.MetadataPath = Path.join(global.ConfigPath, 'metadata')
  await fs.ensureDir(global.MetadataPath)
}

/**
 * Close the database and delete the directory made by `setupConfigDirectory`.
 */
async function teardownConfigDirectory() {
  // Some tests have already closed it, and closing it twice throws
  await Database.sequelize?.close().catch(() => {})
  Database.sequelize = null
  Database.supportsUnaccent = false
  Database.supportsUnicodeFoldings = false
  await fs.remove(global.ConfigPath)
  Object.assign(global, originalGlobals)
}

/** Write a file, creating its directory first */
async function writeFile(path, contents) {
  await fs.ensureDir(Path.dirname(path))
  await fs.writeFile(path, contents)
}

const databasePath = () => Path.join(global.ConfigPath, 'absdatabase.sqlite')

/**
 * Run statements on a database file without going through the server.
 *
 * @param {string} path
 * @param {(db: { run: (sql: string, ...params) => Promise<void>, all: (sql: string, ...params) => Promise<object[]> }) => Promise<T>} callback
 * @returns {Promise<T>}
 * @template T
 */
async function withDatabaseFile(path, callback) {
  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(path, (error) => (error ? reject(error) : resolve(connection)))
  })
  const promisify =
    (method) =>
    (sql, ...params) =>
      new Promise((resolve, reject) => db[method](sql, params, (error, rows) => (error ? reject(error) : resolve(rows))))
  try {
    return await callback({ run: promisify('run'), all: promisify('all') })
  } finally {
    await new Promise((resolve) => db.close(resolve))
  }
}

/** Describe every table, column, foreign key, index and trigger in a database file */
function readSchema(path) {
  return withDatabaseFile(path, async (db) => {
    const schema = {}
    for (const { type, name, tbl_name: table, sql } of await db.all(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)) {
      if (type !== 'table') {
        // Migrations and the server write the same SQL with other spaces and quotes
        schema[`${type} ${name}`] = type === 'trigger' ? sql.replace(/[`"\s]+/g, ' ').trim() : table
        continue
      }
      schema[`table ${name}`] = 'exists'
      for (const column of await db.all(`PRAGMA table_info("${name}")`)) {
        schema[`column ${name}.${column.name}`] = `${column.type}, not null ${column.notnull}, default ${column.dflt_value}, primary key ${column.pk}`
      }
      for (const key of await db.all(`PRAGMA foreign_key_list("${name}")`)) {
        schema[`foreign key ${name}.${key.from}`] = `${key.table}.${key.to}, delete ${key.on_delete}, update ${key.on_update}`
      }
      for (const index of await db.all(`PRAGMA index_list("${name}")`)) {
        const columns = (await db.all(`PRAGMA index_xinfo("${index.name}")`)).filter((c) => c.key).map((c) => `${c.name} ${c.coll}${c.desc ? ' DESC' : ''}`)
        schema[`index on ${name} (${columns.join(', ')})`] = `unique ${index.unique}`
      }
    }
    return schema
  })
}

module.exports = { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile, readSchema, writeFile }
