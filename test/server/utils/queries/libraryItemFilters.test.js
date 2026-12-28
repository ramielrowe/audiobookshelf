const { expect } = require('chai')

const Database = require('../../../../server/Database')
const libraryItemFilters = require('../../../../server/utils/queries/libraryItemFilters')
const libraryItemsBookFilters = require('../../../../server/utils/queries/libraryItemsBookFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSampleBookLibrary, createOtherBookLibrary } = require('../../sampleBookLibrary')
const { createSamplePodcastLibrary, createOtherPodcastLibrary } = require('../../samplePodcastLibrary')

describe('libraryItemFilters', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let books
  /** @type {Awaited<ReturnType<typeof createSamplePodcastLibrary>>} */
  let podcasts

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    books = await createSampleBookLibrary()
    podcasts = await createSamplePodcastLibrary()
  })

  afterEach(async () => {
    Database.supportsUnaccent = false
    await teardownTestDatabase()
  })

  const itemTitles = (matches) => matches.map((match) => match.libraryItem.media.metadata.title)

  describe('search books', () => {
    beforeEach(createOtherBookLibrary)

    const search = (query, limit = 10) => libraryItemFilters.search(books.reader, books.library, query, limit)

    it('matches part of a title or subtitle, ignoring case', async () => {
      await books.books.elder.update({ subtitle: 'A pIe story' })
      expect(itemTitles((await search('PIE')).book)).to.have.members(['Apple Pie', 'Elder'])
    })

    it('matches part of an asin or isbn', async () => {
      await books.books.apple.update({ asin: 'B00ABC' })
      await books.books.date.update({ isbn: '97800ABC' })
      expect(itemTitles((await search('00abc')).book)).to.have.members(['Apple Pie', 'Date Night'])
    })

    it('counts matching narrators, tags and genres', async () => {
      expect((await search('nora')).narrators).to.deep.equal([{ name: 'Nora Reed', numBooks: 2 }])
      expect((await search('FRUIT')).tags).to.deep.equal([{ name: 'fruit', numItems: 3 }])
      expect((await search('o')).genres).to.deep.equal([
        { name: 'Cooking', numItems: 2 },
        { name: 'Humor', numItems: 1 }
      ])
    })

    it('orders matching tags and genres by number of books', async () => {
      await books.books.elder.update({ genres: ['Humor'] })
      await books.books.zoe.update({ genres: ['Humor'] })
      expect((await search('i')).tags.map((tag) => tag.name)).to.deep.equal(['fruit', 'classic'])
      expect((await search('o')).genres.map((genre) => genre.name)).to.deep.equal(['Humor', 'Cooking'])
    })

    it('matches series with their books', async () => {
      const { series } = await search('saga')
      expect(series.map((match) => match.series.name)).to.deep.equal(['The Saga'])
      expect(series[0].books.map((li) => li.media.metadata.title)).to.have.members(['Apple Pie', 'banana split', 'The Cherry'])
    })

    it('matches authors with their number of books', async () => {
      const { authors } = await search('JANE')
      expect(authors.map((author) => [author.name, author.numBooks])).to.deep.equal([['Jane Adams', 2]])
    })

    it('treats quotes in the query as text', async () => {
      await books.books.elder.update({ title: `The Elder's "Tale"` })
      expect(itemTitles((await search(`elder's "t`)).book)).to.deep.equal([`The Elder's "Tale"`])
    })

    it('hides books the user cannot access', async () => {
      books.reader.permissions = { ...books.reader.permissions, accessExplicitContent: false }
      const { book, series } = await search('a')
      expect(itemTitles(book)).to.have.members(['Apple Pie', 'banana split', 'Date Night'])
      expect(series.find((match) => match.series.name === 'The Saga').books).to.have.length(2)
    })

    it('hides series without books the user can access', async () => {
      await books.books.date.update({ explicit: true })
      expect((await search('evenings')).series).to.have.length(1)
      books.reader.permissions = { ...books.reader.permissions, accessExplicitContent: false }
      expect((await search('evenings')).series).to.deep.equal([])
    })

    it('limits the matches of each kind', async () => {
      const { book, tags } = await search('a', 1)
      expect(book).to.have.length(1)
      expect(tags).to.have.length(1)
    })

    it('ignores accents in the library unless the query has accents', async function () {
      // Only SQLite needs the extension
      if (Database.sequelize.getDialect() === 'sqlite') {
        if (!process.env.NUSQLITE3_PATH) return this.skip()
        await Database.loadExtension(process.env.NUSQLITE3_PATH)
        Database.supportsUnaccent = true
      }

      expect(itemTitles((await search('zoe')).book)).to.deep.equal(['Zoë'])
      expect((await search('zoe')).authors.map((author) => author.name)).to.deep.equal(['Zoé Zola'])
      expect(itemTitles((await search('ZOË')).book)).to.deep.equal(['Zoë'])
      expect((await search('Zoë')).authors).to.deep.equal([])

      await books.books.zoe.update({ title: 'Nesbø Łódź' })
      expect(itemTitles((await search('nesbo lodz')).book)).to.deep.equal(['Nesbø Łódź'])
    })
  })

  describe('search podcasts', () => {
    beforeEach(createOtherPodcastLibrary)

    const search = (query) => libraryItemFilters.search(podcasts.listener, podcasts.library, query, 10)

    it('matches title, author and iTunes ids', async () => {
      expect(itemTitles((await search('BETA')).podcast)).to.deep.equal(['beta talk'])
      expect(itemTitles((await search('host')).podcast)).to.have.members(['Alpha Cast', 'beta talk'])
      expect(itemTitles((await search('222')).podcast)).to.deep.equal(['beta talk'])
      expect(itemTitles((await search('900')).podcast)).to.deep.equal(['Alpha Cast'])
    })

    it('matches episode titles, tags and genres', async () => {
      const { episodes, tags, genres } = await search('p')
      expect(episodes.map((match) => match.libraryItem.recentEpisode.title)).to.have.members(['Pilot', 'pilot light', 'Second Helping'])
      expect(tags).to.deep.equal([])
      expect(genres).to.deep.equal([])
      expect((await search('NEWS')).tags).to.deep.equal([{ name: 'news', numItems: 1 }])
      expect((await search('news')).genres).to.deep.equal([{ name: 'News', numItems: 2 }])
    })

    it('orders matching tags and genres by number of podcasts', async () => {
      await podcasts.podcasts.show.update({ tags: ['daily'] })
      const { tags, genres } = await search('d')
      expect(tags.map((tag) => tag.name)).to.deep.equal(['daily', 'adult'])
      expect(genres.map((genre) => genre.name)).to.deep.equal(['Comedy'])
      expect((await search('e')).genres.map((genre) => genre.name)).to.deep.equal(['News', 'Comedy'])
    })

    it('hides podcasts and episodes the user cannot access', async () => {
      podcasts.listener.permissions = { ...podcasts.listener.permissions, accessAllTags: false, itemTagsSelected: ['news'] }
      const { podcast, episodes } = await search('t')
      expect(itemTitles(podcast)).to.deep.equal(['Alpha Cast'])
      expect(episodes.map((match) => match.libraryItem.recentEpisode.title)).to.deep.equal(['Pilot'])
    })
  })

  describe('items by value', () => {
    const titles = (libraryItems) => libraryItems.map((li) => li.media.title)

    it('finds books and podcasts with any of the tags', async () => {
      expect(titles(await libraryItemFilters.getAllLibraryItemsWithTags(['adult', 'classic']))).to.have.members(['Apple Pie', 'The Cherry', 'Date Night', 'beta talk'])
    })

    it('finds books and podcasts with any of the genres', async () => {
      expect(titles(await libraryItemFilters.getAllLibraryItemsWithGenres(['Humor', 'Comedy']))).to.have.members(['banana split', 'beta talk'])
    })

    it('finds books with any of the narrators in one library', async () => {
      expect(titles(await libraryItemFilters.getAllLibraryItemsWithNarrators(['Omar Day'], books.library.id))).to.deep.equal(['banana split'])
      expect(await libraryItemFilters.getAllLibraryItemsWithNarrators(['Omar Day'], podcasts.library.id)).to.deep.equal([])
    })

    it('finds the items of a series and of a collection', async () => {
      const { apple, elder } = books.libraryItems
      expect(titles(await libraryItemsBookFilters.getLibraryItemsForSeries(books.series['Evenings'], books.reader))).to.deep.equal(['Date Night'])
      expect(titles(await libraryItemsBookFilters.getLibraryItemsForCollection({ books: [apple.id, elder.id] }))).to.have.members(['Apple Pie', 'Elder'])
    })
  })

  describe('library stats', () => {
    beforeEach(createOtherBookLibrary)

    it('lists the largest items with their size as a number', async () => {
      expect(await libraryItemFilters.getLargestItems(books.library.id, 2)).to.deep.equal([
        { id: books.libraryItems.cherry.id, title: 'The Cherry', size: 6000000000 },
        { id: books.libraryItems.apple.id, title: 'Apple Pie', size: 5000000000 }
      ])
    })

    it('lists the longest books', async () => {
      expect(await libraryItemsBookFilters.getLongestBooks(books.library.id, 1)).to.deep.equal([{ id: books.libraryItems.cherry.id, title: 'The Cherry', duration: 300 }])
    })

    it('totals size, duration, audio files and books as numbers', async () => {
      expect(await libraryItemsBookFilters.getBookLibraryStats(books.library.id)).to.deep.equal({
        totalSize: 11000001000,
        totalDuration: 850,
        numAudioFiles: 6,
        totalItems: 6
      })
    })

    it('counts books per genre', async () => {
      expect(await libraryItemsBookFilters.getGenresWithCount(books.library.id)).to.deep.equal([
        { genre: 'Cooking', count: 2 },
        { genre: 'Humor', count: 1 }
      ])
    })
  })
})
