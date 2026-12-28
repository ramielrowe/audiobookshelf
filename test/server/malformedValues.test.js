const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const PlaybackSessionManager = require('../../server/managers/PlaybackSessionManager')
const { setupTestDatabase, teardownTestDatabase } = require('./testDatabase')
const { createSampleBookLibrary } = require('./sampleBookLibrary')

// Requests can contain any value. SQLite stores all of them, and an error on Postgres could stop the server
describe('malformed values', () => {
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    global.MetadataPath = '/metadata'
    await setupTestDatabase()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
    sample = await createSampleBookLibrary()
    sample.reader.mediaProgresses = await Database.mediaProgressModel.findAll({ where: { userId: sample.reader.id } })
  })

  afterEach(async () => {
    sinon.restore()
    await teardownTestDatabase()
  })

  const malformedValues = ['garbage', '', 1e300, -1e300, true, [], {}]
  for (const value of malformedValues) {
    it(`does not fail when the progress of a book is ${JSON.stringify(value)}`, async () => {
      const { reader, libraryItems, books } = sample
      const isAnswered = async (key, payload) => {
        const result = await reader.createUpdateMediaProgressFromPayload({ libraryItemId: libraryItems[key].id, ...payload })
        expect(result.mediaProgress?.mediaItemId).to.equal(books[key].id)
      }
      for (const field of ['duration', 'currentTime', 'isFinished', 'hideFromContinueListening', 'ebookProgress', 'finishedAt', 'createdAt', 'lastUpdate']) {
        // The reader has no progress for the first book, and has progress for the second one
        await isAnswered('elder', { [field]: value })
        await isAnswered('cherry', { [field]: value })
        await isAnswered('elder', { isFinished: true, [field]: value })
        await Database.mediaProgressModel.destroy({ where: { mediaItemId: books.elder.id } })
        reader.mediaProgresses = reader.mediaProgresses.filter((progress) => progress.mediaItemId !== books.elder.id)
      }
    })
  }

  it('finds a device again if its id is a number', async () => {
    const manager = new PlaybackSessionManager()
    const getDevice = () => manager.getDeviceInfo({ headers: {}, connection: {}, user: { id: sample.reader.id } }, { deviceId: 12345 })
    const { id } = await getDevice()
    expect((await getDevice()).id).to.equal(id)
    expect(await Database.deviceModel.count()).to.equal(1)
  })

  it('saves the time that an API key expires, however late it is', async () => {
    const createKey = (expiresIn) => Database.apiKeyModel.create({ name: 'Key', userId: sample.reader.id, isActive: true, expiresAt: new Date(Date.now() + expiresIn * 1000) })
    for (const expiresIn of [60, 1e12, 1e300]) {
      const { id } = await createKey(expiresIn)
      const { expiresAt } = await Database.apiKeyModel.findByPk(id)
      if (expiresIn < 1e300) expect(expiresAt.valueOf()).to.be.greaterThan(Date.now() + 50000)
      // Too late to be a date, so it never expires
      else expect(!!expiresAt && expiresAt < Date.now()).to.equal(false)
    }
  })
})
