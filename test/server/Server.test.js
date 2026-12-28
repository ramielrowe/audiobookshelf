const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const Server = require('../../server/Server')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')
const { createSampleBookLibrary } = require('./sampleBookLibrary')

describe('Server.cleanUserData', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    sample = await createSampleBookLibrary()
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  it('removes hidden series that no longer exist from each user', async () => {
    const saga = sample.series['The Saga'].id
    const evenings = sample.series['Evenings'].id
    await sample.reader.update({ extraData: { oldUserId: 'kept', seriesHideFromContinueListening: ['deleted-1', saga, 'deleted-2'] } })
    await sample.otherUser.update({ extraData: { seriesHideFromContinueListening: [evenings] } })

    await Server.prototype.cleanUserData()

    expect(Logger.error.called).to.equal(false)
    expect((await sample.reader.reload()).extraData).to.deep.equal({ oldUserId: 'kept', seriesHideFromContinueListening: [saga] })
    expect((await sample.otherUser.reload()).extraData).to.deep.equal({ seriesHideFromContinueListening: [evenings] })
  })

  it('copes with users that have no hidden series setting', async () => {
    await sample.reader.update({ extraData: null })
    await sample.otherUser.update({ extraData: {} })
    await Server.prototype.cleanUserData()
    expect(Logger.error.called).to.equal(false)
  })

  it('removes progress for books that no longer exist', async () => {
    const before = await Database.mediaProgressModel.count()
    await Database.mediaProgressModel.create({ userId: sample.reader.id, mediaItemId: '00000000-0000-4000-8000-000000000000', mediaItemType: 'book' })
    await Server.prototype.cleanUserData()
    expect(await Database.mediaProgressModel.count()).to.equal(before)
  })
})
