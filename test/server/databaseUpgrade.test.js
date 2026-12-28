const { expect } = require('chai')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const fs = require('../../server/libs/fsExtra')
const packageJson = require('../../package.json')
const { createV2140Database, ids } = require('./databaseV2140')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile, readSchema, writeFile } = require('./fileDatabase')

/** Every row of a database file, except for its version */
function readRows(path) {
  return withDatabaseFile(path, async (db) => {
    const rows = {}
    for (const { name } of await db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)) {
      if (!['migrationsMeta', 'SequelizeMeta', 'settings'].includes(name)) rows[name] = await db.all(`SELECT * FROM "${name}" ORDER BY id`)
    }
    return rows
  })
}

describe('database upgrade', function () {
  this.timeout(20000)

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
  })

  it('upgrades a v2.14.0 database and keeps its data', async () => {
    await createV2140Database()
    const before = await readRows(databasePath())
    await Database.init()

    expect(Logger.error.args).to.deep.equal([])
    // Migrations can add columns, but the ones that were there have the same values
    const after = await readRows(databasePath())
    for (const table in before) {
      const columns = Object.keys(before[table][0] ?? {})
      const oldColumns = after[table].map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])))
      expect(oldColumns, table).to.deep.equal(before[table])
    }
    const bookItem = await Database.libraryItemModel.findByPk(ids.bookItem)
    expect(bookItem).to.include({ title: 'The Book', titleIgnorePrefix: 'Book, The', authorNamesFirstLast: 'Bob Baker, Jane Adams', authorNamesLastFirst: 'Baker, Bob, Adams, Jane', size: 5000000000 })
    expect((await Database.podcastModel.findByPk(ids.podcast)).numEpisodes).to.equal(2)
    expect((await Database.bookModel.findByPk(ids.book)).tags).to.deep.equal(['tag'])
    expect((await Database.mediaProgressModel.findByPk(ids.progress)).currentTime).to.equal(12.5)
    expect(Database.serverSettings.version).to.equal(packageJson.version)
    expect(Database.serverSettings.tokenSecret).to.equal('secret')
    const [versions] = await Database.sequelize.query('SELECT key, value FROM "migrationsMeta" ORDER BY key')
    expect(versions).to.deep.equal([
      { key: 'maxVersion', value: packageJson.version },
      { key: 'version', value: packageJson.version }
    ])
    expect((await fs.readdir(global.ConfigPath)).filter((name) => name.endsWith('.sqlite'))).to.deep.equal(['absdatabase.sqlite'])
  })

  it('gives an upgraded database the same schema as a new one, apart from known differences', async () => {
    await createV2140Database()
    await Database.init()
    await Database.disconnect()
    const upgraded = await readSchema(databasePath())

    await fs.remove(databasePath())
    await Database.init()
    await Database.disconnect()
    const created = await readSchema(databasePath())

    const differences = {}
    for (const key of new Set([...Object.keys(upgraded), ...Object.keys(created)])) {
      if (upgraded[key] !== created[key]) differences[key] = { upgraded: upgraded[key], created: created[key] }
    }

    // If a migration adds a difference, change the model or the migration rather than this list
    expect(differences).to.deep.equal({
      'column mediaItemShares.isDownloadable': { upgraded: 'TINYINT(1), not null 1, default 0, primary key 0', created: 'TINYINT(1), not null 0, default null, primary key 0' },
      'column podcasts.numEpisodes': { upgraded: 'INTEGER, not null 1, default 0, primary key 0', created: 'INTEGER, not null 0, default null, primary key 0' },
      'foreign key apiKeys.createdByUserId': { upgraded: 'users.id, delete SET NULL, update NO ACTION', created: 'users.id, delete SET NULL, update CASCADE' },
      'foreign key apiKeys.userId': { upgraded: 'users.id, delete CASCADE, update NO ACTION', created: 'users.id, delete CASCADE, update CASCADE' },
      'foreign key sessions.userId': { upgraded: 'users.id, delete CASCADE, update NO ACTION', created: 'users.id, delete CASCADE, update CASCADE' },
      'table SequelizeMeta': { upgraded: 'exists', created: undefined },
      'column SequelizeMeta.name': { upgraded: 'VARCHAR(255), not null 1, default null, primary key 1', created: undefined },
      'index on SequelizeMeta (name BINARY)': { upgraded: 'unique 1', created: undefined }
    })
  })

  it('restores the original database when a migration fails, and can upgrade it later', async () => {
    await createV2140Database()
    const failingMigration = Path.join(global.ConfigPath, 'migrations', 'v2.35.1-fail.js')
    await writeFile(
      failingMigration,
      `module.exports = {
        up: async ({ context: { queryInterface } }) => {
          await queryInterface.sequelize.query('DELETE FROM books')
          throw new Error('migration failed on purpose')
        }
      }`
    )
    sinon.stub(process, 'exit').throws(new Error('process.exit'))

    let error = null
    await Database.init().catch((err) => (error = err))

    expect(error?.message).to.equal('Database migration failed')
    expect(process.exit.calledOnceWithExactly(1)).to.equal(true)
    await withDatabaseFile(databasePath(), async (db) => {
      expect(await db.all('SELECT title FROM books')).to.deep.equal([{ title: 'The Book' }])
      expect(await db.all(`SELECT value FROM migrationsMeta WHERE key = 'version'`)).to.deep.equal([{ value: '2.14.0' }])
      expect((await db.all('PRAGMA table_info(libraryItems)')).map((column) => column.name)).to.not.include('title')
    })
    await withDatabaseFile(Path.join(global.ConfigPath, 'absdatabase.failed.sqlite'), async (db) => {
      expect(await db.all('SELECT title FROM books')).to.deep.equal([])
    })

    await fs.remove(failingMigration)
    await Database.init()
    expect((await Database.libraryItemModel.findByPk(ids.bookItem)).title).to.equal('The Book')
  })
})
