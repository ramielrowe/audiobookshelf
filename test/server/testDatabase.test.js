const { expect } = require('chai')

const Database = require('../../server/Database')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')

describe('testDatabase', () => {
  beforeEach(setupTestDatabase)
  afterEach(teardownTestDatabase)

  async function createBookLibraryItem() {
    const library = await Database.libraryModel.create({ name: 'Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/library', libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Title', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const libraryItem = await Database.libraryItemModel.create({
      libraryFiles: [],
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id,
      title: book.title
    })
    return { library, book, libraryItem }
  }

  it('creates the triggers that copy titles and author names to library items', async () => {
    const { library, book, libraryItem } = await createBookLibraryItem()
    const author = await Database.authorModel.create({ name: 'Jane Doe', lastFirst: 'Doe, Jane', libraryId: library.id })

    await book.update({ title: 'New Title' })
    await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    await libraryItem.reload()

    expect(libraryItem.title).to.equal('New Title')
    expect(libraryItem.authorNamesFirstLast).to.equal('Jane Doe')
    expect(libraryItem.authorNamesLastFirst).to.equal('Doe, Jane')
  })

  it('starts each setup with an empty database', async () => {
    await createBookLibraryItem()

    await teardownTestDatabase()
    await setupTestDatabase()

    expect(await Database.libraryModel.count()).to.equal(0)
    expect(await Database.libraryItemModel.count()).to.equal(0)
  })
})
