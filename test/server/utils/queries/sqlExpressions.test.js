const { expect } = require('chai')

const Database = require('../../../../server/Database')
const { jsonEach, isJson, jsonEntryCount, jsonText, jsonNumber, textToInteger, textToFloat, containsText, pagedOrder } = require('../../../../server/utils/queries/sqlExpressions')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')

// These run on both databases and must give the same results
describe('sqlExpressions', () => {
  beforeEach(setupTestDatabase)
  afterEach(teardownTestDatabase)

  /** Evaluate an expression with a value stored in a text column named `v` */
  async function evaluate(expression, value) {
    const [rows] = await Database.sequelize.query(`SELECT ${expression} AS result FROM (SELECT CAST(${Database.sequelize.escape(value)} AS TEXT) AS v) AS t`)
    return rows[0].result
  }

  async function evaluateJson(expression, value) {
    const type = Database.sequelize.getDialect() === 'postgres' ? 'json' : 'TEXT'
    const [rows] = await Database.sequelize.query(`SELECT ${expression} AS result FROM (SELECT CAST(${Database.sequelize.escape(value)} AS ${type}) AS v) AS t`)
    return rows[0].result
  }

  const integers = { 1999: 1999, '1999-05': 1999, ' 12 ': 12, '-3': -3, '+4': 4, 'c. 1999': 0, '': 0, abc: 0, 99999999999: 99999999999 }
  for (const [text, number] of Object.entries(integers)) {
    it(`textToInteger reads "${text}" as ${number}`, async () => {
      expect(Number(await evaluate(textToInteger('v'), text))).to.equal(number)
    })
  }

  const floats = { 2: 2, 2.5: 2.5, '2.5a': 2.5, '1.2.3': 1.2, '.5': 0.5, '3.': 3, '-1.5': -1.5, '1e2': 100, '1e': 1, '1-3': 1, Prequel: 0, '': 0, '.': 0 }
  for (const [text, number] of Object.entries(floats)) {
    it(`textToFloat reads "${text}" as ${number}`, async () => {
      expect(await evaluate(textToFloat('v'), text)).to.equal(number)
    })
  }

  it('keeps null when turning text into a number', async () => {
    expect(await evaluate(textToInteger('v'), null)).to.equal(null)
    expect(await evaluate(textToFloat('v'), null)).to.equal(null)
  })

  it('accepts a number that is too large to store', async () => {
    expect(await evaluate(textToFloat('v'), '9'.repeat(255))).to.be.greaterThan(1e100)
    expect(Number(await evaluate(textToInteger('v'), '9'.repeat(255)))).to.be.greaterThan(1e18)
  })

  it('counts the entries of a list that match', async () => {
    const count = async (json) => Number(await evaluateJson(jsonEntryCount('v', "json_each.value = 'a'"), json))
    expect(await count('["a","b","a"]')).to.equal(2)
    expect(await count('["A"]')).to.equal(0)
    expect(await count('[]')).to.equal(0)
    expect(await count('null')).to.equal(0)
    expect(await count(null)).to.equal(0)
  })

  it('reads the entries of a list as rows', async () => {
    const list = Database.sequelize.getDialect() === 'postgres' ? `CAST('["b","é \\"q\\""]' AS json)` : `'["b","é \\"q\\""]'`
    const [rows] = await Database.sequelize.query(`SELECT value FROM (SELECT ${list} AS v) AS t, ${jsonEach('v')} WHERE ${isJson('v')}`)
    expect(rows.map((row) => row.value)).to.deep.equal(['b', 'é "q"'])
  })

  it('reads text and numbers inside JSON', async () => {
    const json = '{"ino":"12","duration":300.5,"metadata":{"filename":"it\'s.json"},"text":"7.5","empty":null}'
    expect(await evaluateJson(jsonText('v', 'ino'), json)).to.equal('12')
    expect(await evaluateJson(jsonText('v', 'metadata', 'filename'), json)).to.equal("it's.json")
    expect(await evaluateJson(jsonText('v', 'missing', 'filename'), json)).to.equal(null)
    expect(await evaluateJson(jsonNumber('v', 'duration'), json)).to.equal(300.5)
    expect(await evaluateJson(jsonNumber('v', 'empty'), json)).to.equal(null)
    expect(await evaluateJson(`SUM(${jsonNumber('v', 'text')})`, json)).to.equal(7.5)
  })

  const searches = [
    ['The Cherry', 'cher', true],
    ['The Cherry', 'berry', false],
    ['100%', '0%', true],
    ['a\\b', 'a\\b', true],
    ['a\\b', '\\', true],
    ['ab', 'a\\', false],
    [`it's "x"`, `'s "`, true],
    ['', '', true]
  ]
  for (const [value, text, expected] of searches) {
    it(`containsText ${expected ? 'finds' : 'does not find'} ${JSON.stringify(text)} in ${JSON.stringify(value)}`, async () => {
      expect(Boolean(await evaluate(containsText('v', text), value))).to.equal(expected)
    })
  }

  it('pagedOrder sorts nulls as the lowest value', async () => {
    const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
    for (const lastFirst of ['B', null, 'A']) {
      await Database.authorModel.create({ name: `Author ${lastFirst}`, lastFirst, libraryId: library.id })
    }
    const sorted = async (direction) => (await Database.authorModel.findAll({ order: pagedOrder([['lastFirst', direction]]) })).map((author) => author.lastFirst)
    expect(await sorted('ASC')).to.deep.equal([null, 'A', 'B'])
    expect(await sorted('DESC')).to.deep.equal(['B', 'A', null])
  })

  it('pagedOrder gives tied rows the same place on every page', async function () {
    // SQLite already returns tied rows in the same order
    if (Database.sequelize.getDialect() !== 'postgres') return this.skip()
    const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
    const authors = await Database.authorModel.bulkCreate(Array.from({ length: 20 }, (_, i) => ({ name: `Author ${i}`, lastFirst: 'Same', libraryId: library.id })))
    const ids = (await Database.authorModel.findAll({ order: pagedOrder([['lastFirst', 'DESC']]) })).map((author) => author.id)
    expect(ids).to.deep.equal(authors.map((author) => author.id).sort())
  })
})
