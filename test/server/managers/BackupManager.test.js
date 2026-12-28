const { expect } = require('chai')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const archiver = require('../../../server/libs/archiver')
const fs = require('../../../server/libs/fsExtra')
const BackupManager = require('../../../server/managers/BackupManager')
const CacheManager = require('../../../server/managers/CacheManager')
const NotificationManager = require('../../../server/managers/NotificationManager')
const { createSampleBookLibrary } = require('../sampleBookLibrary')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, writeFile } = require('../fileDatabase')

describe('BackupManager', function () {
  // Making a backup polls every half second
  this.timeout(20000)

  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample
  /** @type {BackupManager} */
  let backupManager
  let apiCacheManager
  let itemCoverPath
  let authorImagePath

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
    sinon.stub(NotificationManager, 'onBackupCompleted')
    sinon.stub(NotificationManager, 'onBackupFailed')
    sinon.stub(CacheManager, 'purgeAll').resolves()
    sinon.stub(SocketAuthority, 'emitter')
    apiCacheManager = { reset: sinon.stub().resolves() }

    await Database.init()
    sample = await createSampleBookLibrary()
    itemCoverPath = Path.join(global.MetadataPath, 'items', sample.libraryItems.apple.id, 'cover.jpg')
    await writeFile(itemCoverPath, 'original cover')
    authorImagePath = Path.join(global.MetadataPath, 'authors', `${sample.authors['Jane Adams'].id}.jpg`)
    await writeFile(authorImagePath, 'original image')

    global.ServerSettings.backupPath = Path.join(global.ConfigPath, 'backups')
    global.ServerSettings.backupSchedule = false
    backupManager = new BackupManager()
    await backupManager.init()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
  })

  async function applyBackup(backup) {
    const res = { statusCode: 200, sendStatus: sinon.spy(), send: sinon.spy() }
    res.status = (code) => {
      res.statusCode = code
      return res
    }
    await backupManager.requestApplyBackup(apiCacheManager, backup, res)
    return res
  }

  /** Every row of every table, in a fixed order */
  async function readAllRows() {
    const rows = {}
    for (const model of Object.values(Database.models)) {
      rows[model.name] = (await Database.sequelize.query(`SELECT * FROM "${model.getTableName()}" ORDER BY "${model.primaryKeyAttribute}"`))[0]
    }
    return rows
  }

  it('does not make and restore a backup at the same time', async () => {
    await backupManager.runBackup()
    const [backup] = backupManager.backups
    const before = await fs.readFile(backup.fullPath)

    // Both start before the first one has finished
    const [res, otherRes, made] = await Promise.all([applyBackup(backup), applyBackup(backup), backupManager.runBackup()])
    expect(res.sendStatus.args).to.deep.equal([[200]])
    expect(otherRes.statusCode).to.equal(409)
    expect(made).to.equal(false)
    expect(await fs.readFile(backup.fullPath)).to.deep.equal(before)

    // Restoring has reloaded the settings
    global.ServerSettings.backupPath = Path.join(global.ConfigPath, 'backups')
    const running = backupManager.runBackup()
    expect((await applyBackup(backup)).statusCode).to.equal(409)
    expect(await running).to.equal(true)
    expect(await Database.bookModel.count()).to.equal(Object.keys(sample.books).length)
  })

  it('forgets the users it had in memory when it restores a backup', async () => {
    const { id } = sample.reader
    await backupManager.runBackup()
    const user = await Database.userModel.getUserById(id)
    await user.update({ username: 'changed' })
    expect((await Database.userModel.getUserById(id)).username).to.equal('changed')

    await applyBackup(backupManager.backups[0])
    expect((await Database.userModel.getUserById(id)).username).to.not.equal('changed')
  })

  it('restores the database and metadata files from a backup', async () => {
    const before = await readAllRows()
    expect(await backupManager.runBackup()).to.equal(true)

    await sample.books.apple.update({ title: 'Changed' })
    await Database.bookModel.destroy({ where: { id: sample.books.banana.id } })
    await Database.libraryModel.create({ name: 'Added later', mediaType: 'book' })
    await writeFile(itemCoverPath, 'changed cover')
    await writeFile(authorImagePath, 'changed image')

    const res = await applyBackup(backupManager.backups[0])

    expect(res.sendStatus.args).to.deep.equal([[200]])
    expect(Logger.error.args).to.deep.equal([])
    expect(await readAllRows()).to.deep.equal(before)
    expect(await fs.readFile(itemCoverPath, 'utf8')).to.equal('original cover')
    expect(await fs.readFile(authorImagePath, 'utf8')).to.equal('original image')
    expect(apiCacheManager.reset.calledOnce).to.equal(true)
    expect(CacheManager.purgeAll.calledOnce).to.equal(true)
    expect(SocketAuthority.emitter.calledWith('backup_applied')).to.equal(true)
    expect(NotificationManager.onBackupCompleted.calledOnce).to.equal(true)

    // The triggers must still work after a restore
    await (await Database.bookModel.findByPk(sample.books.apple.id)).update({ title: 'New title' })
    expect((await Database.libraryItemModel.findByPk(sample.libraryItems.apple.id)).title).to.equal('New title')
  })

  it('stores the database as absdatabase.sqlite with its details, and leaves no temporary files', async () => {
    await backupManager.runBackup()
    const [backup] = backupManager.backups

    const reloaded = new BackupManager()
    await reloaded.loadBackups()
    expect(reloaded.backups.map((b) => b.toJSON())).to.deep.equal([{ ...backup.toJSON(), datePretty: reloaded.backups[0].datePretty }])
    expect(backup.key).to.equal('sqlite')
    expect((await fs.readdir(global.ConfigPath)).filter((name) => name.endsWith('.sqlite'))).to.deep.equal(['absdatabase.sqlite'])
  })

  it('deletes the oldest backup when there are more than the server keeps', async () => {
    global.ServerSettings.backupsToKeep = 1
    await backupManager.runBackup()
    const [first] = backupManager.backups
    // Backup ids only go down to the minute
    const oldPath = Path.join(global.ServerSettings.backupPath, 'old.audiobookshelf')
    await fs.move(first.fullPath, oldPath)
    Object.assign(first, { id: 'old', fullPath: oldPath, createdAt: first.createdAt - 60000 })

    const removeBackup = sinon.spy(backupManager, 'removeBackup')
    await backupManager.runBackup()
    // runBackup does not wait for the old backup to be deleted
    await removeBackup.firstCall.returnValue

    expect(await fs.pathExists(oldPath)).to.equal(false)
    expect(backupManager.backups).to.have.length(1)
    expect(backupManager.backups[0].id).to.not.equal('old')
  })

  it('refuses a backup without a database and leaves the current one alone', async () => {
    const fullPath = Path.join(global.ServerSettings.backupPath, 'empty.audiobookshelf')
    await new Promise((resolve, reject) => {
      const archive = archiver('zip')
      const output = fs.createWriteStream(fullPath)
      output.on('close', resolve)
      archive.on('error', reject)
      archive.pipe(output)
      archive.append('empty', { name: 'details' })
      archive.finalize()
    })

    const res = await applyBackup({ fullPath })

    expect(res.statusCode).to.equal(500)
    expect(await Database.bookModel.count()).to.equal(6)
  })

  it('keeps the current database when it cannot be replaced', async () => {
    await backupManager.runBackup()
    await sample.books.apple.update({ title: 'Changed' })
    const remove = fs.remove
    sinon.stub(fs, 'remove').callsFake((path) => (path === databasePath() ? Promise.reject(new Error('locked')) : remove(path)))

    const res = await applyBackup(backupManager.backups[0])

    expect(res.statusCode).to.equal(500)
    expect((await Database.bookModel.findByPk(sample.books.apple.id)).title).to.equal('Changed')
    expect(await fs.pathExists(Path.join(global.ConfigPath, 'absdatabase-temp.sqlite'))).to.equal(false)
  })

  it('reports a failed backup', async () => {
    sinon.stub(backupManager, 'backupSqliteDb').rejects(new Error('disk full'))
    expect(await backupManager.runBackup()).to.equal(false)
    expect(NotificationManager.onBackupFailed.args).to.deep.equal([['disk full']])
    expect(backupManager.backups).to.deep.equal([])
  })
})
