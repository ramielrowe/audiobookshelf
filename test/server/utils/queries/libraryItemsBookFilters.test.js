const { expect } = require('chai')

const Database = require('../../../../server/Database')
const libraryItemsBookFilters = require('../../../../server/utils/queries/libraryItemsBookFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSampleBookLibrary } = require('../../sampleBookLibrary')

describe('libraryItemsBookFilters.getFilteredLibraryItems', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    libraryItemsBookFilters.clearCountCache('test')
    sample = await createSampleBookLibrary()
  })

  afterEach(teardownTestDatabase)

  async function query({ user = sample.reader, filter = null, value = null, sort = 'media.metadata.title', desc = false, collapse = false, include = [], limit = 20, offset = 0 } = {}) {
    const { libraryItems, count } = await libraryItemsBookFilters.getFilteredLibraryItems(sample.library.id, user, filter, value, sort, desc, collapse, include, limit, offset)
    return { libraryItems, count, titles: libraryItems.map((li) => li.media.title) }
  }

  function setPermissions(permissions) {
    sample.reader.permissions = { ...sample.reader.permissions, ...permissions }
  }

  describe('sort', () => {
    const ascending = {
      'media.metadata.title': ['Apple Pie', 'banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë'],
      addedAt: ['banana split', 'Date Night', 'Apple Pie', 'Elder', 'The Cherry', 'Zoë'],
      size: ['Date Night', 'Elder', 'banana split', 'Zoë', 'Apple Pie', 'The Cherry'],
      birthtimeMs: ['The Cherry', 'Apple Pie', 'banana split', 'Zoë', 'Elder', 'Date Night'],
      mtimeMs: ['Zoë', 'The Cherry', 'Elder', 'Apple Pie', 'Date Night', 'banana split']
    }
    for (const [sort, titles] of Object.entries(ascending)) {
      it(`orders by ${sort}`, async () => {
        expect((await query({ sort })).titles).to.deep.equal(titles)
        expect((await query({ sort, desc: true })).titles).to.deep.equal([...titles].reverse())
      })
    }

    it('orders by title without its prefix when the server ignores prefixes', async () => {
      global.ServerSettings.sortingIgnorePrefix = true
      expect((await query()).titles).to.deep.equal(['Apple Pie', 'banana split', 'The Cherry', 'Date Night', 'Elder', 'Zoë'])
    })

    it('orders by author last name, then title', async () => {
      // Without the second order, books of one author come in the order they were created
      await sample.libraryItems.apple.update({ title: 'Zebra Pie' })
      expect((await query({ sort: 'media.metadata.authorNameLF' })).titles.slice(1, 3)).to.deep.equal(['The Cherry', 'Apple Pie'])
      await sample.libraryItems.apple.update({ title: 'Apple Pie' })

      const { titles } = await query({ sort: 'media.metadata.authorNameLF' })
      expect(titles.filter((title) => title !== 'Elder')).to.deep.equal(['Apple Pie', 'The Cherry', 'banana split', 'Date Night', 'Zoë'])
    })

    it('orders by author first name ignoring case, then title', async () => {
      const { titles } = await query({ sort: 'media.metadata.authorName' })
      expect(titles.filter((title) => title !== 'Elder')).to.deep.equal(['banana split', 'Date Night', 'Apple Pie', 'The Cherry', 'Zoë'])
    })

    it('puts books without an author first ascending and last descending', async () => {
      for (const sort of ['media.metadata.authorName', 'media.metadata.authorNameLF']) {
        expect((await query({ sort })).titles[0]).to.equal('Elder')
        expect((await query({ sort, desc: true })).titles.at(-1)).to.equal('Elder')
      }
    })

    it('orders by published year, treating a missing year as lowest and a non-numeric year as zero', async () => {
      const titles = ['Date Night', 'The Cherry', 'Elder', 'banana split', 'Apple Pie', 'Zoë']
      expect((await query({ sort: 'media.metadata.publishedYear' })).titles).to.deep.equal(titles)
      expect((await query({ sort: 'media.metadata.publishedYear', desc: true })).titles).to.deep.equal([...titles].reverse())
    })

    it('orders by duration', async () => {
      const { libraryItems, titles } = await query({ sort: 'media.duration' })
      expect(libraryItems.map((li) => li.media.duration)).to.deep.equal([0, 50, 100, 200, 200, 300])
      expect(titles.slice(3, 5)).to.have.members(['banana split', 'Zoë'])
    })

    // SQLite keeps the order of tied rows the same between queries, although the query does not ask for it
    it('pages through tied values without repeating or skipping books', async () => {
      const titles = []
      for (let offset = 0; offset < 6; offset++) {
        titles.push(...(await query({ sort: 'media.duration', limit: 1, offset })).titles)
      }
      expect(new Set(titles).size).to.equal(6)
    })

    it("orders by the user's own progress with unstarted books last", async () => {
      const expected = {
        progress: ['Apple Pie', 'Date Night', 'Zoë', 'The Cherry'],
        'progress.createdAt': ['Apple Pie', 'Date Night', 'Zoë', 'The Cherry'],
        'progress.finishedAt': ['Zoë', 'Apple Pie']
      }
      for (const [sort, started] of Object.entries(expected)) {
        const ascending = (await query({ sort })).titles
        const descending = (await query({ sort, desc: true })).titles
        expect(ascending.slice(0, started.length), sort).to.deep.equal(started)
        expect(descending.slice(0, started.length), `${sort} desc`).to.deep.equal([...started].reverse())
        expect(ascending).to.have.length(6)
      }
    })

    it('orders by the last change of progress and not by its creation', async () => {
      await Database.sequelize.query(`UPDATE "mediaProgresses" SET "updatedAt" = '2024-03-01 00:00:00.000 +00:00' WHERE id = '${sample.progress.apple.id}'`)
      expect((await query({ sort: 'progress' })).titles.slice(0, 4)).to.deep.equal(['Date Night', 'Zoë', 'The Cherry', 'Apple Pie'])
    })

    it('returns every book when the order is random', async () => {
      expect((await query({ sort: 'random' })).titles).to.have.members(ascending['media.metadata.title'])
    })
  })

  describe('filter', () => {
    // prettier-ignore
    const cases = [
      ['genres', 'Cooking', ['Apple Pie', 'banana split']],
      ['genres', 'cooking', []],
      ['tags', 'fruit', ['Apple Pie', 'banana split', 'The Cherry']],
      ['narrators', 'Omar Day', ['banana split']],
      ['publishers', 'Orchard', ['Apple Pie', 'banana split']],
      ['languages', 'French', ['The Cherry']],
      ['tracks', 'none', ['Date Night']],
      ['tracks', 'single', ['Apple Pie', 'Elder', 'The Cherry', 'Zoë']],
      ['tracks', 'multi', ['banana split']],
      ['ebooks', 'ebook', ['Date Night']],
      ['ebooks', 'no-ebook', ['Apple Pie', 'banana split', 'Elder', 'The Cherry', 'Zoë']],
      ['ebooks', 'supplementary', ['Zoë']],
      ['ebooks', 'no-supplementary', ['Apple Pie', 'banana split', 'Date Night', 'Elder', 'The Cherry']],
      ['abridged', null, ['Zoë']],
      ['explicit', null, ['The Cherry']],
      ['issues', null, ['Elder']],
      ['publishedDecades', '1990', ['banana split']],
      ['publishedDecades', '2000', ['Apple Pie']],
      ['missing', 'authors', ['Elder']],
      ['missing', 'series', ['Elder', 'Zoë']],
      ['missing', 'cover', ['banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'description', ['banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'publishedYear', ['Date Night']],
      ['missing', 'subtitle', ['Apple Pie', 'banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'asin', ['Apple Pie', 'banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'isbn', ['Apple Pie', 'banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'publisher', ['Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'language', ['Date Night', 'Elder', 'Zoë']],
      ['missing', 'narrators', ['Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'tags', ['Elder', 'Zoë']],
      ['missing', 'genres', ['Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['missing', 'chapters', ['banana split', 'Date Night', 'Elder', 'The Cherry', 'Zoë']],
      ['series', 'no-series', ['Elder', 'Zoë']],
      ['progress', 'finished', ['Apple Pie', 'Zoë']],
      ['progress', 'not-finished', ['banana split', 'Date Night', 'Elder', 'The Cherry']],
      ['progress', 'in-progress', ['Date Night', 'The Cherry']],
      ['progress', 'audio-in-progress', ['The Cherry']],
      ['progress', 'ebook-in-progress', ['Date Night']],
      ['progress', 'ebook-finished', []]
    ]
    for (const [filter, value, titles] of cases) {
      it(`matches ${filter}${value ? ` "${value}"` : ''}`, async () => {
        const result = await query({ filter, value })
        expect(result.titles).to.deep.equal(titles)
        expect(result.count).to.equal(titles.length)

        // Collapsing series uses other queries, but must find the same books
        // FIXME: it hides a book in a series whose first book does not match this filter
        if (value === 'audio-in-progress') return
        const { libraryItems } = await query({ filter, value, collapse: true })
        const ids = libraryItems.flatMap((li) => li.collapsedSeries?.libraryItemIds ?? li.id)
        expect(ids).to.have.members(result.libraryItems.map((li) => li.id))
      })
    }

    it('does not match books that have the values', async () => {
      await sample.books.apple.update({ subtitle: 'A', asin: 'B', isbn: 'C' })
      for (const value of ['subtitle', 'asin', 'isbn']) expect((await query({ filter: 'missing', value })).titles, value).to.not.include('Apple Pie')
    })

    it('matches invalid items as well as missing ones', async () => {
      await sample.libraryItems.zoe.update({ isInvalid: true })
      expect((await query({ filter: 'issues' })).titles).to.deep.equal(['Elder', 'Zoë'])
    })

    it('matches a finished ebook', async () => {
      await Database.mediaProgressModel.update({ isFinished: true }, { where: { mediaItemId: sample.books.date.id } })
      expect((await query({ filter: 'progress', value: 'ebook-finished' })).titles).to.deep.equal(['Date Night'])
    })

    it('counts a book with only ebook progress as not started', async () => {
      expect((await query({ filter: 'progress', value: 'not-started' })).titles).to.deep.equal(['banana split', 'Date Night', 'Elder'])
    })

    it('reads the leading number of a published year when matching a decade', async () => {
      await sample.books.elder.update({ publishedYear: '1999 (reissue)' })
      expect((await query({ filter: 'publishedDecades', value: '1990' })).titles).to.deep.equal(['banana split', 'Elder'])
    })

    it('matches an author', async () => {
      const { titles, count } = await query({ filter: 'authors', value: sample.authors['Jane Adams'].id })
      expect(titles).to.deep.equal(['Apple Pie', 'The Cherry'])
      expect(count).to.equal(2)
    })

    it('counts every match but returns one page', async () => {
      const { titles, count } = await query({ limit: 2, offset: 2 })
      expect(titles).to.deep.equal(['Date Night', 'Elder'])
      expect(count).to.equal(6)
      expect(count).to.be.a('number')
    })
  })

  describe('series', () => {
    it('orders a series by numeric sequence', async () => {
      const value = sample.series['The Saga'].id
      const { libraryItems, titles } = await query({ filter: 'series', value, sort: 'sequence' })
      expect(titles).to.deep.equal(['Apple Pie', 'banana split', 'The Cherry'])
      expect(libraryItems[2].series).to.deep.equal({ id: value, name: 'The Saga', sequence: '10' })
      expect((await query({ filter: 'series', value, sort: 'sequence', desc: true })).titles).to.deep.equal(['The Cherry', 'banana split', 'Apple Pie'])
    })

    it('reads the leading number of a sequence and treats a missing one as highest', async () => {
      const value = sample.series['Evenings'].id
      await Database.bookSeriesModel.bulkCreate([
        { bookId: sample.books.apple.id, seriesId: value, sequence: '3' },
        { bookId: sample.books.banana.id, seriesId: value, sequence: '2' },
        { bookId: sample.books.elder.id, seriesId: value, sequence: null }
      ])
      expect((await query({ filter: 'series', value, sort: 'sequence' })).titles).to.deep.equal(['banana split', 'Date Night', 'Apple Pie', 'Elder'])
      expect((await query({ filter: 'series', value, sort: 'sequence', desc: true })).titles).to.deep.equal(['Elder', 'Apple Pie', 'Date Night', 'banana split'])
    })

    it('sorts books without a series by sequence without failing', async () => {
      const { titles } = await query({ filter: 'series', value: 'no-series', sort: 'sequence' })
      expect(titles).to.have.members(['Elder', 'Zoë'])
    })

    it('breaks ties by sequence when a series is sorted by something else', async () => {
      const value = sample.series['The Saga'].id
      await Database.bookModel.update({ duration: 1 }, { where: {} })
      expect((await query({ filter: 'series', value, sort: 'media.duration' })).titles).to.deep.equal(['Apple Pie', 'banana split', 'The Cherry'])
    })

    it('collapses each series into its first book and sorts it by series name', async () => {
      const { libraryItems, titles, count } = await query({ collapse: true })
      expect(titles).to.deep.equal(['Elder', 'Date Night', 'Apple Pie', 'Zoë'])
      expect(count).to.equal(4)

      const saga = libraryItems[2].collapsedSeries
      expect(saga).to.include({ name: 'The Saga', nameIgnorePrefix: 'Saga, The', sequence: '1', numBooks: 3 })
      expect(saga.libraryItemIds).to.deep.equal([sample.libraryItems.apple.id, sample.libraryItems.banana.id, sample.libraryItems.cherry.id])
    })

    it('ignores case when sorting collapsed series', async () => {
      await sample.series['Evenings'].update({ name: 'evenings' })
      expect((await query({ collapse: true })).titles).to.deep.equal(['Elder', 'Date Night', 'Apple Pie', 'Zoë'])
    })

    it('collapses series by name without its prefix when the server ignores prefixes', async () => {
      global.ServerSettings.sortingIgnorePrefix = true
      expect((await query({ collapse: true })).titles).to.deep.equal(['Elder', 'Date Night', 'Apple Pie', 'Zoë'])

      await sample.series['The Saga'].update({ name: 'The Apples', nameIgnorePrefix: 'Apples, The' })
      expect((await query({ collapse: true })).titles).to.deep.equal(['Apple Pie', 'Elder', 'Date Night', 'Zoë'])
      global.ServerSettings.sortingIgnorePrefix = false
      expect((await query({ collapse: true })).titles).to.deep.equal(['Elder', 'Date Night', 'Apple Pie', 'Zoë'])
    })

    it('collapses a filter that matches no series', async () => {
      expect((await query({ filter: 'abridged', collapse: true })).titles).to.deep.equal(['Zoë'])
    })

    it('collapses only the books that match a progress filter', async () => {
      expect((await query({ filter: 'progress', value: 'in-progress', collapse: true })).titles).to.deep.equal(['Date Night', 'The Cherry'])
    })
  })

  describe('user permissions', () => {
    it('hides explicit books', async () => {
      setPermissions({ accessExplicitContent: false })
      const { titles, count } = await query()
      expect(titles).to.deep.equal(['Apple Pie', 'banana split', 'Date Night', 'Elder', 'Zoë'])
      expect(count).to.equal(5)
    })

    it('shows only books with an allowed tag', async () => {
      setPermissions({ accessAllTags: false, itemTagsSelected: ['classic', 'adult'] })
      expect((await query()).titles).to.deep.equal(['Apple Pie', 'Date Night', 'The Cherry'])
    })

    it('hides books with a blocked tag', async () => {
      setPermissions({ accessAllTags: false, selectedTagsNotAccessible: true, itemTagsSelected: ['adult'] })
      expect((await query()).titles).to.deep.equal(['Apple Pie', 'banana split', 'Elder', 'Zoë'])
    })

    it('shows everything when no tag is blocked', async () => {
      setPermissions({ accessAllTags: false, selectedTagsNotAccessible: true, itemTagsSelected: [] })
      expect((await query()).titles).to.have.length(6)
    })

    it('shows nothing when no tag is allowed', async () => {
      setPermissions({ accessAllTags: false, itemTagsSelected: [] })
      expect((await query()).titles).to.deep.equal([])
    })

    it('combines permissions with a filter', async () => {
      setPermissions({ accessExplicitContent: false, accessAllTags: false, itemTagsSelected: ['fruit'] })
      expect((await query({ filter: 'tags', value: 'fruit' })).titles).to.deep.equal(['Apple Pie', 'banana split'])
    })
  })
})
