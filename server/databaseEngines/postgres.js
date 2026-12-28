const pg = require('pg')
const { Sequelize, DataTypes, Utils } = require('sequelize')

const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const { exportToSqlite, importFromSqlite } = require('../utils/sqliteFile')
const { uuidOrNoMatch } = require('../utils/queries/sqlExpressions')

const MIN_VERSION = 13

// Sequelize would load pg by a name that the packaged binary can't see
const connectionOptions = { dialect: 'postgres', dialectModule: pg }

/**
 * Column types that store what SQLite accepts:
 *
 * - SQLite ignores the length limit of a text column
 * - SQLite stores a fraction in an integer column. Whole numbers are exact up to 2^53, as in JavaScript, and unlike
 *   BIGINT they are not returned as text
 */
const columnTypes = {
  STRING: DataTypes.TEXT,
  INTEGER: DataTypes.DOUBLE,
  BIGINT: DataTypes.DOUBLE
}

/** @returns {object} The column, which is a type or an object with a type, with the type replaced */
function convertColumn(column) {
  const isType = !column.type
  const type = columnTypes[(isType ? column : column.type).key]
  if (!type) return column
  return isType ? type : { ...column, type }
}

/**
 * An index entry can hold about 2,700 bytes, and saving a row with a longer title or list of authors would fail.
 * Only the indexes for sorting such text have a collation.
 */
const isTextSortIndex = (fields) => !!fields?.some((field) => field.collate)

/**
 * Replace the column types of a model, before it is defined. Backups use the original types and indexes.
 *
 * @param {import('sequelize').ModelAttributes} attributes
 * @param {import('sequelize').ModelOptions} options
 */
function convertModel(attributes, options) {
  for (const name in attributes) {
    const converted = convertColumn(attributes[name])
    if (converted !== attributes[name]) attributes[name] = { ...(converted.type ? converted : { type: converted }), sqliteType: attributes[name].type || attributes[name] }
  }
  options.sqliteIndexes = options.indexes?.map((index) => ({ ...index }))
  options.indexes = options.indexes?.filter((index) => !isTextSortIndex(index.fields))
}

/**
 * Make the schema changes of migrations use the same column types as models
 *
 * @param {import('sequelize').QueryInterface} queryInterface
 */
function convertMigrations(queryInterface) {
  const { createTable, addColumn, changeColumn, addIndex } = queryInterface
  queryInterface.createTable = function (table, columns, ...rest) {
    const converted = Object.fromEntries(Object.entries(columns).map(([name, column]) => [name, convertColumn(column)]))
    return createTable.call(this, table, converted, ...rest)
  }
  queryInterface.addColumn = function (table, name, column, ...rest) {
    return addColumn.call(this, table, name, convertColumn(column), ...rest)
  }
  queryInterface.changeColumn = function (table, name, column, ...rest) {
    return changeColumn.call(this, table, name, convertColumn(column), ...rest)
  }
  queryInterface.addIndex = async function (table, fields, ...rest) {
    // The fields can also be in the options
    const options = Array.isArray(fields) ? rest[0] : fields
    if (isTextSortIndex(Array.isArray(fields) ? fields : fields?.fields)) {
      if (options?.unique || options?.type?.toUpperCase() === 'UNIQUE') throw new Error(`The unique index "${options.name}" on "${table}" cannot have a collation on Postgres`)
      return
    }
    return addIndex.call(this, table, fields, ...rest)
  }
}

/**
 * Comparing a UUID column with an id that is not a UUID raises an error, where SQLite finds nothing. Such ids can come
 * from any request, so replace them in every condition. Saving one still raises an error, and so does using one in
 * `Model.increment`, in a condition on a column of an included model such as `$book.id$`, or in raw SQL.
 *
 * @param {object} queryGenerator
 */
function allowMalformedIds(queryGenerator) {
  // Sequelize has no public way to do this. It gives a context for values to save, but not for conditions
  for (const method of ['escape', 'format']) {
    const original = queryGenerator[method]
    queryGenerator[method] = function (value, column, options, ...rest) {
      const isCondition = column?.type?.key === 'UUID' && !options?.context
      if (isCondition && value !== null && value !== undefined && !(value instanceof Utils.SequelizeMethod)) {
        value = Array.isArray(value) ? value.map(uuidOrNoMatch) : uuidOrNoMatch(value)
      }
      return original.call(this, value, column, options, ...rest)
    }
  }
}

/**
 * SQLite stores any text, but Postgres rejects the NUL character. It also stores half of a surrogate pair in JSON, but
 * then raises an error in every query that reads the text. Remove the first and replace the second.
 *
 * @param {*} value - Value of a JSON column
 * @returns {*}
 */
function cleanJson(value) {
  const json = JSON.stringify(value)
  // JSON.stringify only escapes a surrogate that is not in a pair. An escaped backslash is matched first, because the text after it is not an escape.
  if (!json || !/\\u(?:0000|d[89a-f])/.test(json)) return value
  const replacements = { '\\\\': '\\\\', '\\u0000': '' }
  return JSON.parse(json.replace(/\\\\|\\u0000|\\ud[89a-f][0-9a-f]{2}/g, (match) => replacements[match] ?? '\ufffd'))
}

const LAST_DATE = new Date('9999-12-31T23:59:59.999Z')

/**
 * SQLite stores any value in any column, and requests can contain any value. Replace one that Postgres would reject.
 *
 * @param {*} value - Not null
 * @param {import('sequelize').ModelAttributeColumnOptions} column
 * @returns {*}
 */
function toSavableValue(value, column) {
  switch (column.type.key) {
    case 'JSON':
      return cleanJson(value)
    case 'DATE': {
      const date = new Date(value)
      // Dates that can't be empty are the times when a row was created and updated
      if (isNaN(date)) return column.allowNull === false ? new Date() : null
      // Sequelize writes later years in a format that Postgres does not read
      return date > LAST_DATE ? LAST_DATE : value
    }
    case 'FLOAT':
    case 'DOUBLE PRECISION':
      return value === '' || !Number.isFinite(Number(value)) ? null : Number(value)
    case 'BOOLEAN':
      return [true, 1, 'true', '1'].includes(value) ? true : [false, 0, 'false', '0'].includes(value) ? false : null
    default:
      return value
  }
}

/**
 * Convert values before they are saved or compared
 *
 * @param {object} queryGenerator
 */
function acceptAnyValue(queryGenerator) {
  for (const method of ['escape', 'format']) {
    const original = queryGenerator[method]
    queryGenerator[method] = function (value, column, options, ...rest) {
      if (value !== null && value !== undefined && !(value instanceof Utils.SequelizeMethod)) {
        // An app can send a number as the id of a device, for example
        if (column?.type?.key === 'TEXT' && ['number', 'boolean'].includes(typeof value)) value = String(value)
        if (typeof value === 'string') value = value.replaceAll('\0', '')
        // Only values to save have a context
        if (column?.type && options?.context) value = toSavableValue(value, column)
      }
      return original.call(this, value, column, options, ...rest)
    }
  }
}

/** Copies a column of books or podcasts to the library item */
const copyTitle = (column) => `
  UPDATE "libraryItems" SET "${column}" = NEW."${column}" WHERE "mediaId" = NEW.id;`

/**
 * Updates the author names of library items. Locks them first, so that when two authors change at the same time, the
 * second update waits and then reads the names that the first one saved. The order prevents deadlocks.
 */
const joinAuthorNames = (condition) => `
  PERFORM 1 FROM "libraryItems" WHERE ${condition} ORDER BY id FOR UPDATE;
  UPDATE "libraryItems" SET ("authorNamesFirstLast", "authorNamesLastFirst") = (
    SELECT string_agg(a.name, ', ' ORDER BY ba."createdAt"), string_agg(a."lastFirst", ', ' ORDER BY ba."createdAt")
    FROM authors a JOIN "bookAuthors" ba ON a.id = ba."authorId"
    WHERE ba."bookId" = "libraryItems"."mediaId"
  ) WHERE ${condition};`

/** The same triggers, with the same names, as on SQLite */
const triggers = [
  { name: 'update_library_items_title', event: 'UPDATE OF title ON books', body: copyTitle('title') },
  { name: 'update_library_items_title_ignore_prefix', event: 'UPDATE OF "titleIgnorePrefix" ON books', body: copyTitle('titleIgnorePrefix') },
  { name: 'update_library_items_title_from_podcasts_title', event: 'UPDATE OF title ON podcasts', body: copyTitle('title') },
  { name: 'update_library_items_title_ignore_prefix_from_podcasts_title_ignore_prefix', event: 'UPDATE OF "titleIgnorePrefix" ON podcasts', body: copyTitle('titleIgnorePrefix') },
  { name: 'update_library_items_author_names_on_book_authors_insert', event: 'INSERT ON "bookAuthors"', body: joinAuthorNames('"mediaId" = NEW."bookId"') },
  { name: 'update_library_items_author_names_on_book_authors_delete', event: 'DELETE ON "bookAuthors"', body: joinAuthorNames('"mediaId" = OLD."bookId"') },
  { name: 'update_library_items_author_names_on_authors_update', event: 'UPDATE OF name ON authors', body: joinAuthorNames('"mediaId" IN (SELECT "bookId" FROM "bookAuthors" WHERE "authorId" = NEW.id)') }
]

/**
 * The parts of Database that only work on Postgres
 *
 * @param {string} url - postgres://user:password@host:port/database
 */
module.exports = (url) => ({
  /** Names of the functions that `addTriggers` creates. Postgres cuts off longer names */
  functionNames: triggers.map(({ name }) => name.slice(0, 63)),

  /** Where the database is, without the user and password */
  describe() {
    const { host, pathname } = new URL(url)
    return `Postgres database "${decodeURIComponent(pathname.slice(1))}" at ${host}`
  },

  /**
   * Whether the server has already created its tables
   *
   * @param {string} [dbPath] - Where SQLite would store the database. Warns if there is one that is not used
   * @returns {Promise<boolean>}
   */
  async databaseExists(dbPath) {
    const sequelize = new Sequelize(url, { ...connectionOptions, logging: false })
    try {
      const exists = await sequelize.getQueryInterface().tableExists('libraryItems')
      if (!exists && dbPath && (await fs.pathExists(dbPath))) Logger.warn(`[Database] The Postgres database is empty. The data in "${dbPath}" is not used or changed. To copy it, start the server once with --copy-to-postgres`)
      return exists
    } finally {
      await sequelize.close()
    }
  },

  /**
   * @param {string} dbPath - Not used
   * @param {import('sequelize').Options} options
   * @returns {Sequelize}
   */
  createSequelize(dbPath, options) {
    const sequelize = new Sequelize(url, { ...connectionOptions, ...options })
    sequelize.addHook('beforeDefine', convertModel)
    const { queryGenerator } = sequelize.getQueryInterface()
    allowMalformedIds(queryGenerator)
    acceptAnyValue(queryGenerator)
    convertMigrations(sequelize.getQueryInterface())
    return sequelize
  },

  /**
   * Set up a new connection
   *
   * @param {Sequelize} sequelize
   * @returns {Promise<{ supportsUnaccent: boolean, supportsUnicodeFoldings: boolean }>}
   */
  async configure(sequelize) {
    const [[server]] = await sequelize.query(`SELECT current_setting('server_version_num')::int AS version, current_setting('server_encoding') AS encoding, current_schema() AS schema`)
    if (server.version < MIN_VERSION * 10000) throw new Error(`Postgres ${MIN_VERSION} or later is required`)
    if (server.encoding !== 'UTF8') throw new Error(`The Postgres database must use the UTF8 encoding, not ${server.encoding}`)
    // Sequelize only looks for existing tables there
    if (server.schema !== 'public') throw new Error(`New tables must be created in the Postgres schema "public", not "${server.schema}". Check the search_path of the user`)

    // Has the name of the SQLite collation. Unlike that one, it ignores the case of all letters and not only of A to Z
    await sequelize.query(`CREATE COLLATION IF NOT EXISTS "NOCASE" (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`)
    return { supportsUnaccent: true, supportsUnicodeFoldings: true }
  },

  /**
   * Copy the database to a new SQLite file while the server is running, so that backups are the same on both databases
   *
   * @param {Sequelize} sequelize
   * @param {string} dbPath - Not used
   * @param {string} backupPath
   */
  async backup(sequelize, dbPath, backupPath) {
    await exportToSqlite(sequelize, backupPath)
  },

  /**
   * Replace all data with that of a backup. On SQLite, BackupManager replaces the database file instead.
   *
   * @param {Sequelize} sequelize
   * @param {string} directory - Has the file absdatabase.sqlite
   * @param {() => Promise<void>} disconnect - Closes `sequelize`. Called when the file is ready to be copied, because
   *   anything the server saves after that would end up in the restored data
   */
  async restore(sequelize, directory, disconnect) {
    const target = this.createSequelize(null, { logging: false })
    const { problems } = await importFromSqlite(sequelize, directory, { beforeCopy: disconnect, target }).finally(() => target.close())
    for (const { table, column, action, count, examples } of problems) {
      Logger.warn(`[Database] Postgres can't store all data of the backup: ${action} in ${table}.${column} (${count} rows, such as ${examples.join(', ')})`)
    }
  },

  /**
   * Create the triggers that keep the titles and author names of library items up to date
   *
   * @param {Sequelize} sequelize
   */
  async addTriggers(sequelize) {
    for (const { name, event, body } of triggers) {
      // Postgres cuts off longer names
      const triggerName = name.slice(0, 63)
      await sequelize.query(`CREATE OR REPLACE FUNCTION "${triggerName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NULL; END $$`)

      const [existing] = await sequelize.query(`SELECT 1 FROM pg_trigger WHERE tgname = '${triggerName}'`)
      if (existing.length) continue

      Logger.info(`[Database] Adding trigger ${triggerName}`)
      await sequelize.query(`CREATE TRIGGER "${triggerName}" AFTER ${event} FOR EACH ROW EXECUTE FUNCTION "${triggerName}"()`)
    }
  }
})
