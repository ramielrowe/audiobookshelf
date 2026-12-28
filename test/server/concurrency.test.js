const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const SocketAuthority = require('../../server/SocketAuthority')
const RssFeedManager = require('../../server/managers/RssFeedManager')
const ApiRouter = require('../../server/routers/ApiRouter')
const BookScanner = require('../../server/scanner/BookScanner')
const PlaybackSessionManager = require('../../server/managers/PlaybackSessionManager')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')
const { createSampleBookLibrary } = require('./sampleBookLibrary')

const itOnPostgres = process.env.TEST_POSTGRES_URL ? it : it.skip
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Postgres can run several queries at the same time. SQLite runs one after the other
describe('concurrency', () => {
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    for (const method of ['info', 'error']) sinon.stub(Logger, method)
    for (const method of ['clientEmitter', 'libraryEmitter']) sinon.stub(SocketAuthority, method)
    sinon.stub(RssFeedManager, 'closeFeedsForEntityIds').resolves()
    sample = await createSampleBookLibrary()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  /** Make a method slow, so that it is noticed if something does not wait for it */
  function slowDown(object, method) {
    const original = object[method]
    sinon.stub(object, method).callsFake(async function (...args) {
      await wait(50)
      return original.apply(this, args)
    })
  }

  it('creates the root user only once', async () => {
    expect(await Database.createRootUser('first', '')).to.equal(true)
    expect(await Database.createRootUser('second', '')).to.equal(false)
    expect((await Database.userModel.findAll({ where: { type: 'root' } })).map((user) => user.username)).to.deep.equal(['first'])
  })

  itOnPostgres('creates one root user when many requests arrive at the same time', async () => {
    slowDown(Database.userModel, 'createRootUser')
    const created = await Promise.all(Array.from({ length: 20 }, (_, n) => Database.createRootUser(`root${n}`, '')))
    expect(created.filter(Boolean)).to.have.length(1)
    expect(await Database.userModel.count({ where: { type: 'root' } })).to.equal(1)
  })

  it('has deleted the book when deleting its library item finishes', async () => {
    const { books, libraryItems } = sample
    slowDown(Database.bookModel.prototype, 'destroy')
    await libraryItems.apple.destroy()
    expect(await Database.bookModel.findByPk(books.apple.id)).to.equal(null)
    expect(await Database.bookSeriesModel.count({ where: { bookId: books.apple.id } })).to.equal(0)
  })

  it('has saved the new order when removing an item from a playlist finishes', async () => {
    const { books, reader, library } = sample
    const playlist = await Database.playlistModel.create({ name: 'List', userId: reader.id, libraryId: library.id })
    const keys = ['apple', 'banana', 'cherry', 'date']
    await Database.playlistMediaItemModel.bulkCreate(keys.map((key, index) => ({ playlistId: playlist.id, mediaItemId: books[key].id, mediaItemType: 'book', order: index + 1 })))
    slowDown(Database.playlistMediaItemModel.prototype, 'update')

    await Database.playlistModel.removeMediaItemsFromPlaylists([books.apple.id])
    const items = await Database.playlistMediaItemModel.findAll({ order: ['order'] })
    expect(items.map((item) => [item.mediaItemId, item.order])).to.deep.equal([
      [books.banana.id, 1],
      [books.cherry.id, 2],
      [books.date.id, 3]
    ])
  })

  it('saves a session in the order that it changed', async () => {
    global.MetadataPath = '/metadata'
    const manager = new PlaybackSessionManager()
    const session = { id: 'session', timeListening: 1 }
    const saved = []
    // The first save is the slowest
    sinon.stub(Database, 'createPlaybackSession').callsFake(async ({ timeListening }) => {
      await wait(50)
      saved.push(`create ${timeListening}`)
    })
    sinon.stub(Database, 'updatePlaybackSession').callsFake(async ({ timeListening }) => saved.push(`update ${timeListening}`))
    const first = manager.saveSession(session)
    await wait(10)
    session.timeListening = 2
    const second = manager.saveSession(session)
    await Promise.all([first, second])
    expect(saved).to.deep.equal(['create 1', 'update 2'])

    // A failed save does not stop later ones
    Database.updatePlaybackSession.onSecondCall().rejects(new Error('failed'))
    expect((await manager.saveSession(session).catch((error) => error)).message).to.equal('failed')
    await manager.saveSession(session)
    expect(saved).to.have.length(3)
  })

  const kinds = {
    series: { parent: 'seriesModel', link: 'bookSeriesModel', key: 'seriesId', method: 'checkRemoveEmptySeries', scan: (id) => BookScanner.checkSeriesRemovedFromBooks(sample.library.id, { seriesRemovedFromBooks: [id], addLog: () => {} }) },
    author: { parent: 'authorModel', link: 'bookAuthorModel', key: 'authorId', method: 'checkRemoveAuthorsWithNoBooks', scan: (id) => BookScanner.checkAuthorsRemovedFromBooks(sample.library.id, { authorsRemovedFromBooks: [id], addLog: () => {} }) }
  }
  for (const [kind, { parent, link, key, method, scan }] of Object.entries(kinds)) {
    const removers = { 'after deleting a book': (id) => ApiRouter.prototype[method]([id]), 'after a scan': scan }
    const createEmpty = () => Database[parent].create({ name: 'New', nameIgnorePrefix: 'New', libraryId: sample.library.id })

    for (const [when, remove] of Object.entries(removers)) {
      it(`removes an empty ${kind} ${when}`, async () => {
        const { id } = await createEmpty()
        await remove(id)
        expect(await Database[parent].findByPk(id)).to.equal(null)
      })

      itOnPostgres(`keeps an empty ${kind} that a book is being added to ${when}`, async () => {
        const { id } = await createEmpty()
        const transaction = await Database.sequelize.transaction()
        await Database[link].create({ bookId: sample.books.zoe.id, [key]: id }, { transaction })
        const removing = remove(id)
        await wait(100)
        await transaction.commit()
        await removing
        expect(await Database[parent].findByPk(id)).to.not.equal(null)
        expect(await Database[link].count({ where: { [key]: id } })).to.equal(1)
      })
    }
  }
})
