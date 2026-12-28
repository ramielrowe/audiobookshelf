const Logger = require('../Logger')
const postgresEngine = require('./postgres')
const sqliteEngine = require('./sqlite')

function isPostgresUrl(text) {
  // Without the slashes, the user and password would be read as something else and shown in logs
  if (!/^postgres(ql)?:\/\//i.test(text)) return false
  const url = URL.parse(text)
  if (!url) return false
  try {
    for (const part of [url.username, url.password, url.pathname]) decodeURIComponent(part)
    return true
  } catch {
    // A percent sign that is not part of a code
    return false
  }
}

/**
 * @param {string} [url] - The value of DATABASE_URL. SQLite is used without it
 */
module.exports.chooseEngine = (url) => {
  if (!url?.trim()) return sqliteEngine

  // Don't fall back to SQLite, because the server would seem to have lost its data. Don't show the value, which can
  // have a password
  if (!isPostgresUrl(url.trim())) throw new Error('DATABASE_URL must look like postgres://user:password@host:5432/database. Special characters in the password must be percent-encoded, such as %25 for %')

  Logger.warn('[Database] Using Postgres, because DATABASE_URL is set. Postgres support is experimental')
  return postgresEngine(url.trim())
}
