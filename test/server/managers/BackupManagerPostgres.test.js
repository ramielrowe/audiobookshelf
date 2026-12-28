const Path = require('path')
const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const sqliteEngine = require('../../../server/databaseEngines/sqlite')
const fs = require('../../../server/libs/fsExtra')
const StreamZip = require('../../../server/libs/nodeStreamZip')
const BackupManager = require('../../../server/managers/BackupManager')
const NotificationManager = require('../../../server/managers/NotificationManager')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile, readSchema, writeFile } = require('../fileDatabase')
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
})
