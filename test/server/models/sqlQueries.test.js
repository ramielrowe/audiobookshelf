const { expect } = require('chai')

const Database = require('../../../server/Database')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')
const { createSampleBookLibrary, day } = require('../sampleBookLibrary')

describe('model queries that use raw SQL', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
  })

  afterEach(teardownTestDatabase)

  it('Series.getBooksExpandedWithLibraryItem orders by numeric sequence with missing ones last', async () => {
    await Database.bookSeriesModel.create({ bookId: sample.books.elder.id, seriesId: sample.series['The Saga'].id, sequence: null })
    await Database.bookSeriesModel.create({ bookId: sample.books.zoe.id, seriesId: sample.series['The Saga'].id, sequence: '2.5' })
    const books = await sample.series['The Saga'].getBooksExpandedWithLibraryItem()
    expect(books.map((book) => book.title)).to.deep.equal(['Apple Pie', 'banana split', 'Zoë', 'The Cherry', 'Elder'])
  })

  it('Collection.getBooksExpandedWithLibraryItem uses the collection order', async () => {
    const collection = await Database.collectionModel.create({ name: 'Collection', libraryId: sample.library.id })
    const keys = ['zoe', 'apple', 'date', 'banana', 'cherry', 'elder']
    for (const [index, key] of keys.entries()) {
      // Add them in a different order than they are listed. The last one becomes number 10.
      await Database.collectionBookModel.create({ collectionId: collection.id, bookId: sample.books[keys[5 - index]].id, order: index === 0 ? 10 : 6 - index })
    }
    const books = await collection.getBooksExpandedWithLibraryItem()
    expect(books.map((book) => book.title)).to.deep.equal(['Zoë', 'Apple Pie', 'Date Night', 'banana split', 'The Cherry', 'Elder'])
  })

  it('User.getUserByOpenIDSub finds the user with exactly that sub', async () => {
    const createUser = (username, extraData) => Database.userModel.create({ username, pash: '', type: 'user', isActive: true, permissions: {}, bookmarks: [], extraData })
    const user = await createUser('oidc', { authOpenIDSub: '12345' })
    await createUser('similar', { authOpenIDSub: '123456' })
    expect((await Database.userModel.getUserByOpenIDSub('12345')).id).to.equal(user.id)
    expect(await Database.userModel.getUserByOpenIDSub('1234')).to.equal(null)
  })

  it('User.getUserByOpenIDSub accepts a sub that the provider sends as a number', async () => {
    const user = await Database.userModel.create({ username: 'oidc', pash: '', type: 'user', isActive: true, permissions: {}, bookmarks: [], extraData: { authOpenIDSub: 98765 } })
    expect((await Database.userModel.getUserByOpenIDSub(98765)).id).to.equal(user.id)
  })

  it("MediaProgress.applyProgressUpdate keeps the client's last update time", async () => {
    const progress = await Database.mediaProgressModel.findOne({ where: { userId: sample.reader.id, mediaItemId: sample.books.cherry.id } })
    const other = await Database.mediaProgressModel.findOne({ where: { userId: sample.reader.id, mediaItemId: sample.books.date.id } })
    const lastUpdate = day(200).valueOf() + 123

    await progress.applyProgressUpdate({ currentTime: 160.5, lastUpdate })
    await progress.reload()

    expect(progress.currentTime).to.equal(160.5)
    expect(progress.updatedAt.valueOf()).to.equal(lastUpdate)
    const otherUpdatedAt = other.updatedAt.valueOf()
    expect((await other.reload()).updatedAt.valueOf()).to.equal(otherUpdatedAt)
  })

  for (const timeZone of ['America/Los_Angeles', 'Pacific/Kiritimati']) {
    it(`MediaProgress.applyProgressUpdate keeps the client's last update time when the server is in ${timeZone}`, async () => {
      const originalTimeZone = process.env.TZ
      process.env.TZ = timeZone
      try {
        const progress = await Database.mediaProgressModel.findOne({ where: { userId: sample.reader.id, mediaItemId: sample.books.cherry.id } })
        const lastUpdate = day(200).valueOf() + 123
        await progress.applyProgressUpdate({ currentTime: 160.5, lastUpdate })
        expect(progress.updatedAt.valueOf()).to.equal(lastUpdate)
      } finally {
        if (originalTimeZone === undefined) delete process.env.TZ
        else process.env.TZ = originalTimeZone
      }
    })
  }
})
