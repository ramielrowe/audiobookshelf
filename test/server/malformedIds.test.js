const { expect } = require('chai')
const { Op } = require('sequelize')

const Database = require('../../server/Database')
const seriesFilters = require('../../server/utils/queries/seriesFilters')
const libraryFilters = require('../../server/utils/queries/libraryFilters')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')
const { createSampleBookLibrary } = require('./sampleBookLibrary')

// Ids come from requests, so any text can arrive. It must match nothing, rather than raise an error on Postgres
describe('malformed ids', () => {
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
  })
  afterEach(teardownTestDatabase)

  const malformedIds = ['not-a-uuid', '', 'li_abc123', "'; --", '3f2b8c1e-9a4d-4e7b-8c21', 12]
  for (const id of malformedIds) {
    it(`finds nothing for ${JSON.stringify(id)}`, async () => {
      expect(await Database.bookModel.findByPk(id)).to.equal(null)
      expect(await Database.libraryItemModel.getExpandedById(id)).to.equal(null)
      expect(await Database.libraryItemModel.count({ where: { mediaId: id } })).to.equal(0)
      expect(await Database.bookModel.destroy({ where: { id } })).to.equal(0)
      expect(await Database.bookModel.update({ title: 'x' }, { where: { id } })).to.deep.equal([0])
    })
  }

  it('ignores them in a list', async () => {
    const { apple, elder } = sample.books
    const numBooks = await Database.bookModel.count()
    expect(await Database.bookModel.count({ where: { id: [apple.id, 'not-a-uuid', elder.id] } })).to.equal(2)
    expect(await Database.bookModel.count({ where: { id: { [Op.notIn]: ['not-a-uuid', apple.id] } } })).to.equal(numBooks - 1)
    expect(await Database.bookModel.count({ where: { id: { [Op.not]: 'not-a-uuid' } } })).to.equal(numBooks)
    expect(await Database.libraryItemModel.count({ include: { model: Database.bookModel, where: { id: 'not-a-uuid' } } })).to.equal(0)
  })

  it('still finds valid ids', async () => {
    const { apple } = sample.books
    expect((await Database.bookModel.findByPk(apple.id)).title).to.equal(apple.title)
    expect(await Database.libraryItemModel.count({ where: { mediaId: apple.id } })).to.equal(1)
  })

  it('finds nothing when filtering by them', async () => {
    const filter = (group) => `${group}.${Buffer.from('not-a-uuid').toString('base64')}`
    const { series } = await seriesFilters.getFilteredSeries(sample.library, sample.reader, filter('authors'), 'name', false, [], 10, 0)
    expect(series).to.deep.equal([])
    for (const group of ['authors', 'series']) {
      const { libraryItems } = await libraryFilters.getFilteredLibraryItems(sample.library.id, sample.reader, { filterBy: filter(group), sortBy: 'media.metadata.title', mediaType: 'book', limit: 10, offset: 0, include: [] })
      expect(libraryItems).to.deep.equal([])
    }
  })
})
