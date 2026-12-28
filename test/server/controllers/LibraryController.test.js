const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const LibraryController = require('../../../server/controllers/LibraryController')
const zipHelpers = require('../../../server/utils/zipHelpers')
const Logger = require('../../../server/Logger')
const fileUtils = require('../../../server/utils/fileUtils')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')

describe('LibraryController.downloadMultiple', () => {
  let library
  let libraryFolder
  let allowedItemId
  let explicitItemId
  let taggedItemId
  let restrictedUser
  let libraryRecord

  beforeEach(async () => {
    global.ServerSettings = {}
    await setupTestDatabase()

    library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    libraryRecord = await Database.libraryModel.findByIdWithFolders(library.id)

    const allowedBook = await Database.bookModel.create({
      title: 'Allowed Book',
      explicit: false,
      audioFiles: [],
      tags: ['allowed-tag'],
      narrators: [],
      genres: [],
      chapters: []
    })
    const allowedItem = await Database.libraryItemModel.create({
      path: '/test-lib/allowed',
      isFile: false,
      libraryFiles: [],
      mediaId: allowedBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    allowedItemId = allowedItem.id

    const explicitBook = await Database.bookModel.create({
      title: 'Explicit Book',
      explicit: true,
      audioFiles: [],
      tags: [],
      narrators: [],
      genres: [],
      chapters: []
    })
    const explicitItem = await Database.libraryItemModel.create({
      path: '/test-lib/explicit',
      isFile: false,
      libraryFiles: [],
      mediaId: explicitBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    explicitItemId = explicitItem.id

    const taggedBook = await Database.bookModel.create({
      title: 'Tagged Book',
      explicit: false,
      audioFiles: [],
      tags: ['restricted-tag'],
      narrators: [],
      genres: [],
      chapters: []
    })
    const taggedItem = await Database.libraryItemModel.create({
      path: '/test-lib/tagged',
      isFile: false,
      libraryFiles: [],
      mediaId: taggedBook.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: libraryFolder.id
    })
    taggedItemId = taggedItem.id

    const permissions = Database.userModel.getDefaultPermissionsForUserType('user')
    permissions.download = true
    permissions.accessExplicitContent = false
    permissions.accessAllLibraries = false
    permissions.accessAllTags = false
    permissions.librariesAccessible = [library.id]
    permissions.itemTagsSelected = ['allowed-tag']
    permissions.selectedTagsNotAccessible = false

    restrictedUser = await Database.userModel.create({
      username: 'restricted',
      pash: 'hash',
      token: 'token',
      type: 'user',
      isActive: true,
      permissions,
      bookmarks: [],
      extraData: {}
    })

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
    sinon.stub(zipHelpers, 'zipDirectoriesPipe').resolves()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  function makeReq(ids) {
    return {
      query: { ids: ids.join(',') },
      user: restrictedUser,
      library: libraryRecord
    }
  }

  function makeRes() {
    return {
      sendStatus: sinon.spy(),
      status: sinon.stub().returnsThis(),
      send: sinon.spy()
    }
  }

  it('returns 403 for bulk download of an explicit item', async () => {
    const req = makeReq([explicitItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('returns 403 for bulk download of a tag-restricted item', async () => {
    const req = makeReq([taggedItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('returns 403 when bulk download includes both allowed and forbidden items', async () => {
    const req = makeReq([allowedItemId, explicitItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.calledWith(403)).to.be.true
    expect(zipHelpers.zipDirectoriesPipe.called).to.be.false
  })

  it('starts zip download for allowed items only', async () => {
    const req = makeReq([allowedItemId])
    const res = makeRes()

    await LibraryController.downloadMultiple(req, res)

    expect(res.sendStatus.called).to.be.false
    expect(zipHelpers.zipDirectoriesPipe.calledOnce).to.be.true
    const pathObjects = zipHelpers.zipDirectoriesPipe.firstCall.args[0]
    expect(pathObjects).to.have.length(1)
    expect(pathObjects[0].path).to.equal('/test-lib/allowed')
  })
})

describe('LibraryController queries', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  describe('getAuthors', () => {
    async function getAuthors(query, user = sample.reader) {
      const res = { json: sinon.spy() }
      await LibraryController.getAuthors({ user, library: sample.library, query }, res)
      return res.json.firstCall.args[0]
    }
    const names = (authors) => authors.map((author) => author.name)

    it('orders by first or last name ignoring case', async () => {
      expect(names((await getAuthors({ sort: 'name' })).authors)).to.deep.equal(['bob Baker', 'Carl Cole', 'Jane Adams', 'Zoé Zola'])
      expect(names((await getAuthors({ sort: 'name', desc: '1' })).authors)).to.deep.equal(['Zoé Zola', 'Jane Adams', 'Carl Cole', 'bob Baker'])
      await sample.authors['Carl Cole'].update({ lastFirst: 'cole, Carl' })
      expect(names((await getAuthors({ sort: 'lastFirst' })).authors)).to.deep.equal(['Jane Adams', 'bob Baker', 'Carl Cole', 'Zoé Zola'])
    })

    it('orders by date added and by number of books', async () => {
      await Database.sequelize.query(`UPDATE authors SET "createdAt" = '2020-01-01 00:00:00.000 +00:00' WHERE id = '${sample.authors['Zoé Zola'].id}'`)
      await Database.sequelize.query(`UPDATE authors SET "createdAt" = '2021-01-01 00:00:00.000 +00:00' WHERE id = '${sample.authors['Jane Adams'].id}'`)
      const { authors } = await getAuthors({ sort: 'addedAt' })
      expect(names(authors).slice(0, 2)).to.deep.equal(['Zoé Zola', 'Jane Adams'])
      expect(names((await getAuthors({ sort: 'addedAt', desc: '1' })).authors)).to.deep.equal(names(authors).reverse())
      expect((await getAuthors({ sort: 'numBooks', desc: '1' })).authors[0]).to.include({ name: 'Jane Adams', numBooks: 2 })
    })

    it('returns one page with the total as a number', async () => {
      sample.reader.type = 'admin'
      const { results, total } = await getAuthors({ sort: 'name', limit: '2', page: '1' })
      expect(names(results)).to.deep.equal(['Jane Adams', 'Zoé Zola'])
      expect(total).to.equal(4)
    })

    it('leaves out authors whose books the user cannot access', async () => {
      sample.reader.permissions = { ...sample.reader.permissions, accessAllTags: false, itemTagsSelected: ['adult'] }
      const { authors } = await getAuthors({ sort: 'name' })
      expect(authors.map((author) => [author.name, author.numBooks])).to.deep.equal([
        ['Carl Cole', 1],
        ['Jane Adams', 1]
      ])
    })
  })

  describe('removeAllMetadataFiles', () => {
    async function removeAll(ext) {
      const res = { json: sinon.spy() }
      await LibraryController.removeAllMetadataFiles({ user: { isAdminOrUp: true }, library: sample.library, query: { ext } }, res)
      return res.json.firstCall.args[0]
    }

    it('removes metadata files with the chosen extension', async () => {
      const file = (path) => ({ ino: path, metadata: { filename: path.split('/').pop(), path } })
      await sample.libraryItems.apple.update({ libraryFiles: [file('/books/apple/1.mp3'), file('/books/apple/metadata.json')] })
      await sample.libraryItems.banana.update({ libraryFiles: [file('/books/banana/metadata.abs')] })
      sinon.stub(Logger, 'info')
      sinon.stub(fileUtils, 'removeFile').resolves(true)

      expect(await removeAll('json')).to.deep.equal({ found: 1, removed: 1 })
      expect(fileUtils.removeFile.args).to.deep.equal([['/books/apple/metadata.json']])
      expect(await removeAll('abs')).to.deep.equal({ found: 1, removed: 1 })
      expect(fileUtils.removeFile.lastCall.args).to.deep.equal(['/books/banana/metadata.abs'])
    })

    it('reports when there are none', async () => {
      sinon.stub(Logger, 'info')
      expect(await removeAll('json')).to.deep.equal({ found: 0 })
    })
  })
})
