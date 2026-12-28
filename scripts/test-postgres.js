/**
 * Run the tests that use a database on Postgres instead of SQLite.
 *
 *   TEST_POSTGRES_URL=postgres://user:password@localhost:5432/postgres npm run test:postgres
 *
 * The user must be allowed to create databases. The tests use a temporary one and leave the others alone.
 *
 * Tests that do not work on Postgres yet are listed in test/postgresExpectedFailures.json. The run fails if any other
 * test fails, or if a listed test passes, so the list always matches reality. Add `-- --update` to rewrite the list.
 */
const fs = require('fs')
const Path = require('path')
const Mocha = require('mocha')

const root = Path.join(__dirname, '..')
const testDir = Path.join(root, 'dist-server', 'test', 'server')
const expectedFailuresPath = Path.join(root, 'test', 'postgresExpectedFailures.json')
const update = process.argv.includes('--update')

if (!process.env.TEST_POSTGRES_URL) {
  console.error('Set TEST_POSTGRES_URL to the URL of a Postgres server, such as postgres://postgres:postgres@localhost:5432/postgres')
  process.exit(1)
}

const { checkPostgresServer, dropPostgresTestDatabase } = require(Path.join(testDir, 'postgresTestDatabase.js'))

const files = fs
  .readdirSync(testDir, { recursive: true })
  .filter((file) => file.endsWith('.test.js') && /setupTestDatabase|TEST_POSTGRES_URL/.test(fs.readFileSync(Path.join(testDir, file), 'utf8')))
  .map((file) => file.split(Path.sep).join('/'))
  .sort()

// Creating a database can take longer than Mocha's default of 2 seconds on a busy machine
const mocha = new Mocha({ reporter: 'dot', timeout: 20000 })
for (const file of files) mocha.addFile(Path.join(testDir, file))

/** @type {Record<string, string[]>} */
const failures = {}
const allTests = new Set()

const run = () =>
  mocha.run(async () => {
    await dropPostgresTestDatabase(process.env.TEST_POSTGRES_URL)

    // A failing hook stops the tests after it from running. They have no state, and count as failures.
    mocha.suite.eachTest((test) => {
      const file = Path.relative(testDir, test.file).split(Path.sep).join('/')
      const id = `${file} ${test.fullTitle()}`
      if (allTests.has(id)) throw new Error(`Two tests have the same name: ${id}`)
      allTests.add(id)
      if (test.state !== 'passed' && !test.isPending()) (failures[file] ??= []).push(test.fullTitle())
    })
    for (const titles of Object.values(failures)) titles.sort()
    const numFailures = Object.values(failures).flat().length
    console.log(`${allTests.size} tests ran on Postgres and ${numFailures} did not pass.`)

    if (update) {
      fs.writeFileSync(expectedFailuresPath, JSON.stringify(failures, null, 2) + '\n')
      console.log(`Updated ${Path.relative(root, expectedFailuresPath)}`)
      process.exit(0)
    }

    const expected = JSON.parse(fs.readFileSync(expectedFailuresPath, 'utf8'))
    const list = (from, without) => Object.entries(from).flatMap(([file, titles]) => titles.filter((title) => !without[file]?.includes(title)).map((title) => `  ${file}: ${title}`))
    const unexpected = list(failures, expected)
    const fixed = list(expected, failures)
    if (unexpected.length) console.error(`\n${unexpected.length} tests should pass on Postgres but did not:\n${unexpected.join('\n')}`)
    if (fixed.length) console.error(`\n${fixed.length} tests now pass on Postgres (or no longer exist). Remove them from the list with "npm run test:postgres -- --update":\n${fixed.join('\n')}`)
    if (!unexpected.length && !fixed.length) console.log('Only the expected tests failed.')
    process.exit(unexpected.length || fixed.length ? 1 : 0)
  })

// Otherwise every test would fail, and --update would add them all to the list
checkPostgresServer(process.env.TEST_POSTGRES_URL).then(run, (error) => {
  console.error(`Could not connect to Postgres: ${error.message}`)
  process.exit(1)
})
