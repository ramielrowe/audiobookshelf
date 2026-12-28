const { Sequelize } = require('sequelize')

const postgresEngine = require('../../server/databaseEngines/postgres')

// Never the database named in the URL, because every test empties the one it uses
const DATABASE_NAME = `audiobookshelf_test_${process.pid}_${Date.now().toString(36)}`

let created = false

const urlFor = (serverUrl, database) => Object.assign(new URL(serverUrl), { pathname: `/${database}` }).toString()

async function runOnServer(serverUrl, sql) {
  const sequelize = new Sequelize(serverUrl, { dialect: 'postgres', logging: false })
  try {
    await sequelize.query(sql)
  } finally {
    await sequelize.close()
  }
}

/**
 * Fail a query with a name that Postgres would cut off without an error. Sequelize makes them for deep includes, such
 * as "playlistMediaItems.podcastEpisode.podcast.libraryItem.id", and does not find the values under the shorter name.
 */
function checkNames(sql) {
  const [name] = sql.match(/"[^"]{64,}"(?=[,. ])/) || []
  if (name && sql.includes(`AS ${name}`)) throw new Error(`Postgres cuts off the name ${name}`)
}

/**
 * Connect to an empty Postgres database. The first call creates it, and later calls empty its tables, which is much
 * faster than creating them again for every test.
 *
 * @param {string} serverUrl URL of a server where the user may create databases
 * @returns {Promise<{ engine: ReturnType<typeof postgresEngine>, sequelize: Sequelize }>}
 */
async function connectToPostgres(serverUrl) {
  if (!created) await runOnServer(serverUrl, `CREATE DATABASE ${DATABASE_NAME}`)
  const engine = postgresEngine(urlFor(serverUrl, DATABASE_NAME))
  const sequelize = engine.createSequelize(null, { logging: checkNames })

  if (!created) {
    created = true
    await engine.configure(sequelize)
    return { engine, sequelize }
  }

  const tables = await sequelize.getQueryInterface().showAllTables()
  if (tables.length) {
    await sequelize.query(`TRUNCATE ${tables.map((table) => `"${table}"`).join(', ')} CASCADE`)
    // The tables already exist, so building the models does not need to create them
    sequelize.sync = async () => sequelize
  }
  return { engine, sequelize }
}

/** Delete the database made by `connectToPostgres` */
async function dropPostgresTestDatabase(serverUrl) {
  if (created) await runOnServer(serverUrl, `DROP DATABASE ${DATABASE_NAME} WITH (FORCE)`)
  created = false
}

/** Throws an error if the server cannot be reached */
const checkPostgresServer = (serverUrl) => runOnServer(serverUrl, 'SELECT 1')

/**
 * Run a callback with the URL of a new database, which is deleted afterwards
 *
 * @param {(url: string) => Promise<void>} callback
 * @param {string} [options] - Options for CREATE DATABASE
 */
async function withNewPostgresDatabase(callback, options = '') {
  const serverUrl = process.env.TEST_POSTGRES_URL
  const name = `${DATABASE_NAME}_new`
  await runOnServer(serverUrl, `CREATE DATABASE ${name} ${options}`)
  try {
    await callback(urlFor(serverUrl, name))
  } finally {
    await runOnServer(serverUrl, `DROP DATABASE ${name} WITH (FORCE)`)
  }
}

module.exports = { checkPostgresServer, connectToPostgres, dropPostgresTestDatabase, withNewPostgresDatabase }
