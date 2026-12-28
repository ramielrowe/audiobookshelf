const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const sqliteEngine = require('../../../server/databaseEngines/sqlite')
const fs = require('../../../server/libs/fsExtra')
const { copyToPostgres, describeReport } = require('../../../server/utils/copyToPostgres')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile } = require('../fileDatabase')
const { withNewPostgresDatabase } = require('../postgresTestDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')

const describeOnPostgres = process.env.TEST_POSTGRES_URL ? describe : describe.skip

describe('describeReport', () => {
  it('lists what was changed', () => {
    const problems = [{ table: 'books', column: 'duration', action: 'removed an invalid value', count: 7, examples: ['a', 'b'] }]
    expect(describeReport({ rows: { books: 10, users: 2 }, problems }, true)).to.equal(`Dry run finished. 12 rows can be copied, and nothing was saved.\nPostgres can't store some of the data as it is:\n- books.duration: removed an invalid value (7 rows, such as a, b)`)
    expect(describeReport({ rows: { books: 10 }, problems: [] }, false)).to.equal('Copied 10 rows to Postgres. The SQLite database was not changed.\nAll data fits.')
  })
})

describeOnPostgres('copyToPostgres', function () {
  this.timeout(20000)
  const originalEngine = Database.engine

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
    Database.engine = sqliteEngine
    await Database.init()
    await createSampleBookLibrary()
    await Database.updateServerSettings()
    await Database.disconnect()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
    Database.engine = originalEngine
  })

  async function query(url, sql) {
    const postgres = postgresEngine(url).createSequelize(null, { logging: false })
    try {
      return (await postgres.query(sql))[0]
    } finally {
      await postgres.close()
    }
  }

  const tableNames = async (url) => (await query(url, `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).map((row) => row.tablename)

  it('copies the database without changing the SQLite file', async () => {
    await withNewPostgresDatabase(async (url) => {
      const before = await fs.readFile(databasePath())
      const report = await copyToPostgres({ databaseUrl: url })
      expect(report.problems).to.deep.equal([])
      expect((await fs.readFile(databasePath())).equals(before)).to.equal(true)
      expect((await fs.readdir(global.ConfigPath)).filter((name) => name.startsWith('copy-temp'))).to.deep.equal([])

      Database.engine = postgresEngine(url)
      await Database.init()
      expect(await Database.bookModel.count()).to.equal(report.rows.books)
      await Database.disconnect()

      // Copying again would replace the data
      const error = await copyToPostgres({ databaseUrl: url }).catch((error) => error)
      expect(error.message).to.include('already has users or libraries')
      expect(await query(url, 'SELECT count(*)::int AS count FROM books')).to.deep.equal([{ count: report.rows.books }])
    })
  })

  it('saves nothing in a dry run, and reports data that does not fit', async () => {
    await withDatabaseFile(databasePath(), (db) => db.run(`UPDATE books SET duration = 'long' WHERE title = 'Apple Pie'`))
    await withNewPostgresDatabase(async (url) => {
      await query(url, `CREATE TABLE other_app (id int)`)
      const dryRun = await copyToPostgres({ databaseUrl: url, dryRun: true })
      expect(dryRun.problems).to.have.length(1)
      expect(dryRun.problems[0]).to.include({ table: 'books', column: 'duration', count: 1 })
      expect(await tableNames(url)).to.deep.equal(['other_app'])

      // The real run gives the same result
      expect(await copyToPostgres({ databaseUrl: url })).to.deep.equal(dryRun)
    })
  })

  it('can copy to a database that the server was started on, but not set up', async () => {
    await withNewPostgresDatabase(async (url) => {
      Database.engine = postgresEngine(url)
      await Database.init()
      await Database.disconnect()
      const tables = await tableNames(url)
      await copyToPostgres({ databaseUrl: url, dryRun: true })
      expect(await tableNames(url)).to.deep.equal(tables)
      await copyToPostgres({ databaseUrl: url })
      expect(await query(url, 'SELECT count(*)::int AS count FROM users')).to.not.deep.equal([{ count: 0 }])
    })
  })

  it('leaves nothing behind after a dry run', async () => {
    await withNewPostgresDatabase(async (url) => {
      const describeDatabase = () => query(url, `SELECT 'function' AS kind, proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace UNION ALL SELECT 'collation', collname FROM pg_collation WHERE collnamespace = 'public'::regnamespace UNION ALL SELECT 'table', relname FROM pg_class WHERE relnamespace = 'public'::regnamespace`)
      await copyToPostgres({ databaseUrl: url, dryRun: true })
      expect(await describeDatabase()).to.deep.equal([])
      expect(Logger.error.args).to.deep.equal([])
      expect(Logger.warn.args.flat().join()).to.not.include('--copy-to-postgres')
    })
  })

  it('changes nothing in a database that already has data', async () => {
    await withNewPostgresDatabase(async (url) => {
      Database.engine = postgresEngine(url)
      await Database.init()
      await Database.userModel.createRootUser('existing', '')
      await Database.disconnect()
      // A server of this version would change this when it starts
      await query(url, `UPDATE "migrationsMeta" SET value = '2.35.0' WHERE key = 'version'; DROP TABLE "customMetadataProviders"`)
      const tables = await tableNames(url)

      const error = await copyToPostgres({ databaseUrl: url }).catch((error) => error)
      expect(error.message).to.include('already has users or libraries')
      expect(await tableNames(url)).to.deep.equal(tables)
      expect(await query(url, `SELECT value FROM "migrationsMeta" WHERE key = 'version'`)).to.deep.equal([{ value: '2.35.0' }])
      expect(await query(url, 'SELECT username FROM users')).to.deep.equal([{ username: 'existing' }])
    })
  })

  it('refuses a database where something else has a table with the same name', async () => {
    await withNewPostgresDatabase(async (url) => {
      await query(url, `CREATE TABLE users (id int PRIMARY KEY, name text); INSERT INTO users VALUES (1, 'theirs'); CREATE TABLE orders (id int, "userId" int REFERENCES users)`)
      for (const dryRun of [true, false]) {
        const error = await copyToPostgres({ databaseUrl: url, dryRun }).catch((error) => error)
        expect(error.message).to.include('names that the server needs: users.')
        expect(await tableNames(url)).to.deep.equal(['orders', 'users'])
        expect(await query(url, 'SELECT name FROM users')).to.deep.equal([{ name: 'theirs' }])
      }
    })
  })

  it('keeps tables and data that something else adds during a dry run', async () => {
    await withNewPostgresDatabase(async (url) => {
      const { init } = Database
      sinon.stub(Database, 'init').callsFake(async function () {
        await init.call(this)
        await query(url, 'CREATE TABLE added_later (id int)')
      })
      await copyToPostgres({ databaseUrl: url, dryRun: true })
      expect(await tableNames(url)).to.deep.equal(['added_later'])
    })
  })

  it('does not replace or delete the data of a server that is set up during the copy', async () => {
    await withNewPostgresDatabase(async (url) => {
      const { init } = Database
      sinon.stub(Database, 'init').callsFake(async function () {
        await init.call(this)
        await this.userModel.createRootUser('just set up', '')
      })
      const error = await copyToPostgres({ databaseUrl: url }).catch((error) => error)
      expect(error.message).to.include('already has users or libraries')
      expect(await query(url, 'SELECT username FROM users')).to.deep.equal([{ username: 'just set up' }])
    })
  })

  it('runs only once at a time, and deletes the folder of an interrupted copy', async () => {
    await fs.ensureDir(`${global.ConfigPath}/copy-temp-old`)
    await withNewPostgresDatabase(async (url) => {
      const first = copyToPostgres({ databaseUrl: url })
      const second = copyToPostgres({ databaseUrl: url })
      const results = await Promise.allSettled([first, second])
      expect(results.map((result) => result.status).sort()).to.deep.equal(['fulfilled', 'rejected'])
      expect(results.find((result) => result.reason).reason.message).to.equal('Another copy to this Postgres database is running')
      expect((await fs.readdir(global.ConfigPath)).filter((name) => name.startsWith('copy-temp'))).to.deep.equal([])
    })
  })

  it('says what to do if the SQLite database is in use', async () => {
    await withNewPostgresDatabase(async (url) => {
      await withDatabaseFile(databasePath(), async (db) => {
        await db.run('BEGIN EXCLUSIVE')
        const error = await copyToPostgres({ databaseUrl: url }).catch((error) => error)
        expect(error.message).to.equal('The SQLite database is in use. Stop the server and try again')
        await db.run('ROLLBACK')
      })
      expect(await tableNames(url)).to.deep.equal([])
    })
  })

  it('removes its tables if copying fails', async () => {
    await withDatabaseFile(databasePath(), (db) => db.run('ALTER TABLE books RENAME COLUMN id TO other'))
    await withNewPostgresDatabase(async (url) => {
      const error = await copyToPostgres({ databaseUrl: url }).catch((error) => error)
      expect(error).to.be.an('error')
      expect(Database.engine.restore, 'the copy had started').to.be.a('function')
      expect(await tableNames(url)).to.deep.equal([])
    })
  })

  it('refuses databases that it cannot copy', async () => {
    const messageFor = (options) =>
      copyToPostgres(options).then(
        () => 'copied',
        (error) => error.message
      )
    expect(await messageFor({ databaseUrl: undefined })).to.include('Set DATABASE_URL')
    await withDatabaseFile(databasePath(), (db) => db.run(`UPDATE settings SET value = json_set(value, '$.version', '2.3.3') WHERE key = 'server-settings'`))
    await withNewPostgresDatabase(async (databaseUrl) => {
      expect(await messageFor({ databaseUrl })).to.include('from server version 2.3.3')
      expect(await tableNames(databaseUrl)).to.deep.equal([])
      await fs.remove(databasePath())
      expect(await messageFor({ databaseUrl })).to.include('There is no SQLite database at')
    })
  })
})
