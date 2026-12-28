const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PlaybackSessionManager = require('../../../server/managers/PlaybackSessionManager')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')
const { createSampleBookLibrary } = require('../sampleBookLibrary')

describe('PlaybackSessionManager syncLocalSession', () => {
  let manager, user, libraryItem

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    global.MetadataPath = '/metadata'
    await setupTestDatabase()
    for (const method of ['debug', 'info', 'error']) sinon.stub(Logger, method)
    const { books } = await createSampleBookLibrary()
    libraryItem = await Database.libraryItemModel.findOne({ where: { mediaId: books.apple.id } })
    const { id } = await Database.userModel.createRootUser('root', '')
    user = await Database.userModel.getUserById(id)
    manager = new PlaybackSessionManager()
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  const sync = (id, timeListening, syncUser = user) => manager.syncLocalSession(syncUser, { id, libraryItemId: libraryItem.id, currentTime: timeListening, timeListening, startedAt: Date.now(), updatedAt: Date.now() }, null)

  it('uses the ids of the item it finds instead of the ones the app sends', async () => {
    const session = { id: 'app-1', libraryItemId: libraryItem.id, bookId: 'local_book', episodeId: 'local_episode', currentTime: 5, timeListening: 5, startedAt: Date.now(), updatedAt: Date.now() }
    expect(await manager.syncLocalSession(user, session, null)).to.include({ id: 'app-1', success: true, progressSynced: true })
    expect((await Database.playbackSessionModel.findOne()).mediaItemId).to.equal(libraryItem.mediaId)
  })

  it('syncs the other sessions when one fails', async () => {
    const session = (id) => ({ id, libraryItemId: libraryItem.id, currentTime: 5, timeListening: 5, startedAt: Date.now(), updatedAt: Date.now() })
    sinon.stub(manager, 'getDeviceInfo').resolves(null)
    const res = { json: sinon.spy() }
    await manager.syncLocalSessionsRequest({ user, body: { sessions: [session(12), session('app-2')] } }, res)
    const { results } = res.json.firstCall.args[0]
    expect(results[0]).to.deep.equal({ id: 12, success: false, error: 'Failed to sync session' })
    expect(results[1]).to.include({ id: 'app-2', success: true })
  })

  // Apps choose the id
  for (const id of ['6f1c2f4e-33a5-4d0b-9f0e-0a4d6ad1c111', 'my-app-session-1', '']) {
    it(`saves and updates a session with the id "${id}"`, async () => {
      expect(await sync(id, 10)).to.include({ id, success: true })
      expect(await sync(id, 25)).to.include({ id, success: true })
      expect(await sync(id ? id.replace(/1$/, '2') : 'another', 5)).to.include({ success: true })

      const sessions = await Database.playbackSessionModel.findAll({ order: ['timeListening'] })
      expect(sessions.map((session) => session.timeListening)).to.deep.equal([5, 25])
    })

    it(`does not let another user update the session "${id}"`, async () => {
      await sync(id, 10)
      const other = await Database.userModel.create({ username: 'other', type: 'user', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('user'), bookmarks: [], extraData: {} })
      other.mediaProgresses = []
      expect(await sync(id, 99, other)).to.include({ id, success: false, statusCode: 403 })
      expect((await Database.playbackSessionModel.findOne()).timeListening).to.equal(10)
    })
  }
})
