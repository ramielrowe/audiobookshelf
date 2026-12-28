const Path = require('path')
const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const packageJson = require('../../../package.json')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const sqliteEngine = require('../../../server/databaseEngines/sqlite')
const fs = require('../../../server/libs/fsExtra')
const StreamZip = require('../../../server/libs/nodeStreamZip')
const BackupManager = require('../../../server/managers/BackupManager')
const CacheManager = require('../../../server/managers/CacheManager')
const NotificationManager = require('../../../server/managers/NotificationManager')
const { createV2140Database, ids } = require('../databaseV2140')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, readSchema, withDatabaseFile, writeFile } = require('../fileDatabase')
const { withNewPostgresDatabase } = require('../postgresTestDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')
const { createSamplePodcastLibrary } = require('../samplePodcastLibrary')

const describeOnPostgres = process.env.TEST_POSTGRES_URL ? describe : describe.skip

describeOnPostgres('BackupManager on Postgres', function () {
  this.timeout(20000)
  const originalEngine = Database.engine

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
    sinon.stub(NotificationManager, 'onBackupCompleted')
    sinon.stub(NotificationManager, 'onBackupFailed')
    sinon.stub(CacheManager, 'purgeAll').resolves()
    sinon.stub(SocketAuthority, 'emitter')
    sinon.stub(process, 'exit').throws(new Error('process.exit'))
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
    Database.engine = originalEngine
  })

  const sqliteFiles = async () => (await fs.readdir(global.ConfigPath)).filter((name) => name.includes('.sqlite'))

  /** Start the server on a new Postgres database and call back with a backup manager */
  const withServer = (callback) =>
    withNewPostgresDatabase(async (url) => {
      Database.engine = postgresEngine(url)
      await Database.init()
      const samples = { ...(await createSampleBookLibrary()), podcasts: await createSamplePodcastLibrary() }
      global.ServerSettings.backupPath = Path.join(global.ConfigPath, 'backups')
      global.ServerSettings.backupSchedule = false
      const backupManager = new BackupManager()
      await backupManager.init()
      await callback(backupManager, samples)
      await Database.disconnect()
    })

  /** Every row as the models return it */
  async function readAllRows() {
    const rows = {}
    for (const model of Object.values(Database.models)) rows[model.name] = (await model.findAll({ order: [model.primaryKeyAttribute] })).map((row) => row.get({ plain: true }))
    return rows
  }

  it('makes the same kind of backup as on SQLite, which a server on SQLite can use', async () => {
    let rows
    await withServer(async (backupManager, { libraryItems }) => {
      await writeFile(Path.join(global.MetadataPath, 'items', libraryItems.apple.id, 'cover.jpg'), 'cover')
      rows = await readAllRows()

      expect(await backupManager.runBackup()).to.equal(true)
      expect(Logger.error.args).to.deep.equal([])
      expect(await sqliteFiles()).to.deep.equal([])

      const [backup] = backupManager.backups
      expect(backup.key).to.equal('sqlite')
      const zip = new StreamZip.async({ file: backup.fullPath })
      expect(Object.keys(await zip.entries())).to.include.members(['details', `metadata-items/${libraryItems.apple.id}/cover.jpg`])
      await zip.extract('absdatabase.sqlite', databasePath())
      await zip.close()
    })

    const backupSchema = await readSchema(databasePath())
    Database.engine = sqliteEngine
    await Database.init()
    expect(await readAllRows()).to.deep.equal(rows)
    await (await Database.bookModel.findOne({ where: { title: 'Apple Pie' } })).update({ title: 'New title' })
    expect(await Database.libraryItemModel.count({ where: { title: 'New title' } })).to.equal(1)
    await Database.disconnect()

    // Starting the server added nothing, and a new database has the same tables, indexes and triggers
    expect(await readSchema(databasePath())).to.deep.equal(backupSchema)
    await fs.remove(databasePath())
    await Database.init()
    await Database.disconnect()
    expect(await readSchema(databasePath())).to.deep.equal(backupSchema)
  })

  it('leaves the server working while it makes a backup', async () => {
    await withServer(async (backupManager) => {
      const path = Path.join(global.ConfigPath, 'export.sqlite')
      const books = await Database.bookModel.count()
      const running = Database.engine.backup(Database.sequelize, Database.dbPath, path)
      // The models are still connected to Postgres
      await Database.bookModel.create({ title: 'Added during the backup' })
      await running
      expect(Database.bookModel.sequelize).to.equal(Database.sequelize)
      expect(await Database.bookModel.count()).to.equal(books + 1)
      expect(await backupManager.runBackup()).to.equal(true)
    })
  })

  it('saves the data as it was at one moment', async () => {
    await withServer(async () => {
      const path = Path.join(global.ConfigPath, 'export.sqlite')
      const before = [await Database.bookModel.count(), await Database.podcastEpisodeModel.count()]

      // Change the last tables when the backup has already read the first ones
      const { query } = Database.sequelize
      const changes = []
      Database.sequelize.query = async function (sql, options) {
        const result = await query.call(this, sql, options)
        if (!changes.length && /^SELECT .* FROM "books"/.test(sql)) {
          changes.push('started')
          await Database.bookModel.create({ title: 'Added during the backup' })
          changes.push(await Database.podcastEpisodeModel.destroy({ where: {} }))
        }
        return result
      }
      await Database.engine.backup(Database.sequelize, Database.dbPath, path)
      delete Database.sequelize.query

      expect(changes).to.deep.equal(['started', before[1]])
      expect(await Database.podcastEpisodeModel.count()).to.equal(0)
      const [saved] = await withDatabaseFile(path, (db) => db.all('SELECT (SELECT count(*) FROM books) AS books, (SELECT count(*) FROM "podcastEpisodes") AS episodes'))
      expect(saved).to.deep.equal({ books: before[0], episodes: before[1] })
    })
  })

  it('warns about a column that the server does not use, and still makes the backup', async () => {
    await withServer(async (backupManager) => {
      await Database.sequelize.query('ALTER TABLE libraries ADD COLUMN extra text')
      await Database.sequelize.query(`UPDATE libraries SET extra = 'x'`)
      expect(await backupManager.runBackup()).to.equal(true)
      expect(Logger.warn.args.flat().join()).to.include('libraries.extra: left out a column that the server does not use (2 rows)')
    })
  })

  it('reports a failed backup and deletes the unfinished file', async () => {
    await withServer(async (backupManager) => {
      await Database.sequelize.query(`UPDATE "migrationsMeta" SET key = 'x' WHERE key = 'version'`)
      expect(await backupManager.runBackup()).to.equal(false)
      expect(NotificationManager.onBackupFailed.calledOnce).to.equal(true)
      expect(await sqliteFiles()).to.deep.equal([])
      expect(backupManager.backups).to.deep.equal([])
    })
  })

  describe('restoring', () => {
    const apiCacheManager = { reset: sinon.stub().resolves() }

    async function applyBackup(backupManager, backup) {
      const res = { statusCode: 200, sendStatus: sinon.spy(), send: sinon.spy() }
      res.status = (code) => {
        res.statusCode = code
        return res
      }
      await backupManager.requestApplyBackup(apiCacheManager, backup, res)
      expect((await fs.readdir(global.ConfigPath)).filter((name) => name.startsWith('restore-temp'))).to.deep.equal([])
      expect(process.exit.called).to.equal(false)
      return res
    }

    /** Make a backup file that contains the SQLite file of the config directory, and delete that file */
    async function createBackup(serverVersion) {
      const backup = { fullPath: Path.join(global.ConfigPath, 'other.audiobookshelf'), serverVersion, detailsString: '' }
      const directories = { ItemsMetadataPath: Path.join(global.MetadataPath, 'items'), AuthorsMetadataPath: Path.join(global.MetadataPath, 'authors') }
      for (const directory of Object.values(directories)) await fs.ensureDir(directory)
      await BackupManager.prototype.zipBackup.call({ ...directories, maxBackupSize: Infinity }, databasePath(), backup)
      await fs.remove(databasePath())
      return backup
    }

    it('restores a backup made on Postgres', async () => {
      await withServer(async (backupManager, { books, libraryItems }) => {
        const coverPath = Path.join(global.MetadataPath, 'items', libraryItems.apple.id, 'cover.jpg')
        await writeFile(coverPath, 'original cover')
        const before = await readAllRows()
        await backupManager.runBackup()

        await Database.bookModel.update({ title: 'Changed' }, { where: { id: books.apple.id } })
        await Database.bookModel.destroy({ where: { id: books.banana.id } })
        await Database.libraryModel.create({ name: 'Added later', mediaType: 'book' })
        await writeFile(coverPath, 'changed cover')

        const res = await applyBackup(backupManager, backupManager.backups[0])
        expect(res.sendStatus.args).to.deep.equal([[200]])
        expect(Logger.error.args).to.deep.equal([])
        expect(await readAllRows()).to.deep.equal(before)
        expect(await fs.readFile(coverPath, 'utf8')).to.equal('original cover')
        expect(apiCacheManager.reset.called).to.equal(true)

        await Database.bookModel.update({ title: 'New title' }, { where: { id: books.apple.id } })
        expect((await Database.libraryItemModel.findByPk(libraryItems.apple.id)).title).to.equal('New title')
        // Another backup works. Restoring has reloaded the settings
        global.ServerSettings.backupPath = Path.join(global.ConfigPath, 'backups')
        expect(await backupManager.runBackup()).to.equal(true)
      })
    })

    it('restores a backup made on SQLite by an older version', async () => {
      await createV2140Database()
      await withDatabaseFile(databasePath(), (db) => db.run(`UPDATE books SET duration = 'long'`))
      const backup = await createBackup('2.14.0')
      await withServer(async (backupManager) => {
        const res = await applyBackup(backupManager, backup)
        expect(res.sendStatus.args).to.deep.equal([[200]])
        expect(Logger.error.args).to.deep.equal([])
        expect(Logger.warn.args.flat().join()).to.include(`removed an invalid value in books.duration (1 rows, such as ${ids.book})`)

        expect(await Database.bookModel.count()).to.equal(1)
        expect(await Database.libraryItemModel.findByPk(ids.bookItem)).to.include({ title: 'The Book', authorNamesFirstLast: 'Bob Baker, Jane Adams', size: 5000000000 })
        expect((await Database.podcastModel.findByPk(ids.podcast)).numEpisodes).to.equal(2)
        expect(Database.serverSettings).to.include({ version: packageJson.version, tokenSecret: 'secret' })
        const [[{ value }]] = await Database.sequelize.query(`SELECT value FROM "migrationsMeta" WHERE key = 'version'`)
        expect(value).to.equal(packageJson.version)
      })
    })

    it('undoes the migrations of a backup made by a newer version', async () => {
      Database.engine = sqliteEngine
      await Database.init()
      await Database.userModel.createRootUser('from-newer', '')
      await Database.disconnect()
      await withDatabaseFile(databasePath(), async (db) => {
        await db.run('ALTER TABLE users RENAME COLUMN username TO "renamedUsername"')
        await db.run(`UPDATE "migrationsMeta" SET value = '99.0.0'`)
      })
      const backup = await createBackup('99.0.0')
      // The newer server saved its migrations in the config directory
      await writeFile(Path.join(global.ConfigPath, 'migrations', 'v99.0.0-rename.js'), `module.exports = { up: async () => {}, down: async ({ context }) => context.queryInterface.sequelize.query('ALTER TABLE users RENAME COLUMN "renamedUsername" TO username') }`)
      await withServer(async (backupManager) => {
        expect((await applyBackup(backupManager, backup)).sendStatus.args).to.deep.equal([[200]])
        expect((await Database.userModel.findAll()).map((user) => user.username)).to.deep.equal(['from-newer'])
      })
    })

    it('keeps the current data and reconnects if copying fails', async () => {
      await createV2140Database()
      const backup = await createBackup('2.14.0')
      await withServer(async (backupManager) => {
        await Database.sequelize.query(`ALTER TABLE users ADD CONSTRAINT fail CHECK (username <> 'root')`)
        const before = await readAllRows()
        const res = await applyBackup(backupManager, backup)
        expect(res.statusCode).to.equal(500)
        expect(res.send.firstCall.args[0]).to.include('Failed to copy the rows of users')
        expect(await readAllRows()).to.deep.equal(before)
      })
    })

    it('does not add what the server saves while restoring to the restored data', async () => {
      await createV2140Database()
      const backup = await createBackup('2.14.0')
      await withServer(async (backupManager) => {
        const oldConnection = Database.sequelize
        let saved = 0
        let isFinished = false
        const restoring = applyBackup(backupManager, backup).finally(() => (isFinished = true))
        while (!isFinished && Database.sequelize === oldConnection) {
          await Database.libraryModel.create({ name: `Saved ${saved}`, mediaType: 'book' }).then(
            () => saved++,
            () => new Promise((resolve) => setTimeout(resolve, 5))
          )
        }
        expect((await restoring).sendStatus.args).to.deep.equal([[200]])
        expect(saved).to.be.greaterThan(0)
        expect((await Database.libraryModel.findAll()).map((library) => library.name)).to.deep.equal(['Library'])
      })
    })

    const failures = {
      'is empty': { prepare: () => writeFile(databasePath(), ''), version: packageJson.version, message: 'does not have the data of an Audiobookshelf server' },
      'has no users': {
        prepare: async () => {
          await createV2140Database()
          await withDatabaseFile(databasePath(), (db) => db.run('DELETE FROM users'))
        },
        version: '2.14.0',
        message: 'does not have the data of an Audiobookshelf server'
      },
      'is damaged': { prepare: () => writeFile(databasePath(), 'not a database'.repeat(1000)), version: packageJson.version, message: 'Failed to restore the database' },
      'has a migration that fails': {
        prepare: async () => {
          await createV2140Database()
          await writeFile(Path.join(global.ConfigPath, 'migrations', 'v2.35.1-fail.js'), `module.exports = { up: async () => { throw new Error('failed on purpose') } }`)
        },
        version: '2.14.0',
        message: 'failed on purpose'
      },
      'is too old': { prepare: createV2140Database, version: '2.3.3', message: 'can only be restored on SQLite' }
    }
    for (const [reason, { prepare, version, message }] of Object.entries(failures)) {
      it(`keeps the current data if the backup ${reason}`, async () => {
        await prepare()
        const backup = await createBackup(version)
        await withServer(async (backupManager) => {
          const before = await readAllRows()
          const res = await applyBackup(backupManager, backup)
          expect(res.statusCode).to.equal(500)
          expect(res.send.firstCall.args[0]).to.include(message)
          expect(await readAllRows()).to.deep.equal(before)
        })
      })
    }
  })
})
