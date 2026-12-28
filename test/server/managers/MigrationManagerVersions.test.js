const { expect } = require('chai')
const os = require('os')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const fs = require('../../../server/libs/fsExtra')
const MigrationManager = require('../../../server/managers/MigrationManager')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')

describe('MigrationManager version table', () => {
  let configPath

  beforeEach(async () => {
    global.ServerSettings = {}
    await setupTestDatabase()
    configPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-config-'))
    for (const method of ['debug', 'info', 'warn']) sinon.stub(Logger, method)
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.getQueryInterface().dropTable(MigrationManager.MIGRATIONS_META_TABLE)
    await teardownTestDatabase()
    await fs.remove(configPath)
  })

  async function init(isDatabaseNew, serverVersion) {
    const migrationManager = new MigrationManager(Database.sequelize, isDatabaseNew, configPath)
    await migrationManager.init(serverVersion)
    return migrationManager
  }

  it('records the server version in a new database', async () => {
    expect(await init(true, '2.0.0')).to.include({ databaseVersion: '2.0.0', maxVersion: '2.0.0' })
    // The versions are read back from the table
    expect(await init(false, '2.0.0')).to.include({ databaseVersion: '2.0.0', maxVersion: '2.0.0' })
  })

  it('raises the highest version at once, and the database version only after migrating', async () => {
    await init(true, '2.0.0')
    const migrationManager = await init(false, '2.1.0')
    expect(migrationManager).to.include({ databaseVersion: '2.0.0', maxVersion: '2.1.0' })
    await migrationManager.updateDatabaseVersion()
    expect(await init(false, '2.1.0')).to.include({ databaseVersion: '2.1.0', maxVersion: '2.1.0' })
  })

  it('replaces a version table left over in a new database', async () => {
    await init(true, '1.0.0')
    expect(await init(true, '2.0.0')).to.include({ databaseVersion: '2.0.0', maxVersion: '2.0.0' })
  })
})
