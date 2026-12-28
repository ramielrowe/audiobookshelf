const Path = require('path')
const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const sqliteEngine = require('../../../server/databaseEngines/sqlite')
const copyDatabase = require('../../../server/utils/copyDatabase')
const { savableId } = require('../../../server/utils/queries/sqlExpressions')
const fs = require('../../../server/libs/fsExtra')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile } = require('../fileDatabase')
const { withNewPostgresDatabase } = require('../postgresTestDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')
const { createSamplePodcastLibrary } = require('../samplePodcastLibrary')

const describeOnPostgres = process.env.TEST_POSTGRES_URL ? describe : describe.skip

const NOW = '2024-01-01 00:00:00.000 +00:00'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

describeOnPostgres('copyDatabase', function () {
  this.timeout(20000)
  const originalEngine = Database.engine

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
    Database.engine = originalEngine
  })

  const newSqlitePath = () => Path.join(global.ConfigPath, 'new', 'absdatabase.sqlite')

  /** Create a database as the server does, and add rows to it */
  async function createDatabase(engine, fill = async () => {}) {
    Database.engine = engine
    await Database.init()
    await fill()
    await Database.disconnect()
  }

  async function createEmptySqliteDatabase() {
    const configPath = global.ConfigPath
    global.ConfigPath = Path.dirname(newSqlitePath())
    await fs.ensureDir(global.ConfigPath)
    await createDatabase(sqliteEngine)
    global.ConfigPath = configPath
  }

  async function withConnections(url, sqlitePath, callback) {
    const connections = [sqliteEngine.createSequelize(sqlitePath, { logging: false }), postgresEngine(url).createSequelize(null, { logging: false })]
    try {
      return await callback(...connections)
    } finally {
      for (const connection of connections) await connection.close()
    }
  }

  const readAll = (path) =>
    withDatabaseFile(path, async (db) => {
      const tables = {}
      for (const { name } of await db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)) tables[name] = await db.all(`SELECT * FROM "${name}" ORDER BY 1`)
      return tables
    })

  async function fillWithSamples() {
    await createSampleBookLibrary()
    await createSamplePodcastLibrary()
    // Books are copied in batches
    await Database.bookModel.bulkCreate(Array.from({ length: 450 }, (_, n) => ({ title: `It's "book" ${n} \\ \u{1F4D6}`, duration: n + 0.1, tags: [`tag\\${n}`, 'é'], genres: [], narrators: [], audioFiles: [], chapters: [], explicit: n % 2 === 0 })))
    // The names on the library item differ from what the triggers would write
    await Database.sequelize.query(`UPDATE "libraryItems" SET "authorNamesFirstLast" = 'Kept as it was'`)
    await Database.userModel.update({ extraData: { nothing: null, number: 1.5e300 } }, { where: {} })
  }

  it('copies everything to Postgres and back without changes', async () => {
    await createDatabase(sqliteEngine, fillWithSamples)
    await withNewPostgresDatabase(async (url) => {
      // Data in the target is replaced
      await createDatabase(postgresEngine(url), createSampleBookLibrary)
      await createEmptySqliteDatabase()
      // A database that has run migrations has this table, and a new one does not
      await withConnections(url, databasePath(), (sqlite, postgres) => postgres.query('CREATE TABLE "SequelizeMeta" (name text PRIMARY KEY)'))
      // Another application can use the same database
      await withConnections(url, databasePath(), (sqlite, postgres) => postgres.query(`CREATE TABLE other_app (id text PRIMARY KEY); INSERT INTO other_app VALUES ('kept')`))

      const toPostgres = await withConnections(url, databasePath(), (sqlite, postgres) => copyDatabase(sqlite, postgres))
      expect(toPostgres.problems).to.deep.equal([])
      expect(toPostgres.rows).to.include({ books: 456, podcastEpisodes: 3 })
      const toSqlite = await withConnections(url, newSqlitePath(), (sqlite, postgres) => copyDatabase(postgres, sqlite))
      expect(toSqlite).to.deep.equal(toPostgres)
      const [otherRows] = await withConnections(url, databasePath(), (sqlite, postgres) => postgres.query('SELECT id FROM other_app'))
      expect(otherRows).to.deep.equal([{ id: 'kept' }])

      const [before, after] = [await readAll(databasePath()), await readAll(newSqlitePath())]
      expect(Object.values(before).flat().length).to.be.greaterThan(500)
      expect(after).to.deep.equal(before)

      // The server can use the copy
      Database.engine = postgresEngine(url)
      await Database.init()
      expect((await Database.bookModel.findOne({ where: { title: 'Apple Pie' } })).tags).to.deep.equal(['fruit', 'classic'])
      expect(await Database.libraryItemModel.count({ where: { authorNamesFirstLast: 'Kept as it was' } })).to.equal(before.libraryItems.length)
      await Database.disconnect()
    })
  })

  it('changes data that Postgres cannot store, and reports it', async () => {
    await createDatabase(sqliteEngine)
    await withDatabaseFile(databasePath(), async (db) => {
      const insert = (table, row) => db.run(`INSERT INTO "${table}" (${Object.keys(row).map((column) => `"${column}"`)}) VALUES (${Object.keys(row).map(() => '?')})`, ...Object.values(row))
      const dates = { createdAt: NOW, updatedAt: NOW }
      await insert('users', { id: uuid(1), username: 'root', isActive: 1, lastSeen: 'Invalid date', ...dates })
      await insert('books', { id: uuid(2), title: 'NUL\0 title', tags: '["a\\u0000b","c\\\\u0000"]', narrators: '["\\ud83d\\ude00","\\uD83D!"]', publishedYear: '\ud800', genres: 'not json', duration: 'long', ...dates })
      await insert('books', { id: 'li_OLD', title: 'Old', explicit: 'maybe', createdAt: 'Invalid date', updatedAt: '2024-01-01 00:00:00' })
      await insert('books', { id: uuid(20), title: 'Far', createdAt: '56012-01-01 00:00:00.000 +00:00', updatedAt: NOW })
      // The server deletes books that have no library item
      await insert('libraries', { id: uuid(10), name: 'Books', mediaType: 'book', ...dates })
      await insert('libraryItems', { id: uuid(11), mediaId: uuid(2), mediaType: 'book', libraryId: uuid(10), ...dates })
      await insert('libraryItems', { id: uuid(12), mediaId: 'li_OLD', mediaType: 'book', libraryId: uuid(10), ...dates })
      await insert('authors', { id: uuid(3), name: 'Jane', ...dates })
      await insert('bookAuthors', { id: uuid(4), bookId: 'li_OLD', authorId: uuid(3), createdAt: NOW })
      await insert('bookAuthors', { id: uuid(5), bookId: uuid(99), authorId: uuid(3), createdAt: NOW })
      await insert('playlists', { id: uuid(6), userId: uuid(98), ...dates })
      await insert('playlistMediaItems', { id: uuid(7), playlistId: uuid(6), createdAt: NOW })
      await insert('playbackSessions', { id: 'my-app-session', mediaItemId: 'li_OLD', userId: uuid(1), libraryId: uuid(97), timeListening: 60, ...dates })
      await db.run('ALTER TABLE users ADD COLUMN "oldColumn" TEXT')
      await db.run(`UPDATE users SET "oldColumn" = 'x'`)
    })
    const before = await readAll(databasePath())

    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url))
      const { rows, problems } = await withConnections(url, databasePath(), (sqlite, postgres) => copyDatabase(sqlite, postgres))

      const describeProblem = ({ table, column, action, count, examples }) => `${table}.${column}: ${action} (${count}: ${examples.join()})`
      expect(problems.map(describeProblem)).to.have.members([
        `users.oldColumn: left out a column that the server does not use (1: ${uuid(1)})`,
        `users.lastSeen: removed an invalid value (1: ${uuid(1)})`,
        `books.title: removed NUL characters (1: ${uuid(2)})`,
        `books.tags: removed NUL characters (1: ${uuid(2)})`,
        `books.narrators: replaced incomplete characters (1: ${uuid(2)})`,
        `books.genres: removed an invalid value (1: ${uuid(2)})`,
        `books.duration: removed an invalid value (1: ${uuid(2)})`,
        'books.id: replaced an id that is not a UUID (1: li_OLD)',
        'books.explicit: removed an invalid value (1: li_OLD)',
        `books.createdAt: removed an invalid value (2: ${uuid(20)},li_OLD)`,
        `bookAuthors.bookId: replaced an id that is not a UUID (1: ${uuid(4)})`,
        `bookAuthors.bookId: left out a row that refers to a missing row (1: ${uuid(5)})`,
        `playlists.userId: left out a row that refers to a missing row (1: ${uuid(6)})`,
        `playlistMediaItems.playlistId: left out a row that refers to a missing row (1: ${uuid(7)})`,
        `libraryItems.mediaId: replaced an id that is not a UUID (1: ${uuid(12)})`,
        'playbackSessions.id: replaced an id that is not a UUID (1: my-app-session)',
        'playbackSessions.mediaItemId: replaced an id that is not a UUID (1: my-app-session)',
        'playbackSessions.libraryId: removed a reference to a missing row (1: my-app-session)'
      ])
      expect(rows).to.include({ books: 3, bookAuthors: 1, playlists: 0, playlistMediaItems: 0, playbackSessions: 1 })

      Database.engine = postgresEngine(url)
      await Database.init()
      const [old, nul] = await Database.bookModel.findAll({ where: { title: ['Old', 'NUL title'] }, order: ['createdAt'], include: Database.authorModel })
      expect(nul).to.include({ title: 'NUL title', genres: null, duration: null })
      expect(nul.tags).to.deep.equal(['ab', 'c\\u0000'])
      expect(nul.narrators).to.deep.equal(['😀', '\ufffd!'])
      expect(old).to.include({ title: 'Old', explicit: null })
      expect(old.createdAt.valueOf()).to.equal(0)
      expect(old.updatedAt.valueOf()).to.equal(Date.UTC(2024, 0, 1))
      expect(old.authors.map((author) => author.name)).to.deep.equal(['Jane'])
      // The app that made the session can still update it, and it still belongs to the book
      const session = await Database.playbackSessionModel.findByPk(savableId('my-app-session'))
      expect(session).to.include({ mediaItemId: old.id, userId: uuid(1), libraryId: null })
      await Database.disconnect()
    })
    expect(await readAll(databasePath())).to.deep.equal(before)
  })

  it('leaves SQLite as it was if copying from Postgres fails', async () => {
    await createDatabase(sqliteEngine, createSampleBookLibrary)
    await withDatabaseFile(databasePath(), (db) => db.run(`CREATE TRIGGER fail BEFORE INSERT ON "libraryItems" BEGIN SELECT RAISE(ABORT, 'failed on purpose'); END`))
    const before = await readAll(databasePath())
    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url), createSamplePodcastLibrary)
      const error = await withConnections(url, databasePath(), (sqlite, postgres) => copyDatabase(postgres, sqlite)).catch((error) => error)
      expect(error.message).to.match(/^Failed to copy the rows of libraryItems from [-0-9a-f]{36} to [-0-9a-f]{36}: /)
      expect(error.cause.parent.message).to.include('failed on purpose')
    })
    expect(await readAll(databasePath())).to.deep.equal(before)
  })

  it('refuses to copy from a database that is not complete', async () => {
    await createDatabase(sqliteEngine)
    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url))
      await withConnections(url, databasePath(), async (sqlite, postgres) => {
        const copyError = () => copyDatabase(postgres, sqlite).catch((error) => error.message)
        await postgres.query('ALTER TABLE books RENAME COLUMN title TO name')
        expect(await copyError()).to.equal('The table books to copy from does not have the columns title')
        await postgres.query('DROP TABLE books CASCADE')
        expect(await copyError()).to.equal('The Postgres database does not have the tables books')
        await postgres.query('ALTER SCHEMA public RENAME TO other; CREATE SCHEMA public; CREATE TABLE "migrationsMeta" AS SELECT * FROM other."migrationsMeta"')
        expect(await copyDatabase(sqlite, postgres).catch((error) => error.message)).to.equal('The databases do not have the same tables')
      })
    })
  })

  it('leaves out and reports a Postgres column that the server does not use', async () => {
    await createDatabase(sqliteEngine)
    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url), createSampleBookLibrary)
      await withConnections(url, databasePath(), async (sqlite, postgres) => {
        await postgres.query(`ALTER TABLE books ADD COLUMN extra text; UPDATE books SET extra = 'x' WHERE title = 'Apple Pie'`)
        const { rows, problems } = await copyDatabase(postgres, sqlite)
        expect(rows.books).to.be.greaterThan(1)
        expect(problems).to.have.length(1)
        expect(problems[0]).to.include({ table: 'books', column: 'extra', action: 'left out a column that the server does not use', count: 1 })
      })
    })
  })

  it('leaves the target as it was if copying fails', async () => {
    await createDatabase(sqliteEngine, createSampleBookLibrary)
    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url), createSamplePodcastLibrary)
      await withConnections(url, databasePath(), async (sqlite, postgres) => {
        const countBooks = async () => (await postgres.query('SELECT (SELECT count(*)::int FROM books) AS books, (SELECT count(*)::int FROM podcasts) AS podcasts'))[0][0]
        const before = await countBooks()
        await postgres.query(`ALTER TABLE "libraryItems" ADD CONSTRAINT fail CHECK ("mediaType" = 'podcast') NOT VALID`)
        const error = await copyDatabase(sqlite, postgres).catch((error) => error)
        expect(error.message).to.include('violates check constraint "fail"')
        expect(await countBooks()).to.deep.equal(before)
      })
    })
  })

  it('refuses databases of different versions or of the same kind', async () => {
    await createDatabase(sqliteEngine)
    await withDatabaseFile(databasePath(), (db) => db.run(`UPDATE "migrationsMeta" SET value = '2.0.0' WHERE key = 'version'`))
    await withNewPostgresDatabase(async (url) => {
      await createDatabase(postgresEngine(url))
      await withConnections(url, databasePath(), async (sqlite, postgres) => {
        const messageOf = (copying) =>
          copying.then(
            () => 'copied',
            (error) => error.message
          )
        expect(await messageOf(copyDatabase(sqlite, postgres))).to.include('The databases have different versions: 2.0.0')
        expect(await messageOf(copyDatabase(sqlite, sqlite))).to.equal('One database must be SQLite and the other Postgres')
        expect(await messageOf(copyDatabase(postgres, postgres))).to.equal('One database must be SQLite and the other Postgres')
      })
    })
  })
})
