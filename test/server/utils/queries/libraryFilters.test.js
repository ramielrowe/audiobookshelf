const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../../server/Database')
const authorFilters = require('../../../../server/utils/queries/authorFilters')
const libraryFilters = require('../../../../server/utils/queries/libraryFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSampleBookLibrary, createOtherBookLibrary, day } = require('../../sampleBookLibrary')
const { createSamplePodcastLibrary, createOtherPodcastLibrary } = require('../../samplePodcastLibrary')

describe('libraryFilters', () => {
  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    Database.libraryFilterData = {}
    // "Recent" shelves go back 60 days. This leaves out what was added before day 3.
    sinon.useFakeTimers({ now: day(62.5), toFake: ['Date'] })
  })

  afterEach(async () => {
    sinon.restore()
    Database.libraryFilterData = {}
    await teardownTestDatabase()
  })

  const bookTitles = (items) => items.map((li) => li.media.metadata.title)

  describe('book library', () => {
    /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
    let sample

    beforeEach(async () => {
      sample = await createSampleBookLibrary()
      await createOtherBookLibrary()
    })

    function setPermissions(permissions) {
      sample.reader.permissions = { ...sample.reader.permissions, ...permissions }
    }

    async function setProgress(key, progress) {
      await Database.mediaProgressModel.destroy({ where: { userId: sample.reader.id, mediaItemId: sample.books[key].id } })
      if (progress) await Database.mediaProgressModel.create({ userId: sample.reader.id, mediaItemId: sample.books[key].id, mediaItemType: 'book', currentTime: 0, isFinished: false, ...progress })
    }

    it('lists books in progress, latest first', async () => {
      const { items, count } = await libraryFilters.getMediaItemsInProgress(sample.library, sample.reader, [], 10)
      expect(bookTitles(items)).to.deep.equal(['The Cherry', 'Date Night'])
      expect(count).to.equal(2)
    })

    it('lists finished books, latest first', async () => {
      const { items, count } = await libraryFilters.getMediaFinished(sample.library, sample.reader, [], 10)
      expect(bookTitles(items)).to.deep.equal(['Zoë', 'Apple Pie'])
      expect(count).to.equal(2)
    })

    it('lists recently added books with their size as a number', async () => {
      const { libraryItems, count } = await libraryFilters.getLibraryItemsMostRecentlyAdded(sample.library, sample.reader, [], 10)
      expect(bookTitles(libraryItems)).to.deep.equal(['Zoë', 'The Cherry', 'Elder', 'Apple Pie'])
      expect(count).to.equal(4)
      expect(libraryItems[1].size).to.equal(6000000000)
    })

    it('lists recently added series', async () => {
      const { series, count } = await libraryFilters.getSeriesMostRecentlyAdded(sample.library, sample.reader, [], 10)
      expect(series.map((s) => s.name)).to.deep.equal(['The Saga'])
      expect(bookTitles(series[0].books)).to.deep.equal(['Apple Pie', 'banana split', 'The Cherry'])
      expect(count).to.equal(1)
    })

    it('applies library settings and user permissions to recently added series', async () => {
      const names = async () => (await libraryFilters.getSeriesMostRecentlyAdded(sample.library, sample.reader, [], 10)).series.map((s) => s.name)

      sinon.clock.setSystemTime(day(60))
      expect(await names()).to.deep.equal(['The Saga', 'Evenings'])
      sample.library.settings = { hideSingleBookSeries: true }
      expect(await names()).to.deep.equal(['The Saga'])
      sample.library.settings = {}
      setPermissions({ accessExplicitContent: false, accessAllTags: false, itemTagsSelected: ['adult'] })
      expect(await names()).to.deep.equal(['Evenings'])
      setPermissions({ selectedTagsNotAccessible: true })
      expect(await names()).to.deep.equal(['The Saga'])
      setPermissions({ selectedTagsNotAccessible: false, itemTagsSelected: [] })
      expect(await names()).to.deep.equal([])
    })

    it('lists the newest authors with the number of books the user can see', async () => {
      setPermissions({ accessExplicitContent: false })
      const { authors, count } = await libraryFilters.getNewestAuthors(sample.library, sample.reader, 10)
      expect(authors.map((a) => [a.name, a.numBooks])).to.deep.equal([
        ['Zoé Zola', 1],
        ['Jane Adams', 1]
      ])
      expect(count).to.equal(2)
    })

    it('counts books per author', async () => {
      const authors = await authorFilters.getAuthorsWithCount(sample.library.id, 10)
      expect(authors[0]).to.deep.equal({ id: sample.authors['Jane Adams'].id, name: 'Jane Adams', count: 2 })
      expect(authors.slice(1).map((a) => a.name)).to.have.members(['bob Baker', 'Carl Cole', 'Zoé Zola'])
      expect(await authorFilters.getAuthorsTotalCount(sample.library.id)).to.equal(4)
    })

    describe('continue series', () => {
      const query = async () => {
        const { libraryItems, count } = await libraryFilters.getLibraryItemsContinueSeries(sample.library, sample.reader, [], 10)
        return { count, titles: bookTitles(libraryItems), series: libraryItems.map((li) => li.media.metadata.series) }
      }

      it('leaves out a series with a book in progress', async () => {
        expect((await query()).titles).to.deep.equal([])
      })

      it('offers the first unfinished book of a started series', async () => {
        await setProgress('cherry', null)
        const { count, titles, series } = await query()
        expect(titles).to.deep.equal(['banana split'])
        expect(count).to.equal(1)
        expect(series[0]).to.deep.equal({ id: sample.series['The Saga'].id, name: 'The Saga', sequence: '2' })
      })

      it('ignores opened books with no progress and puts books without a sequence last', async () => {
        await setProgress('cherry', { currentTime: 0 })
        await Database.bookSeriesModel.create({ bookId: sample.books.elder.id, seriesId: sample.series['The Saga'].id, sequence: null })
        expect((await query()).titles).to.deep.equal(['banana split'])
      })

      it("ignores other users' progress", async () => {
        await setProgress('cherry', null)
        await setProgress('apple', null)
        expect((await query()).titles).to.deep.equal([])
      })

      it('orders series by latest progress', async () => {
        await setProgress('cherry', null)
        await setProgress('date', { isFinished: true })
        await Database.bookSeriesModel.create({ bookId: sample.books.elder.id, seriesId: sample.series['Evenings'].id, sequence: '3' })
        expect((await query()).titles).to.deep.equal(['Elder', 'banana split'])
      })

      it('offers only later books when the library setting is on', async () => {
        sample.library.settings = { onlyShowLaterBooksInContinueSeries: true }
        await setProgress('cherry', null)
        await setProgress('apple', null)
        await setProgress('banana', { isFinished: true })
        expect((await query()).titles).to.deep.equal(['The Cherry'])
        sample.library.settings = {}
        expect((await query()).titles).to.deep.equal(['Apple Pie'])
      })

      it('offers nothing after the last book when only later books are shown', async () => {
        sample.library.settings = { onlyShowLaterBooksInContinueSeries: true }
        await setProgress('apple', null)
        await setProgress('cherry', { isFinished: true })
        expect(await query()).to.deep.include({ count: 0, titles: [] })
      })

      it('compares sequences as text to find the last finished book', async () => {
        // FIXME: 10 is the last one, but "2" is greater than "10" as text, so an earlier book would be offered
        sample.library.settings = { onlyShowLaterBooksInContinueSeries: true }
        await setProgress('apple', null)
        await setProgress('banana', { isFinished: true })
        await setProgress('cherry', { isFinished: true })
        await Database.bookSeriesModel.create({ bookId: sample.books.elder.id, seriesId: sample.series['The Saga'].id, sequence: '5' })
        expect((await query()).titles).to.deep.equal(['Elder'])
      })

      it('leaves out books the user cannot access', async () => {
        await setProgress('cherry', null)
        setPermissions({ accessAllTags: false, itemTagsSelected: ['classic'] })
        expect((await query()).titles).to.deep.equal([])
      })

      it('respects series the user has hidden', async () => {
        await setProgress('cherry', null)
        sample.reader.extraData = { seriesHideFromContinueListening: [sample.series['The Saga'].id] }
        expect(await query()).to.deep.include({ count: 0, titles: [] })
      })
    })

    describe('discover', () => {
      const query = async () => {
        const { libraryItems, count } = await libraryFilters.getLibraryItemsToDiscover(sample.library, sample.reader, [], 10)
        return { count, titles: bookTitles(libraryItems) }
      }

      it('offers unstarted books and the first book of unstarted series', async () => {
        await setProgress('apple', null)
        await setProgress('cherry', null)
        await setProgress('zoe', null)
        await Database.bookSeriesModel.create({ bookId: sample.books.zoe.id, seriesId: sample.series['The Saga'].id, sequence: null })
        const { count, titles } = await query()
        expect(titles).to.have.members(['Apple Pie', 'Date Night', 'Elder'])
        expect(count).to.equal(3)
      })

      it('leaves out series the user has started', async () => {
        await setProgress('apple', null)
        const { count, titles } = await query()
        expect(titles).to.have.members(['Date Night', 'Elder'])
        expect(count).to.equal(2)
      })

      it('applies user permissions', async () => {
        setPermissions({ accessAllTags: false, itemTagsSelected: ['adult'] })
        expect((await query()).titles).to.deep.equal(['Date Night'])
      })
    })

    it('collects the values offered as filters', async () => {
      const data = await libraryFilters.getFilterData('book', sample.library.id)
      expect(data).to.deep.include({
        genres: ['Cooking', 'Humor'],
        tags: ['adult', 'classic', 'fruit'],
        narrators: ['Nora Reed', 'Omar Day'],
        languages: ['English', 'French'],
        publishers: ['Orchard'],
        publishedDecades: ['1980', '1990', '2000', '2010'],
        bookCount: 6,
        authorCount: 4,
        seriesCount: 2,
        numIssues: 1
      })
      expect(data.authors.map((a) => a.name)).to.deep.equal(['bob Baker', 'Carl Cole', 'Jane Adams', 'Zoé Zola'])
      expect(data.series.map((s) => s.name)).to.deep.equal(['Evenings', 'The Saga'])
    })

    it('reloads filter values after a book is deleted', async () => {
      await libraryFilters.getFilterData('book', sample.library.id)
      sinon.clock.tick(31 * 60 * 1000)
      await sample.libraryItems.date.destroy()
      await sample.books.date.destroy()
      expect(await libraryFilters.getFilterData('book', sample.library.id)).to.include({ bookCount: 5 })
    })

    it('reloads filter values after 30 minutes only if something changed', async () => {
      const data = await libraryFilters.getFilterData('book', sample.library.id)
      sinon.clock.tick(31 * 60 * 1000)
      expect(await libraryFilters.getFilterData('book', sample.library.id)).to.equal(data)
      sinon.clock.tick(31 * 60 * 1000)
      await sample.books.date.update({ genres: ['Romance'] })
      await sample.libraryItems.date.changed('updatedAt', true)
      await sample.libraryItems.date.save()
      expect((await libraryFilters.getFilterData('book', sample.library.id)).genres).to.deep.equal(['Cooking', 'Humor', 'Romance'])
    })
  })

  describe('podcast library', () => {
    /** @type {Awaited<ReturnType<typeof createSamplePodcastLibrary>>} */
    let sample

    beforeEach(async () => {
      sample = await createSamplePodcastLibrary()
      await createOtherPodcastLibrary()
    })

    const episodeTitles = (items) => items.map((li) => li.recentEpisode.title)

    it('lists episodes in progress and finished', async () => {
      const inProgress = await libraryFilters.getMediaItemsInProgress(sample.library, sample.listener, [], 10)
      expect(episodeTitles(inProgress.items)).to.deep.equal(['Second Helping', 'pilot light'])
      expect(inProgress.count).to.equal(2)
      const finished = await libraryFilters.getMediaFinished(sample.library, sample.listener, [], 10)
      expect(episodeTitles(finished.items)).to.deep.equal(['Pilot'])
    })

    it('lists recently added podcasts and episodes', async () => {
      const podcasts = await libraryFilters.getLibraryItemsMostRecentlyAdded(sample.library, sample.listener, [], 10)
      expect(bookTitles(podcasts.libraryItems)).to.deep.equal(['Alpha Cast'])
      sinon.clock.setSystemTime(day(70.5))
      const episodes = await libraryFilters.getNewestPodcastEpisodes(sample.library, sample.listener, 10)
      expect(episodeTitles(episodes.libraryItems)).to.deep.equal(['Second Helping', 'pilot light'])
    })

    it('collects the values offered as filters', async () => {
      const data = await libraryFilters.getFilterData('podcast', sample.library.id)
      expect(data).to.deep.include({ genres: ['Comedy', 'News'], tags: ['adult', 'daily', 'news'], languages: ['English', 'French'], podcastCount: 3 })
    })
  })
})
