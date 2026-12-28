const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const fs = require('../../../server/libs/fsExtra')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const fileUtils = require('../../../server/utils/fileUtils')
const { ScanResult } = require('../../../server/utils/constants')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')

describe('LibraryScanner.scanFolderUpdates', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    Database.libraryFilterData = {}
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'info')
    sinon.stub(fs, 'pathExists').resolves(true)
    sinon.stub(LibraryItemScanner, 'scanLibraryItem').resolves(ScanResult.UPDATED)
    sinon.stub(LibraryItemScanner, 'scanPotentialNewLibraryItem').resolves(null)
  })

  afterEach(async () => {
    sinon.restore()
    Database.libraryFilterData = {}
    await teardownTestDatabase()
  })

  it('recognises a file moved out of an item by its inode', async () => {
    await sample.libraryItems.banana.update({ libraryFiles: [{ ino: '111' }, { ino: '222' }] })
    await sample.libraryItems.apple.update({ libraryFiles: [{ ino: '2222' }] })
    sinon.stub(fileUtils, 'getIno').resolves('222')

    const results = await LibraryScanner.scanFolderUpdates(sample.library, sample.folder, { 'moved.mp3': 'moved.mp3' })

    expect(results).to.deep.equal({ 'moved.mp3': ScanResult.UPDATED })
    expect(LibraryItemScanner.scanLibraryItem.firstCall.args).to.deep.equal([sample.libraryItems.banana.id, { path: '/books/moved.mp3', relPath: 'moved.mp3', libraryFolderId: sample.folder.id, isFile: true }])
  })

  it('treats a file with an unknown inode as new', async () => {
    sinon.stub(fileUtils, 'getIno').resolves('999')
    await LibraryScanner.scanFolderUpdates(sample.library, sample.folder, { 'new.mp3': 'new.mp3' })
    expect(LibraryItemScanner.scanLibraryItem.called).to.equal(false)
    expect(LibraryItemScanner.scanPotentialNewLibraryItem.calledOnce).to.equal(true)
  })
})
