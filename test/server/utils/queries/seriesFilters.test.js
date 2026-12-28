const { expect } = require('chai')

const Database = require('../../../../server/Database')
const seriesFilters = require('../../../../server/utils/queries/seriesFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSampleBookLibrary, createOtherBookLibrary, day } = require('../../sampleBookLibrary')

describe('seriesFilters.getFilteredSeries', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
    // A finished series, named to sort first only when case is ignored
    const createdAt = day(6)
    const apricot = await Database.seriesModel.create({ name: 'apricot', nameIgnorePrefix: 'apricot', libraryId: sample.library.id, createdAt, updatedAt: createdAt }, { silent: true })
    await Database.bookSeriesModel.create({ bookId: sample.books.zoe.id, seriesId: apricot.id, sequence: null })
    // The book that was changed last is not the one that was added last
    await Database.sequelize.query(`UPDATE books SET "updatedAt" = '2024-03-01 00:00:00.000 +00:00' WHERE id = '${sample.books.date.id}'`)
    await createOtherBookLibrary()
  })

  afterEach(teardownTestDatabase)

  const encode = (value) => encodeURIComponent(Buffer.from(value).toString('base64'))

  async function query({ filter = null, sort = 'name', desc = false, limit = 20, offset = 0 } = {}) {
    const { series, count } = await seriesFilters.getFilteredSeries(sample.library, sample.reader, filter, sort, desc, [], limit, offset)
    return { series, count, names: series.map((s) => s.name) }
  }

  const ascending = {
    name: ['apricot', 'Evenings', 'The Saga'],
    addedAt: ['Evenings', 'The Saga', 'apricot'],
    totalDuration: ['Evenings', 'apricot', 'The Saga'],
    lastBookAdded: ['Evenings', 'The Saga', 'apricot'],
    lastBookUpdated: ['The Saga', 'apricot', 'Evenings']
  }
  for (const [sort, names] of Object.entries(ascending)) {
    it(`orders by ${sort}`, async () => {
      expect((await query({ sort })).names).to.deep.equal(names)
      expect((await query({ sort, desc: true })).names).to.deep.equal([...names].reverse())
    })
  }

  it('orders by number of books', async () => {
    expect((await query({ sort: 'numBooks' })).names.at(-1)).to.equal('The Saga')
    expect((await query({ sort: 'numBooks', desc: true })).names[0]).to.equal('The Saga')
  })

  it('orders by name without its prefix when the server ignores prefixes', async () => {
    global.ServerSettings.sortingIgnorePrefix = true
    await sample.series['Evenings'].update({ name: 'Tale', nameIgnorePrefix: 'Tale' })
    expect((await query()).names).to.deep.equal(['apricot', 'The Saga', 'Tale'])
  })

  it('returns every series when the order is random', async () => {
    expect((await query({ sort: 'random' })).names).to.have.members(ascending.name)
  })

  it('lists the books of a series by numeric sequence with a total duration', async () => {
    const { series } = await query({ sort: 'totalDuration', desc: true })
    expect(series[0].books.map((li) => li.media.metadata.title)).to.deep.equal(['Apple Pie', 'banana split', 'The Cherry'])
    expect(series[0].totalDuration).to.equal(600)
  })

  it('counts every match but returns one page', async () => {
    const { names, count } = await query({ limit: 1, offset: 1 })
    expect(names).to.deep.equal(['Evenings'])
    expect(count).to.equal(3)
  })

  // prettier-ignore
  const cases = [
    ['genres', 'Cooking', ['The Saga']],
    ['tags', 'adult', ['Evenings', 'The Saga']],
    ['narrators', 'Omar Day', ['The Saga']],
    ['publishers', 'Orchard', ['The Saga']],
    ['languages', 'French', ['The Saga']],
    ['progress', 'finished', ['apricot']],
    ['progress', 'not-finished', ['Evenings', 'The Saga']],
    // Only looks at audio, so a series with a partly read ebook is both not started and in progress
    ['progress', 'not-started', ['Evenings']],
    ['progress', 'in-progress', ['Evenings', 'The Saga']]
  ]
  for (const [group, value, names] of cases) {
    it(`matches ${group} "${value}"`, async () => {
      const result = await query({ filter: `${group}.${encode(value)}` })
      expect(result.names).to.deep.equal(names)
      expect(result.count).to.equal(names.length)
    })
  }

  it('matches an author', async () => {
    expect((await query({ filter: `authors.${encode(sample.authors['Carl Cole'].id)}` })).names).to.deep.equal(['Evenings'])
  })

  it("ignores other users' progress", async () => {
    const where = { mediaItemId: sample.books.date.id }
    await Database.mediaProgressModel.destroy({ where })
    await Database.mediaProgressModel.create({ ...where, userId: sample.otherUser.id, mediaItemType: 'book', isFinished: true, currentTime: 10 })
    expect((await query({ filter: `progress.${encode('not-started')}` })).names).to.deep.equal(['Evenings'])
    expect((await query({ filter: `progress.${encode('finished')}` })).names).to.deep.equal(['apricot'])
    expect((await query({ filter: `progress.${encode('not-finished')}` })).names).to.deep.equal(['Evenings', 'The Saga'])
  })

  it('tells unread, started and finished series apart', async () => {
    const unread = await Database.seriesModel.create({ name: 'Unread', nameIgnorePrefix: 'Unread', libraryId: sample.library.id })
    await Database.bookSeriesModel.create({ bookId: sample.books.elder.id, seriesId: unread.id })
    const matches = async () => {
      const values = []
      for (const value of ['not-started', 'in-progress', 'not-finished', 'finished']) if ((await query({ filter: `progress.${encode(value)}` })).names.includes('Unread')) values.push(value)
      return values
    }
    const progress = { mediaItemId: sample.books.elder.id, mediaItemType: 'book' }
    expect(await matches()).to.deep.equal(['not-started', 'not-finished'])
    await Database.mediaProgressModel.create({ ...progress, userId: sample.otherUser.id, isFinished: false, currentTime: 10 })
    expect(await matches()).to.deep.equal(['not-started', 'not-finished'])
    // Marked as finished without playing it
    await Database.mediaProgressModel.create({ ...progress, userId: sample.reader.id, isFinished: true, currentTime: 0 })
    expect(await matches()).to.deep.equal(['finished'])
  })

  it('counts a series with a partly played book as started', async () => {
    await Database.mediaProgressModel.update({ isFinished: false }, { where: { mediaItemId: sample.books.zoe.id } })
    expect((await query({ filter: `progress.${encode('not-started')}` })).names).to.deep.equal(['Evenings'])
  })

  it('hides series with only explicit books', async () => {
    await sample.books.date.update({ explicit: true })
    sample.reader.permissions = { ...sample.reader.permissions, accessExplicitContent: false }
    expect((await query()).names).to.deep.equal(['apricot', 'The Saga'])
  })

  it('hides series with one book when the library setting is on', async () => {
    sample.library.settings = { hideSingleBookSeries: true }
    expect((await query()).names).to.deep.equal(['The Saga'])
  })

  it('applies user permissions to the series and to their books', async () => {
    const setPermissions = (permissions) => (sample.reader.permissions = { ...sample.reader.permissions, ...permissions })
    setPermissions({ accessExplicitContent: false, accessAllTags: false, itemTagsSelected: ['fruit'] })
    const { series, names } = await query()
    expect(names).to.deep.equal(['The Saga'])
    expect(series[0].books.map((li) => li.media.metadata.title)).to.deep.equal(['Apple Pie', 'banana split'])

    setPermissions({ accessExplicitContent: true, selectedTagsNotAccessible: true })
    expect((await query()).names).to.deep.equal(['apricot', 'Evenings'])
    setPermissions({ selectedTagsNotAccessible: false, itemTagsSelected: [] })
    expect((await query()).names).to.deep.equal([])
  })
})
