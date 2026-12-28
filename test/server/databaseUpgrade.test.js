const { expect } = require('chai')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const fs = require('../../server/libs/fsExtra')
const packageJson = require('../../package.json')
const schemaV2140 = require('./schemaV2140')
const { setupConfigDirectory, teardownConfigDirectory, databasePath, withDatabaseFile, writeFile } = require('./fileDatabase')

const NOW = '2024-01-01 00:00:00.000 +00:00'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ids = { library: uuid(1), folder: uuid(2), user: uuid(3), book: uuid(4), bookItem: uuid(5), author: uuid(6), otherAuthor: uuid(7), series: uuid(8), podcast: uuid(9), podcastItem: uuid(10), progress: uuid(11) }

async function createV2140Database() {
  await withDatabaseFile(databasePath(), async (db) => {
    for (const sql of schemaV2140) await db.run(sql)

    const insert = (table, row) => {
      const columns = Object.keys(row)
      return db.run(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row))
    }
    const dates = { createdAt: NOW, updatedAt: NOW }
    await insert('migrationsMeta', { key: 'version', value: '2.14.0' })
    await insert('migrationsMeta', { key: 'maxVersion', value: '2.14.0' })
    await insert('settings', { key: 'server-settings', value: JSON.stringify({ id: 'server-settings', version: '2.14.0', buildNumber: 1, tokenSecret: 'secret' }), ...dates })
    await insert('users', { id: ids.user, username: 'root', type: 'root', isActive: 1, permissions: '{}', bookmarks: '[]', extraData: '{}', ...dates })
    await insert('libraries', { id: ids.library, name: 'Library', mediaType: 'book', settings: '{}', ...dates })
    await insert('libraryFolders', { id: ids.folder, path: '/books', libraryId: ids.library, ...dates })
    await insert('books', { id: ids.book, title: 'The Book', titleIgnorePrefix: 'Book, The', duration: 100, tags: '["tag"]', genres: '[]', narrators: '[]', audioFiles: '[]', chapters: '[]', ...dates })
    await insert('podcasts', { id: ids.podcast, title: 'Podcast', titleIgnorePrefix: 'Podcast', tags: '[]', genres: '[]', ...dates })
    for (const n of [1, 2]) await insert('podcastEpisodes', { id: uuid(20 + n), title: `Episode ${n}`, podcastId: ids.podcast, audioFile: '{}', chapters: '[]', ...dates })
    const item = { libraryId: ids.library, libraryFolderId: ids.folder, libraryFiles: '[]', size: 5000000000, ...dates }
    await insert('libraryItems', { id: ids.bookItem, mediaId: ids.book, mediaType: 'book', path: '/books/1', ...item })
    await insert('libraryItems', { id: ids.podcastItem, mediaId: ids.podcast, mediaType: 'podcast', path: '/books/2', ...item })
    await insert('authors', { id: ids.author, name: 'Jane Adams', lastFirst: 'Adams, Jane', libraryId: ids.library, ...dates })
    await insert('authors', { id: ids.otherAuthor, name: 'Bob Baker', lastFirst: 'Baker, Bob', libraryId: ids.library, ...dates })
    await insert('bookAuthors', { id: uuid(30), bookId: ids.book, authorId: ids.author, createdAt: '2024-01-02 00:00:00.000 +00:00' })
    await insert('bookAuthors', { id: uuid(31), bookId: ids.book, authorId: ids.otherAuthor, createdAt: '2024-01-01 00:00:00.000 +00:00' })
    await insert('series', { id: ids.series, name: 'Series', nameIgnorePrefix: 'Series', libraryId: ids.library, ...dates })
    await insert('bookSeries', { id: uuid(32), bookId: ids.book, seriesId: ids.series, sequence: '1', createdAt: NOW })
    await insert('mediaProgresses', { id: ids.progress, userId: ids.user, mediaItemId: ids.book, mediaItemType: 'book', currentTime: 12.5, isFinished: 0, extraData: '{}', ...dates })
  })
}

/** Describe every table, column, foreign key, index and trigger in a database file */
function readSchema(path) {
  return withDatabaseFile(path, async (db) => {
    const schema = {}
    for (const { type, name, tbl_name: table, sql } of await db.all(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)) {
      if (type !== 'table') {
        // Migrations and the server write the same SQL with other spaces and quotes
        schema[`${type} ${name}`] = type === 'trigger' ? sql.replace(/[`"\s]+/g, ' ').trim() : table
        continue
      }
      schema[`table ${name}`] = 'exists'
      for (const column of await db.all(`PRAGMA table_info("${name}")`)) {
        schema[`column ${name}.${column.name}`] = `${column.type}, not null ${column.notnull}, default ${column.dflt_value}, primary key ${column.pk}`
      }
      for (const key of await db.all(`PRAGMA foreign_key_list("${name}")`)) {
        schema[`foreign key ${name}.${key.from}`] = `${key.table}.${key.to}, delete ${key.on_delete}, update ${key.on_update}`
      }
      for (const index of await db.all(`PRAGMA index_list("${name}")`)) {
        const columns = (await db.all(`PRAGMA index_xinfo("${index.name}")`)).filter((c) => c.key).map((c) => `${c.name} ${c.coll}${c.desc ? ' DESC' : ''}`)
        schema[`index on ${name} (${columns.join(', ')})`] = `unique ${index.unique}`
      }
    }
    return schema
  })
}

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
