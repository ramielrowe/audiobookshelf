const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')
const { createSampleBookLibrary, day } = require('./sampleBookLibrary')
const { createSamplePodcastLibrary } = require('./samplePodcastLibrary')

describe('Database', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'info')
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  describe('triggers', () => {
    const names = async (key) => {
      await sample.libraryItems[key].reload()
      const { authorNamesFirstLast, authorNamesLastFirst } = sample.libraryItems[key]
      return [authorNamesFirstLast, authorNamesLastFirst]
    }

    it('copies book and podcast titles to their library items', async () => {
      const { podcasts, libraryItems } = await createSamplePodcastLibrary()
      await podcasts.alpha.update({ title: 'The Beginning', titleIgnorePrefix: 'Beginning, The' })
      await sample.books.apple.update({ title: 'The Pie', titleIgnorePrefix: 'Pie, The' })
      expect(await libraryItems.alpha.reload()).to.include({ title: 'The Beginning', titleIgnorePrefix: 'Beginning, The' })
      expect(await sample.libraryItems.apple.reload()).to.include({ title: 'The Pie', titleIgnorePrefix: 'Pie, The' })
      expect(await sample.libraryItems.date.reload()).to.include({ title: 'Date Night' })
    })

    it('joins author names in the order they were added', async () => {
      const bookId = sample.books.elder.id
      const link = (author, createdDay) => Database.bookAuthorModel.create({ bookId, authorId: sample.authors[author].id, createdAt: day(createdDay) }, { silent: true })
      await link('Carl Cole', 2)
      await link('bob Baker', 1)
      expect(await names('elder')).to.deep.equal(['bob Baker, Carl Cole', 'Baker, bob, Cole, Carl'])
    })

    it('updates author names when an author is renamed or removed', async () => {
      await sample.authors['Jane Adams'].update({ name: 'Jane Smith', lastFirst: 'Smith, Jane' })
      expect(await names('apple')).to.deep.equal(['Jane Smith', 'Smith, Jane'])
      expect(await names('cherry')).to.deep.equal(['Jane Smith', 'Smith, Jane'])
      expect(await names('banana')).to.deep.equal(['bob Baker', 'Baker, bob'])

      await Database.bookAuthorModel.destroy({ where: { bookId: sample.books.apple.id } })
      expect(await names('apple')).to.deep.equal([null, null])
      expect(await names('cherry')).to.deep.equal(['Jane Smith', 'Smith, Jane'])
    })

    it('are not created twice', async () => {
      await Database.addTriggers()
      const isPostgres = Database.sequelize.getDialect() === 'postgres'
      const [triggers] = await Database.sequelize.query(isPostgres ? 'SELECT tgname FROM pg_trigger WHERE NOT tgisinternal' : `SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      expect(triggers).to.have.length(7)
    })
  })

  describe('cleanDatabase', () => {
    it('leaves a valid database unchanged', async () => {
      await createSamplePodcastLibrary()
      const models = ['book', 'podcast', 'libraryItem', 'series', 'mediaProgress', 'user']
      const count = () => Promise.all(models.map((model) => Database.models[model].count()))
      const before = await count()
      await Database.cleanDatabase()
      expect(await count()).to.deep.equal(before)
      expect(Logger.warn.called).to.equal(false)
    })

    it('keeps only the latest of duplicate progress for a user', async () => {
      const mediaItemId = sample.books.elder.id
      const create = (user, updatedDay) => Database.mediaProgressModel.create({ userId: user.id, mediaItemId, mediaItemType: 'book', currentTime: 1, createdAt: day(1), updatedAt: day(updatedDay) }, { silent: true })
      await create(sample.reader, 10)
      const latest = await create(sample.reader, 12)
      await create(sample.reader, 11)
      const other = await create(sample.otherUser, 5)

      await Database.cleanDatabase()

      const remaining = await Database.mediaProgressModel.findAll({ where: { mediaItemId } })
      expect(remaining.map((mp) => mp.id)).to.have.members([latest.id, other.id])
    })

    it('keeps one of duplicate progress updated at the same time', async () => {
      const mediaItemId = sample.books.elder.id
      for (let i = 0; i < 3; i++) {
        await Database.mediaProgressModel.create({ userId: sample.reader.id, mediaItemId, mediaItemType: 'book', createdAt: day(1), updatedAt: day(1) }, { silent: true })
      }
      await Database.cleanDatabase()
      expect(await Database.mediaProgressModel.count({ where: { mediaItemId } })).to.equal(1)
    })

    it('removes books, podcasts, library items and series that have lost their other half', async () => {
      const { libraryItems, podcasts } = await createSamplePodcastLibrary()
      await Database.libraryItemModel.destroy({ where: { id: [sample.libraryItems.elder.id, libraryItems.show.id] } })
      await Database.bookModel.destroy({ where: { id: sample.books.date.id } })

      await Database.cleanDatabase()

      expect(await Database.bookModel.findByPk(sample.books.elder.id)).to.equal(null)
      expect(await Database.podcastModel.findByPk(podcasts.show.id)).to.equal(null)
      expect(await Database.libraryItemModel.findByPk(sample.libraryItems.date.id)).to.equal(null)
      expect((await Database.seriesModel.findAll()).map((series) => series.name)).to.deep.equal(['The Saga'])
      expect(await Database.libraryItemModel.count()).to.equal(6)
    })

    it('removes playlist and collection entries of books that no longer exist', async () => {
      const { id: libraryId } = sample.library
      const missingId = '00000000-0000-4000-8000-000000000000'
      const { id: playlistId } = await Database.playlistModel.create({ name: 'Playlist', libraryId, userId: sample.reader.id })
      const { id: collectionId } = await Database.collectionModel.create({ name: 'Collection', libraryId })
      for (const bookId of [sample.books.apple.id, missingId]) {
        await Database.playlistMediaItemModel.create({ playlistId, mediaItemId: bookId, mediaItemType: 'book', order: 1 })
      }
      await Database.collectionBookModel.create({ collectionId, bookId: sample.books.apple.id, order: 1 })
      if (Database.sequelize.getDialect() === 'sqlite') {
        // Only possible without foreign keys, which some migrations turn off
        await Database.sequelize.query('PRAGMA foreign_keys = OFF')
        await Database.collectionBookModel.create({ collectionId, bookId: missingId, order: 2 })
        await Database.sequelize.query('PRAGMA foreign_keys = ON')
      }

      await Database.cleanDatabase()

      expect((await Database.playlistMediaItemModel.findAll()).map((item) => item.mediaItemId)).to.deep.equal([sample.books.apple.id])
      expect((await Database.collectionBookModel.findAll()).map((item) => item.bookId)).to.deep.equal([sample.books.apple.id])
    })

    it('removes listening sessions of 3 seconds or less and expired logins', async () => {
      const userId = sample.reader.id
      for (const timeListening of [0, 3, 4]) await Database.playbackSessionModel.create({ userId, timeListening })
      await Database.sessionModel.create({ userId, refreshToken: 'expired', expiresAt: new Date(Date.now() - 1000) })
      await Database.sessionModel.create({ userId, refreshToken: 'valid', expiresAt: new Date(Date.now() + 60000) })
      await Database.apiKeyModel.create({ userId, name: 'expired', isActive: true, expiresAt: new Date(Date.now() - 1000) })
      await Database.apiKeyModel.create({ userId, name: 'valid', isActive: true, expiresAt: new Date(Date.now() + 60000) })
      await Database.apiKeyModel.create({ userId, name: 'forever', isActive: true })

      await Database.cleanDatabase()

      expect((await Database.playbackSessionModel.findAll()).map((session) => session.timeListening)).to.deep.equal([4])
      expect((await Database.sessionModel.findAll()).map((session) => session.refreshToken)).to.deep.equal(['valid'])
      expect((await Database.apiKeyModel.findAll({ where: { isActive: true } })).map((key) => key.name)).to.have.members(['valid', 'forever'])
    })
  })
})
