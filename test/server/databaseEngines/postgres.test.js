const fs = require('fs/promises')
const Path = require('path')
const { expect } = require('chai')
const sinon = require('sinon')

const packageJson = require('../../../package.json')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const dbMigration = require('../../../server/utils/migrations/dbMigration')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const { setupConfigDirectory, teardownConfigDirectory } = require('../fileDatabase')
const { withNewPostgresDatabase } = require('../postgresTestDatabase')

const describeOnPostgres = process.env.TEST_POSTGRES_URL ? describe : describe.skip

describe('Postgres engine', () => {
  it('describes the database without its user and password', () => {
    expect(postgresEngine('postgres://me:secret@db.example:5433/my%20books?sslmode=require').describe()).to.equal('Postgres database "my books" at db.example:5433')
  })

  describeOnPostgres('on a server', () => {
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

    it('starts on an empty database, and again on the same one', async () => {
      await withNewPostgresDatabase(async (url) => {
        Database.engine = postgresEngine(url)
        await Database.init()
        expect(Database.isNew).to.equal(true)
        expect(Database.hasRootUser).to.equal(false)
        expect(Database.serverSettings.version).to.equal(packageJson.version)

        await Database.userModel.createRootUser('root', '')
        const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })

        await Database.disconnect()
        await Database.reconnect()
        expect(Database.isNew).to.equal(false)
        expect(Database.hasRootUser).to.equal(true)
        expect((await Database.libraryModel.findByPk(library.id)).name).to.equal('Books')
        expect(Logger.error.args).to.deep.equal([])
        await Database.disconnect()
      })
    })

    it('keeps the password out of logs and errors', async () => {
      await withNewPostgresDatabase(async (url) => {
        const urlWithPassword = Object.assign(new URL(url), { password: 'top-secret' }).toString()
        Database.engine = postgresEngine(urlWithPassword)
        // Fails if the server checks passwords, and starts if it trusts local users
        const error = await Database.init().catch((error) => error)
        await Database.sequelize?.close()
        const logged = [Logger.debug, Logger.info, Logger.warn, Logger.error].flatMap((stub) => stub.args)
        expect(JSON.stringify(logged) + error?.stack).to.not.include('top-secret')
      })
    })

    it('leaves the data of SQLite and of older servers alone', async () => {
      await withNewPostgresDatabase(async (url) => {
        const files = ['absdatabase.sqlite', 'oldDb.zip'].map((name) => Path.join(global.ConfigPath, name))
        for (const file of files) await fs.writeFile(file, 'not used')
        const migrate = sinon.stub(dbMigration, 'migrate')
        Database.engine = postgresEngine(url)
        await Database.init()
        await Database.disconnect()

        expect(migrate.called).to.equal(false)
        for (const file of files) expect(await fs.readFile(file, 'utf8')).to.equal('not used')
        expect(Logger.warn.args.flat().join()).to.include('absdatabase.sqlite" is not used or changed')
      })
    })

    it('refuses a database that does not use UTF8', async () => {
      await withNewPostgresDatabase(async (url) => {
        const sequelize = postgresEngine(url).createSequelize(null, { logging: false })
        const error = await postgresEngine(url)
          .configure(sequelize)
          .catch((error) => error)
        await sequelize.close()
        expect(error.message).to.equal('The Postgres database must use the UTF8 encoding, not LATIN1')
      }, `ENCODING 'LATIN1' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`)
    })

    it('refuses a user whose tables would not be in the public schema', async () => {
      await withNewPostgresDatabase(async (url) => {
        const sequelize = postgresEngine(url).createSequelize(null, { logging: false, pool: { max: 1 } })
        await sequelize.query('CREATE SCHEMA mine')
        await sequelize.query('SET search_path = mine, public')
        const error = await postgresEngine(url)
          .configure(sequelize)
          .catch((error) => error)
        await sequelize.close()
        expect(error.message).to.include('must be created in the Postgres schema "public", not "mine"')
      })
    })

    it('stores text that Postgres does not accept', async () => {
      await withNewPostgresDatabase(async (url) => {
        Database.engine = postgresEngine(url)
        await Database.init()
        const tags = ['a\0b', 'c\ud800d', '😀', 'C:\\u0000', 'C:\\\0', 'é"']
        const values = { title: 'x\0y', audioFiles: [], tags, narrators: [], genres: [], chapters: [{ title: 'q\udc00' }] }
        const cleanTags = ['ab', 'c\ufffdd', '😀', 'C:\\u0000', 'C:\\', 'é"']
        const book = await Database.bookModel.create(values)
        const [bulkBook] = await Database.bookModel.bulkCreate([values])
        const updatedBook = await Database.bookModel.create({ ...values, title: 'z', tags: [] })
        await updatedBook.update({ tags })

        for (const { id } of [book, bulkBook, updatedBook]) {
          const saved = await Database.bookModel.findByPk(id)
          expect(saved.tags).to.deep.equal(cleanTags)
          expect(saved.chapters).to.deep.equal([{ title: 'q\ufffd' }])
        }
        expect(await Database.bookModel.count({ where: { title: 'x\0y' } })).to.equal(2)
        const [rows] = await Database.sequelize.query(`SELECT DISTINCT json_array_elements_text(tags) AS tag FROM books`)
        expect(rows.map((row) => row.tag)).to.have.members(cleanTags)
        await Database.disconnect()
      })
    })

    it('keeps author names right when authors change at the same time', async () => {
      await withNewPostgresDatabase(async (url) => {
        Database.engine = postgresEngine(url)
        await Database.init()
        const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
        const book = await Database.bookModel.create({ title: 'Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
        const libraryItem = await Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFiles: [], title: 'Book' })
        const authors = await Database.authorModel.bulkCreate(['A', 'B', 'C'].map((name) => ({ name, lastFirst: name, libraryId: library.id })))
        const names = async () => (await libraryItem.reload()).authorNamesFirstLast?.split(', ').sort().join('') || ''

        /** Make two changes in transactions that overlap, committing the first while the second waits for it */
        const overlap = async (first, second) => {
          const transactions = [await Database.sequelize.transaction(), await Database.sequelize.transaction()]
          await first(transactions[0])
          const waiting = second(transactions[1])
          await new Promise((resolve) => setTimeout(resolve, 100))
          await transactions[0].commit()
          await waiting
          await transactions[1].commit()
        }
        const add = (index) => (transaction) => Database.bookAuthorModel.create({ bookId: book.id, authorId: authors[index].id }, { transaction })
        const remove = (index) => (transaction) => Database.bookAuthorModel.destroy({ where: { authorId: authors[index].id }, transaction })
        const rename = (index, name) => (transaction) => authors[index].update({ name }, { transaction })

        await overlap(add(0), add(1))
        expect(await names()).to.equal('AB')
        await overlap(rename(0, 'X'), rename(1, 'Y'))
        expect(await names()).to.equal('XY')
        await overlap(remove(0), add(2))
        expect(await names()).to.equal('CY')
        await overlap(rename(2, 'Z'), remove(1))
        expect(await names()).to.equal('Z')
        await Database.disconnect()
      })
    })

    it('stores values that do not fit the usual Postgres types', async () => {
      await withNewPostgresDatabase(async (url) => {
        Database.engine = postgresEngine(url)
        await Database.init()
        const library = await Database.libraryModel.create({ name: 'x'.repeat(5000), mediaType: 'book' })
        // Text that hardly compresses, longer than an index entry can be
        const title = Array.from({ length: 6000 }, (_, i) => String.fromCodePoint(0x4e00 + ((i * 7919) % 20000))).join('')
        const book = await Database.bookModel.create({ title, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
        await Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFiles: [], title, size: 2 ** 53 })

        const libraryItem = await Database.libraryItemModel.findOne({ where: { mediaId: book.id } })
        expect(libraryItem.title).to.equal(title)
        expect(libraryItem.size).to.equal(2 ** 53)
        await Database.disconnect()
      })
    })

    it('stores ids as UUIDs', async () => {
      await withNewPostgresDatabase(async (url) => {
        Database.engine = postgresEngine(url)
        await Database.init()
        const [columns] = await Database.sequelize.query(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND (column_name = 'id' OR column_name LIKE '%Id')`)
        const notUuid = columns.filter((column) => column.data_type !== 'uuid').map((column) => `${column.table_name}.${column.column_name}`)
        // Ids that other services or apps choose
        expect(notUuid.sort()).to.deep.equal(['devices.deviceId', 'podcasts.itunesArtistId', 'podcasts.itunesId'])
        await Database.disconnect()
      })
    })
  })
})
