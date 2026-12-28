const { expect } = require('chai')

const Database = require('../../../../server/Database')
const adminStats = require('../../../../server/utils/queries/adminStats')
const userStats = require('../../../../server/utils/queries/userStats')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSampleBookLibrary } = require('../../sampleBookLibrary')
const { createSamplePodcastLibrary } = require('../../samplePodcastLibrary')

describe('stats queries', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
  })

  afterEach(teardownTestDatabase)

  // A year starts and ends in the time zone of the server
  const firstMomentOf2025 = new Date(2025, 0, 1)
  const lastMomentOf2024 = new Date(firstMomentOf2025 - 1)

  function createSession(user, key, createdAt, timeListening) {
    const isBook = !!sample.books[key]
    return Database.playbackSessionModel.create(
      {
        userId: user.id,
        libraryId: sample.library.id,
        mediaItemId: isBook ? sample.books[key].id : null,
        mediaItemType: isBook ? 'book' : 'podcastEpisode',
        displayTitle: isBook ? sample.books[key].title : 'Episode',
        timeListening,
        mediaMetadata: isBook ? { authors: [{ name: `Author of ${key}` }], narrators: [`Narrator of ${key}`], genres: [`Genre of ${key}`, 'Audiobook'] } : {},
        createdAt,
        updatedAt: createdAt
      },
      { silent: true }
    )
  }

  /** Set createdAt on both rows, which Sequelize does not allow on an existing row */
  async function setAddedAt(key, createdAt) {
    for (const [table, id] of [
      ['books', sample.books[key].id],
      ['libraryItems', sample.libraryItems[key].id]
    ]) {
      await Database.sequelize.query(`UPDATE "${table}" SET "createdAt" = :createdAt WHERE "id" = :id`, { replacements: { createdAt: createdAt.toISOString().replace('T', ' ').replace('Z', ' +00:00'), id } })
    }
  }

  describe('adminStats.getStatsForYear', () => {
    // FIXME: totalBooksSize, totalBooksDuration and numBooks should leave out books added after the year.
    // The query quotes its :nextYear parameter, so the date is never filled in and every book is counted.
    it('totals what was added and listened to in a year', async () => {
      await createSession(sample.reader, 'apple', lastMomentOf2024, 100)
      await createSession(sample.otherUser, 'banana', lastMomentOf2024, 60)
      await createSession(sample.reader, 'apple', firstMomentOf2025, 1000)
      await setAddedAt('cherry', firstMomentOf2025)
      await setAddedAt('elder', lastMomentOf2024)

      expect(await adminStats.getStatsForYear(2024)).to.deep.equal({
        numListeningSessions: 2,
        numBooksAdded: 5,
        numAuthorsAdded: 4,
        totalBooksAddedSize: 5000001000,
        totalBooksAddedDuration: 550,
        booksAddedWithCovers: [],
        totalBooksSize: 11000001000,
        totalBooksDuration: 850,
        totalListeningTime: 160,
        numBooks: 6,
        topAuthors: [
          { name: 'Author of apple', time: 100 },
          { name: 'Author of banana', time: 60 }
        ],
        topNarrators: [
          { name: 'Narrator of apple', time: 100 },
          { name: 'Narrator of banana', time: 60 }
        ],
        topGenres: [
          { genre: 'Genre of apple', time: 100 },
          { genre: 'Genre of banana', time: 60 }
        ]
      })
    })

    it('counts books from other years in the overall totals only', async () => {
      await setAddedAt('cherry', firstMomentOf2025)
      const stats = await adminStats.getStatsForYear(2025)
      expect(stats).to.include({ numBooksAdded: 1, totalBooksAddedSize: 6000000000, numAuthorsAdded: 0, numBooks: 6, totalBooksSize: 11000001000, totalBooksDuration: 850 })
    })

    it('returns zeros when there are no books', async () => {
      await Database.libraryItemModel.destroy({ where: {} })
      await Database.bookModel.destroy({ where: {} })
      const stats = await adminStats.getStatsForYear(2024)
      expect(stats).to.include({ numBooksAdded: 0, numBooks: 0, totalBooksSize: 0, totalBooksDuration: 0, totalListeningTime: 0 })
      expect((await adminStats.getTotalSize()).total).to.deep.equal({ totalSize: 0, numItems: 0 })
      expect((await adminStats.getNumAudioFiles()).numAudioFiles).to.equal(0)
    })
  })

  describe('server totals', () => {
    it('totals sizes and items as numbers', async () => {
      await createSamplePodcastLibrary()
      expect(await adminStats.getTotalSize()).to.deep.equal({
        books: { totalSize: 11000001000, numItems: 6 },
        podcasts: { totalSize: 11000000100, numItems: 3 },
        total: { totalSize: 22000001100, numItems: 9 }
      })
    })

    it('totals audio files as numbers', async () => {
      await createSamplePodcastLibrary()
      // Without this there are as many files as books
      await sample.books.apple.update({ audioFiles: [...sample.books.apple.audioFiles, ...sample.books.banana.audioFiles] })
      expect(await adminStats.getNumAudioFiles()).to.deep.equal({ numBookAudioFiles: 8, numPodcastAudioFiles: 3, numAudioFiles: 11 })
    })
  })

  describe('userStats.getStatsForYear', () => {
    it("totals one user's year", async () => {
      await createSession(sample.reader, 'apple', new Date('2024-03-15T12:00:00Z'), 100)
      await createSession(sample.reader, 'apple', new Date('2024-04-15T12:00:00Z'), 50.5)
      await createSession(sample.reader, 'cherry', new Date('2024-04-16T12:00:00Z'), 70)
      await createSession(sample.reader, 'episode', new Date('2024-04-17T12:00:00Z'), 30)
      await createSession(sample.reader, 'apple', firstMomentOf2025, 1000)
      await createSession(sample.otherUser, 'banana', new Date('2024-03-15T12:00:00Z'), 5000)

      const stats = await userStats.getStatsForYear(sample.reader.id, 2024)
      expect(stats).to.deep.include({
        totalListeningSessions: 4,
        totalListeningTime: 251,
        totalBookListeningTime: 221,
        totalPodcastListeningTime: 30,
        topAuthors: [
          { name: 'Author of apple', time: 151 },
          { name: 'Author of cherry', time: 70 }
        ],
        mostListenedNarrator: { name: 'Narrator of apple', time: 151 },
        mostListenedMonth: { month: 3, time: 151 },
        numBooksFinished: 2,
        numBooksListened: 2
      })
      expect(stats.longestAudiobookFinished).to.include({ id: sample.books.zoe.id, title: 'Zoë', duration: 200 })
    })

    it('uses the finished date to decide which books belong to a year', async () => {
      const { apple, zoe } = sample.books
      await Database.mediaProgressModel.update({ finishedAt: lastMomentOf2024 }, { where: { userId: sample.reader.id, mediaItemId: apple.id } })
      await Database.mediaProgressModel.update({ finishedAt: firstMomentOf2025 }, { where: { userId: sample.reader.id, mediaItemId: zoe.id } })
      expect((await userStats.getStatsForYear(sample.reader.id, 2024)).longestAudiobookFinished.id).to.equal(apple.id)
      expect((await userStats.getStatsForYear(sample.reader.id, 2025)).longestAudiobookFinished.id).to.equal(zoe.id)
    })
  })
})
