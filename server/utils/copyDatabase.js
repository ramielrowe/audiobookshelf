const { QueryTypes, Transaction } = require('sequelize')

const Logger = require('../Logger')
const { toUuid } = require('./queries/sqlExpressions')

/** Rows can be large, because a book has a list of its audio files */
const BATCH_SIZE = 200
const MAX_EXAMPLES = 5

const MIGRATIONS_META_TABLE = 'migrationsMeta'
/** Each database keeps its own record of migrations. The second table only exists if it has run any */
const TABLES_TO_SKIP = [MIGRATIONS_META_TABLE, 'SequelizeMeta']

/**
 * @typedef CopyProblem
 * @property {string} table
 * @property {string} column
 * @property {string} action - What was done to the rows
 * @property {number} count - Number of rows
 * @property {string[]} examples - Ids of some of the rows, in the source
 *
 * @typedef CopyReport
 * @property {Record<string, number>} rows - Number of rows copied to each table
 * @property {CopyProblem[]} problems - Data that could not be copied as it was
 */

/** @returns {boolean|undefined} */
function parseBoolean(value) {
  if ([1, '1', true, 'true'].includes(value)) return true
  if ([0, '0', false, 'false'].includes(value)) return false
}

/** @returns {number|undefined} */
function parseNumber(value) {
  if (typeof value === 'string' && !value.trim()) return
  const number = Number(value)
  if (Number.isFinite(number)) return number
}

/** @returns {Date|undefined} */
function parseDate(value) {
  // Dates are in UTC if they have no time zone
  const hasTimeZone = /(Z|[+-]\d\d:?\d\d)$/i.test(value)
  const date = new Date(typeof value === 'string' && !hasTimeZone ? `${value}Z` : value)
  // Postgres reads other years in a different format than Sequelize writes them
  if (date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999) return date
}

/** @returns {string|undefined} */
function parseJson(value) {
  try {
    JSON.parse(value)
    return String(value)
  } catch {}
}

/**
 * Change the escapes in JSON that make queries on Postgres fail
 *
 * @param {string} json
 * @returns {{ value: string, action?: string }}
 */
function cleanJson(json) {
  let action
  // The first two alternatives skip escaped backslashes and whole surrogate pairs
  const value = json.replace(/\\\\|\\ud[89ab]..\\ud[c-f]..|\\u0000|\\ud[89a-f]../gi, (escape) => {
    if (escape === '\\u0000') {
      action ??= 'removed NUL characters'
      return ''
    }
    if (escape.length !== 6) return escape
    action = 'replaced incomplete characters'
    return '\\ufffd'
  })
  return { value, action }
}

/** Values to use for invalid ones in columns that can't be empty */
const defaultValues = { BOOLEAN: false, 'TIMESTAMP WITH TIME ZONE': new Date(0) }

/**
 * SQLite accepts any value in any column. Convert one to the type of its Postgres column.
 *
 * @param {*} value - Not null
 * @param {string} type
 * @param {boolean} isPrimaryKey
 * @returns {{ value: *, action?: string }} The action says what was changed, if the value was not valid
 */
function convertToPostgres(value, type, isPrimaryKey) {
  if (type === 'UUID') {
    if (value === '' && !isPrimaryKey) return { value: null }
    // SQLite returns an id that looks like a number as a number, because of the type of the column. The text is the same.
    // Postgres returns ids in lower case
    const id = toUuid(value).toLowerCase()
    return id === String(value).toLowerCase() ? { value: id } : { value: id, action: 'replaced an id that is not a UUID' }
  }

  const parsers = { BOOLEAN: parseBoolean, 'DOUBLE PRECISION': parseNumber, 'TIMESTAMP WITH TIME ZONE': parseDate, JSON: parseJson }
  const parsed = parsers[type] ? parsers[type](value) : String(value)
  if (parsed === undefined) return { value: null, action: 'removed an invalid value' }
  if (typeof parsed !== 'string') return { value: parsed }

  if (type === 'JSON') return cleanJson(parsed)

  const withoutNul = parsed.replaceAll('\0', '')
  return withoutNul === parsed ? { value: parsed } : { value: withoutNul, action: 'removed NUL characters' }
}

/**
 * Read the tables of a Postgres database, ordered so that rows come after the rows they refer to. Tables that are not
 * also in the SQLite database belong to another application that shares the Postgres database, and are left out.
 * `missingTables` are the names of tables that are only in the SQLite database.
 *
 * @param {import('sequelize').Sequelize} postgres
 * @param {import('sequelize').Sequelize} sqlite
 */
async function readTables(postgres, sqlite) {
  const queryInterface = postgres.getQueryInterface()
  const foreignKeys = await postgres.query(
    `SELECT source.relname AS "table", attname AS "column", target.relname AS "referencedTable", confdeltype = 'n' AS "canBeEmpty"
    FROM pg_constraint
      JOIN pg_class source ON source.oid = conrelid
      JOIN pg_class target ON target.oid = confrelid
      JOIN pg_attribute ON attrelid = conrelid AND attnum = conkey[1]
    WHERE contype = 'f' AND connamespace = current_schema()::regnamespace`,
    { type: QueryTypes.SELECT }
  )

  const sqliteTables = await sqlite.getQueryInterface().showAllTables()
  const postgresTables = await queryInterface.showAllTables()
  const missingTables = sqliteTables.filter((name) => !name.startsWith('sqlite_') && !TABLES_TO_SKIP.includes(name) && !postgresTables.includes(name))
  const remaining = new Map()
  for (const name of postgresTables.sort()) {
    if (TABLES_TO_SKIP.includes(name) || !sqliteTables.includes(name)) continue
    const columns = await queryInterface.describeTable(name)
    const primaryKey = Object.keys(columns).find((column) => columns[column].primaryKey)
    remaining.set(name, { name, columns, primaryKey, foreignKeys: foreignKeys.filter((key) => key.table === name) })
  }

  const tables = []
  while (remaining.size) {
    const next = [...remaining.values()].find(({ name, foreignKeys }) => {
      // Adding authors to a book changes its library item, so add library items when that is done
      if (name === 'libraryItems' && remaining.has('bookAuthors')) return false
      return !foreignKeys.some((key) => remaining.has(key.referencedTable))
    })
    if (!next) throw new Error(`Tables refer to each other: ${[...remaining.keys()].join(', ')}`)
    remaining.delete(next.name)
    tables.push(next)
  }
  return { tables, missingTables }
}

async function readVersion(sequelize) {
  const [row] = await sequelize.query(`SELECT value FROM "${MIGRATIONS_META_TABLE}" WHERE key = 'version'`, { type: QueryTypes.SELECT })
  return row?.value
}

/**
 * Throws an error if someone has set up the server on this database
 *
 * @param {import('sequelize').Sequelize} postgres
 * @param {import('sequelize').Transaction} [transaction]
 */
async function checkIsEmpty(postgres, transaction) {
  const [{ exists }] = await postgres.query('SELECT EXISTS (SELECT 1 FROM users) OR EXISTS (SELECT 1 FROM libraries) AS "exists"', { type: QueryTypes.SELECT, transaction })
  if (exists) throw new Error('The Postgres database already has users or libraries, and copying would replace them. Use an empty database')
}

/**
 * Replace everything in a database with the data of another one, where one is SQLite and the other Postgres. Both must
 * have the tables of the same server version. The source is only read. If anything fails, the target is not changed.
 *
 * Data that Postgres can't store is changed or left out, and listed in the report. SQLite can store all data from
 * Postgres.
 *
 * @param {import('sequelize').Sequelize} source
 * @param {import('sequelize').Sequelize} target
 * @param {object} [options]
 * @param {boolean} [options.dryRun] - Do the same, and then undo it
 * @param {boolean} [options.onlyIfEmpty] - Fail if the target, which must be Postgres, has users or libraries
 * @returns {Promise<CopyReport>}
 */
async function copyDatabase(source, target, { dryRun = false, onlyIfEmpty = false } = {}) {
  const toPostgres = target.getDialect() === 'postgres'
  if (toPostgres === (source.getDialect() === 'postgres')) throw new Error('One database must be SQLite and the other Postgres')

  const [sourceVersion, targetVersion] = [await readVersion(source), await readVersion(target)]
  if (!sourceVersion || sourceVersion !== targetVersion) throw new Error(`The databases have different versions: ${sourceVersion} and ${targetVersion}`)

  const { tables, missingTables } = await readTables(...(toPostgres ? [target, source] : [source, target]))
  // The server has just created the tables of the target. Without this check, a backup could be empty.
  if (missingTables.length && !toPostgres) throw new Error(`The Postgres database does not have the tables ${missingTables.join(', ')}`)
  if (!tables.length) throw new Error('The databases do not have the same tables')
  if (missingTables.length) Logger.warn(`[copyDatabase] Left out tables that the server does not use: ${missingTables.join(', ')}`)
  const report = { rows: {}, problems: [] }
  const addProblem = (table, column, action, id) => {
    let problem = report.problems.find((p) => p.table === table && p.column === column && p.action === action)
    if (!problem) report.problems.push((problem = { table, column, action, count: 0, examples: [] }))
    problem.count++
    if (problem.examples.length < MAX_EXAMPLES) problem.examples.push(id)
  }

  /** Ids of the copied rows of tables that others refer to, because SQLite can have rows that refer to missing ones */
  const copiedIds = {}
  for (const { foreignKeys } of tables) for (const key of foreignKeys) copiedIds[key.referencedTable] = new Set()

  /** @returns {object|null} The row for Postgres, or null to leave it out */
  function convertRow(row, { name, columns, primaryKey, foreignKeys }) {
    const id = row[primaryKey]
    const converted = {}
    for (const column in row) {
      converted[column] = row[column]
      if (row[column] === null) continue
      const { value, action } = convertToPostgres(row[column], columns[column].type, column === primaryKey)
      converted[column] = value === null && !columns[column].allowNull ? (defaultValues[columns[column].type] ?? null) : value
      if (action) addProblem(name, column, action, id)
    }
    for (const { column, referencedTable, canBeEmpty } of foreignKeys) {
      if (converted[column] === null || copiedIds[referencedTable].has(converted[column])) continue
      // The same that happens when the other row is deleted
      addProblem(name, column, canBeEmpty ? 'removed a reference to a missing row' : 'left out a row that refers to a missing row', id)
      if (!canBeEmpty) return null
      converted[column] = null
    }
    return converted
  }

  // Read everything as it is at one moment, even if the server is running
  const readOptions = toPostgres ? { type: Transaction.TYPES.DEFERRED } : { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ }
  const dryRunFinished = new Error('Dry run finished')
  const copyAll = (sourceTransaction) =>
    target.transaction(async (transaction) => {
      if (onlyIfEmpty) {
        // Nobody can add any until the copy is saved
        await target.query('LOCK TABLE users, libraries IN ACCESS EXCLUSIVE MODE', { transaction })
        await checkIsEmpty(target, transaction)
      }
      const targetTables = tables.map((table) => `"${table.name}"`)
      if (toPostgres) await target.query(`TRUNCATE ${targetTables.join(', ')}`, { transaction })
      else for (const table of targetTables.reverse()) await target.query(`DELETE FROM ${table}`, { transaction })

      for (const table of tables) {
        const { name, primaryKey } = table
        const sourceColumns = await source.getQueryInterface().describeTable(name, { transaction: sourceTransaction })
        const targetColumns = await target.getQueryInterface().describeTable(name, { transaction })
        const columns = Object.keys(targetColumns)
        const missingColumns = columns.filter((column) => !sourceColumns[column])
        if (missingColumns.length) throw new Error(`The table ${name} to copy from does not have the columns ${missingColumns.join(', ')}`)
        for (const column of Object.keys(sourceColumns).filter((column) => !targetColumns[column])) {
          const rows = await source.query(`SELECT "${primaryKey}" AS id FROM "${name}" WHERE "${column}" IS NOT NULL`, { type: QueryTypes.SELECT, transaction: sourceTransaction })
          for (const { id } of rows) addProblem(name, column, 'left out a column that the server does not use', id)
        }
        // Keep the exact text of JSON, instead of parsing it
        const select = columns.map((column) => (!toPostgres && table.columns[column].type === 'JSON' ? `"${column}"::text AS "${column}"` : `"${column}"`)).join(', ')

        report.rows[name] = 0
        let last
        while (true) {
          const where = last === undefined ? '' : `WHERE "${primaryKey}" > :last`
          const rows = await source.query(`SELECT ${select} FROM "${name}" ${where} ORDER BY "${primaryKey}" LIMIT ${BATCH_SIZE}`, { type: QueryTypes.SELECT, replacements: { last }, transaction: sourceTransaction })
          if (!rows.length) break
          last = rows.at(-1)[primaryKey]

          const converted = toPostgres ? rows.map((row) => convertRow(row, table)).filter(Boolean) : rows
          if (converted.length) {
            await target
              .getQueryInterface()
              .bulkInsert(name, converted, { transaction })
              .catch((error) => {
                // The message of Sequelize does not say which rows it is about
                throw new Error(`Failed to copy the rows of ${name} from ${rows[0][primaryKey]} to ${last}: ${error.message}`, { cause: error })
              })
          }
          report.rows[name] += converted.length
          if (toPostgres && copiedIds[name]) for (const row of converted) copiedIds[name].add(row[primaryKey])
        }
        Logger.info(`[copyDatabase] Copied ${report.rows[name]} rows of ${name}`)
      }
      // An error is what makes Sequelize undo the transaction
      if (dryRun) throw dryRunFinished
    })
  await source.transaction(readOptions, copyAll).catch((error) => {
    if (error !== dryRunFinished) throw error
  })
  return report
}

module.exports = copyDatabase
module.exports.checkIsEmpty = checkIsEmpty
