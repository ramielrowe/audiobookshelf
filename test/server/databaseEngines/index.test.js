const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const { chooseEngine } = require('../../../server/databaseEngines')
const sqliteEngine = require('../../../server/databaseEngines/sqlite')

describe('chooseEngine', () => {
  beforeEach(() => sinon.stub(Logger, 'warn'))
  afterEach(() => sinon.restore())

  it('uses SQLite unless DATABASE_URL is set', () => {
    for (const url of [undefined, '', ' ']) expect(chooseEngine(url)).to.equal(sqliteEngine)
  })

  it('uses Postgres for a Postgres URL', () => {
    for (const protocol of ['postgres', 'postgresql', 'POSTGRES']) {
      expect(chooseEngine(` ${protocol}://me:secret@db:5432/books\n`).describe()).to.equal('Postgres database "books" at db:5432')
    }
  })

  it('refuses anything else without showing it', () => {
    for (const url of ['mysql://me:secret@db/books', 'db/books?password=secret', 'postgres://me:secret@db:port/books', 'postgres:me:secret@db/books', 'postgres:/me:secret@db/books', 'postgres://me:100%secret@db/books']) {
      expect(() => chooseEngine(url)).to.throw(/^DATABASE_URL must look like postgres:(?!.*secret)/)
    }
  })
})
