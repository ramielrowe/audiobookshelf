const fs = require('fs')
const Path = require('path')
const { expect } = require('chai')
const semver = require('semver')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const { LogLevel } = require('../../../server/utils/constants')
const { dropPostgresTestDatabase } = require('../postgresTestDatabase')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')

// Postgres databases are never older than this, so earlier migrations only run on SQLite
const FIRST_POSTGRES_VERSION = '3.0.1'

const migrationsDir = Path.join(__dirname, '../../../server/migrations')

// `npm test` runs this on SQLite and `npm run test:postgres` runs it on Postgres
describe('migrations on every database', () => {
  const logLevel = Logger.logLevel

  beforeEach(async () => {
    Logger.logLevel = LogLevel.WARN
    await setupTestDatabase()
  })

  afterEach(async () => {
    await teardownTestDatabase()
    // Other tests use the same Postgres database, and a failed migration could have changed its tables
    if (process.env.TEST_POSTGRES_URL) await dropPostgresTestDatabase(process.env.TEST_POSTGRES_URL)
    Logger.logLevel = logLevel
  })

  async function readSchema() {
    const queryInterface = Database.sequelize.getQueryInterface()
    const schema = {}
    for (const table of (await queryInterface.showAllTables()).sort()) {
      schema[table] = { columns: await queryInterface.describeTable(table), rest: await readIndexesAndConstraints(table) }
    }
    return schema
  }

  /** @returns {Promise<string[]>} The SQL that creates the indexes and constraints of a table */
  async function readIndexesAndConstraints(table) {
    const sql =
      Database.sequelize.getDialect() === 'postgres'
        ? `SELECT indexdef AS sql FROM pg_indexes WHERE tablename = :table UNION ALL SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = CAST(:quotedTable AS regclass)`
        : `SELECT name || ': ' || coalesce(sql, '') AS sql FROM sqlite_master WHERE type = 'index' AND tbl_name = :table UNION ALL SELECT "table" || ' ' || "from" || ' ' || on_delete || ' ' || on_update FROM pragma_foreign_key_list(:table)`
    const [rows] = await Database.sequelize.query(sql, { replacements: { table, quotedTable: `"${table}"` } })
    return rows.map((row) => row.sql).sort()
  }

  /**
   * The models already include the changes, so undoing them and making them again must give the same schema. A later
   * migration can depend on an earlier one, so undo all of them first, starting with the newest.
   */
  async function check(migrations) {
    const context = { queryInterface: Database.sequelize.getQueryInterface(), logger: Logger }
    const before = await readSchema()
    for (const { down } of migrations.toReversed()) {
      await down({ context })
      await down({ context })
    }
    for (const { up } of migrations) {
      await up({ context })
      await up({ context })
    }
    expect(await readSchema()).to.deep.equal(before)
  }

  const indexName = 'media_progresses_updated_at'
  const hasIndex = async (queryInterface) => (await queryInterface.showIndex('mediaProgresses')).some((index) => index.name === indexName)
  const down = async ({ context: { queryInterface } }) => {
    if (await hasIndex(queryInterface)) await queryInterface.removeIndex('mediaProgresses', indexName)
  }
  const upWith =
    (options) =>
    async ({ context: { queryInterface } }) => {
      if (!(await hasIndex(queryInterface))) await queryInterface.addIndex('mediaProgresses', { fields: ['updatedAt'], name: indexName, ...options })
    }

  it('accepts a migration that makes the same change as the models', () => check([{ up: upWith(), down }]))

  it('refuses a migration that makes a different change', async () => {
    const error = await check([{ up: upWith({ unique: true }), down }]).catch((error) => error)
    expect(error?.name).to.equal('AssertionError')
  })

  const names = fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.js') && semver.gt(name.match(/^v(\d+\.\d+\.\d+)/)[1], FIRST_POSTGRES_VERSION))
  names.sort((a, b) => semver.compare(a.match(/\d+\.\d+\.\d+/)[0], b.match(/\d+\.\d+\.\d+/)[0]))
  it(`the ${names.length} migrations after ${FIRST_POSTGRES_VERSION} can be undone and repeated`, () => check(names.map((name) => require(Path.join(migrationsDir, name)))))
})
