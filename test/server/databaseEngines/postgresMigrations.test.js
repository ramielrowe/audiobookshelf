const Path = require('path')
const { expect } = require('chai')
const { DataTypes } = require('sequelize')
const sinon = require('sinon')

const packageJson = require('../../../package.json')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const postgresEngine = require('../../../server/databaseEngines/postgres')
const fs = require('../../../server/libs/fsExtra')
const { setupConfigDirectory, teardownConfigDirectory, writeFile } = require('../fileDatabase')
const { withNewPostgresDatabase } = require('../postgresTestDatabase')

const describeOnPostgres = process.env.TEST_POSTGRES_URL ? describe : describe.skip

describeOnPostgres('Migrations on Postgres', () => {
  const originalEngine = Database.engine

  beforeEach(async () => {
    await setupConfigDirectory()
    for (const method of ['debug', 'info', 'warn', 'error']) sinon.stub(Logger, method)
    sinon.stub(process, 'exit').throws(new Error('process.exit'))
  })

  afterEach(async () => {
    sinon.restore()
    await teardownConfigDirectory()
    Database.engine = originalEngine
  })

  /** Start the server with migrations that are newer than the database */
  async function upgradeWith(url, migrations) {
    Database.engine = postgresEngine(url)
    await Database.init()
    await Database.userModel.createRootUser('root', '')
    await Database.sequelize.query(`UPDATE "migrationsMeta" SET value = '2.35.0' WHERE key = 'version'`)
    await Database.disconnect()
    for (const [name, up] of Object.entries(migrations)) {
      await writeFile(Path.join(global.ConfigPath, 'migrations', `${name}.js`), `const { DataTypes } = require('sequelize')\nmodule.exports = { up: async ({ context: { queryInterface } }) => {${up}}, down: async () => {} }`)
    }
    await Database.init()
  }

  const inspect = async (url, callback) => {
    const sequelize = postgresEngine(url).createSequelize(null, { logging: false })
    try {
      return await callback(sequelize)
    } finally {
      await sequelize.close()
    }
  }
  const version = async (sequelize) => (await sequelize.query(`SELECT value FROM "migrationsMeta" WHERE key = 'version'`))[0][0].value

  const changes = `
    await queryInterface.createTable('notes', {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      text: DataTypes.STRING,
      userId: { type: DataTypes.UUID, references: { model: 'users', key: 'id' }, onDelete: 'CASCADE' }
    })
    await queryInterface.addColumn('users', 'numNotes', { type: DataTypes.INTEGER, defaultValue: 0 })
    await queryInterface.addIndex('notes', [{ name: 'text', collate: 'NOCASE' }], { name: 'notes_text' })
    await queryInterface.addIndex('notes', { fields: ['userId'], name: 'notes_user' })
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query('UPDATE users SET "numNotes" = 1.5', { transaction })
    })`

  it('gives new columns the types that models use', async () => {
    await withNewPostgresDatabase(async (url) => {
      await upgradeWith(url, { 'v2.35.1-notes': changes })
      expect(Logger.error.args).to.deep.equal([])

      const notes = await Database.sequelize.getQueryInterface().describeTable('notes')
      expect(notes.id.type).to.equal('UUID')
      expect(notes.text.type).to.equal('TEXT')
      const [users] = await Database.sequelize.query('SELECT "numNotes" FROM users')
      expect(users).to.deep.equal([{ numNotes: 1.5 }])
      const indexes = await Database.sequelize.getQueryInterface().showIndex('notes')
      expect(indexes.map((index) => index.name)).to.have.members(['notes_pkey', 'notes_user'])
      expect(await version(Database.sequelize)).to.equal(packageJson.version)
      // Transactions work as usual afterwards
      const failed = await Database.sequelize.transaction((transaction) => Database.userModel.destroy({ where: {}, transaction }).then(() => Promise.reject(new Error('undo')))).catch((error) => error)
      expect(failed.message).to.equal('undo')
      expect(await Database.userModel.count()).to.equal(1)
      await Database.disconnect()
    })
  })

  it('continues after a failed transaction that the migration catches', async () => {
    await withNewPostgresDatabase(async (url) => {
      await upgradeWith(url, {
        'v2.35.1-catch': `
          await queryInterface.sequelize.transaction((transaction) => queryInterface.sequelize.query('SELECT * FROM missing', { transaction })).catch(() => {})
          await queryInterface.addColumn('users', 'numNotes', DataTypes.INTEGER)`
      })
      expect(Logger.error.args).to.deep.equal([])
      expect(await Database.sequelize.getQueryInterface().describeTable('users')).to.have.property('numNotes')
      await Database.disconnect()
    })
  })

  it('refuses a unique index that it would leave out', async () => {
    await withNewPostgresDatabase(async (url) => {
      const index = `await queryInterface.addIndex('users', { fields: [{ name: 'username', collate: 'NOCASE' }], unique: true, name: 'unique_username' })`
      await upgradeWith(url, { 'v2.35.1-index': index }).catch(() => {})
      expect(process.exit.calledOnceWithExactly(1)).to.equal(true)
      expect(Logger.error.args.flat().join(' ')).to.include('The unique index "unique_username" on "users" cannot have a collation on Postgres')
    })
  })

  it('undoes migrations when an older server starts', async () => {
    await withNewPostgresDatabase(async (url) => {
      Database.engine = postgresEngine(url)
      await Database.init()
      await Database.sequelize.getQueryInterface().addColumn('users', 'numNotes', DataTypes.INTEGER)
      await Database.sequelize.query(`UPDATE "migrationsMeta" SET value = '99.0.0' WHERE key IN ('version', 'maxVersion')`)
      await Database.disconnect()
      await writeFile(Path.join(global.ConfigPath, 'migrations', 'v99.0.0-notes.js'), `module.exports = { up: async () => {}, down: ({ context: { queryInterface } }) => queryInterface.removeColumn('users', 'numNotes') }`)

      await Database.init()
      expect(Logger.error.args).to.deep.equal([])
      expect(await Database.sequelize.getQueryInterface().describeTable('users')).to.not.have.property('numNotes')
      expect(await version(Database.sequelize)).to.equal(packageJson.version)
      await Database.disconnect()
    })
  })

  it('undoes every migration when one fails, and can upgrade later', async () => {
    await withNewPostgresDatabase(async (url) => {
      const error = await upgradeWith(url, { 'v2.35.1-notes': changes, 'v2.35.2-fail': `await queryInterface.sequelize.query('DELETE FROM users'); throw new Error('migration failed on purpose')` }).catch((error) => error)
      expect(error.message).to.equal('Database migration failed')
      expect(process.exit.calledOnceWithExactly(1)).to.equal(true)

      await inspect(url, async (sequelize) => {
        expect(await sequelize.getQueryInterface().tableExists('notes')).to.equal(false)
        expect(await sequelize.getQueryInterface().describeTable('users')).to.not.have.property('numNotes')
        expect((await sequelize.query('SELECT username FROM users'))[0]).to.deep.equal([{ username: 'root' }])
        expect(await version(sequelize)).to.equal('2.35.0')
      })

      await fs.remove(Path.join(global.ConfigPath, 'migrations', 'v2.35.2-fail.js'))
      await Database.init()
      expect(await Database.sequelize.getQueryInterface().tableExists('notes')).to.equal(true)
      await Database.disconnect()
    })
  })
})
