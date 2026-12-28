const { Sequelize } = require('sequelize')
const sqlite3 = require('sqlite3')

const fs = require('../libs/fsExtra')
const Logger = require('../Logger')

/**
 * The parts of Database that only work on SQLite
 */
module.exports = {
  /** Whether a new database can take over the data of servers before version 2.3.0 */
  importsOldData: true,

  /**
   * @param {string} dbPath
   * @returns {string}
   */
  describe(dbPath) {
    return `db at "${dbPath}"`
  },

  /**
   * Check if db file exists
   * @param {string} dbPath
   * @returns {Promise<boolean>}
   */
  async databaseExists(dbPath) {
    if (!(await fs.pathExists(dbPath))) {
      Logger.info(`[Database] absdatabase.sqlite not found at ${dbPath}`)
      return false
    }
    return true
  },

  /**
   * @param {string} dbPath
   * @param {import('sequelize').Options} options
   * @returns {Sequelize}
   */
  createSequelize(dbPath, options) {
    return new Sequelize({
      dialect: 'sqlite',
      storage: dbPath,
      transactionType: 'IMMEDIATE',
      ...options
    })
  },

  /**
   * Set up a new connection
   *
   * @param {Sequelize} sequelize
   * @returns {Promise<{ supportsUnaccent: boolean, supportsUnicodeFoldings: boolean }>}
   */
  async configure(sequelize) {
    // Set SQLite pragmas from environment variables
    const allowedPragmas = [
      { name: 'mmap_size', env: 'SQLITE_MMAP_SIZE' },
      { name: 'cache_size', env: 'SQLITE_CACHE_SIZE' },
      { name: 'temp_store', env: 'SQLITE_TEMP_STORE' }
    ]

    for (const pragma of allowedPragmas) {
      const value = process.env[pragma.env]
      if (value !== undefined) {
        try {
          Logger.info(`[Database] Running "PRAGMA ${pragma.name} = ${value}"`)
          await sequelize.query(`PRAGMA ${pragma.name} = ${value}`)
          const [result] = await sequelize.query(`PRAGMA ${pragma.name}`)
          Logger.debug(`[Database] "PRAGMA ${pragma.name}" query result:`, result)
        } catch (error) {
          Logger.error(`[Database] Failed to set SQLite pragma ${pragma.name}`, error)
        }
      }
    }

    if (process.env.NUSQLITE3_PATH) {
      await this.loadExtension(sequelize, process.env.NUSQLITE3_PATH)
      Logger.info(`[Database] Db supports unaccent and unicode foldings`)
      return { supportsUnaccent: true, supportsUnicodeFoldings: true }
    }
    return { supportsUnaccent: false, supportsUnicodeFoldings: false }
  },

  /**
   * @param {Sequelize} sequelize
   * @param {string} extension paths to extension binary
   */
  async loadExtension(sequelize, extension) {
    // This is a hack to get the db connection for loading extensions.
    // The proper way would be to use the 'afterConnect' hook, but that hook is never called for sqlite due to a bug in sequelize.
    // See https://github.com/sequelize/sequelize/issues/12487
    // This is not a public API and may break in the future.
    const db = await sequelize.dialect.connectionManager.getConnection()
    if (typeof db?.loadExtension !== 'function') throw new Error('Failed to get db connection for loading extensions')

    Logger.info(`[Database] Loading extension ${extension}`)
    await new Promise((resolve, reject) => {
      db.loadExtension(extension, (err) => {
        if (err) {
          Logger.error(`[Database] Failed to load extension ${extension}`, err)
          reject(err)
          return
        }
        Logger.info(`[Database] Successfully loaded extension ${extension}`)
        resolve()
      })
    })
  },

  /**
   * This is used to create necessary triggers for new databases.
   * It adds triggers to update libraryItems.title[IgnorePrefix] when (books|podcasts).title[IgnorePrefix] is updated
   *
   * @param {Sequelize} sequelize
   */
  async addTriggers(sequelize) {
    await this.addTriggerIfNotExists(sequelize, 'books', 'title', 'id', 'libraryItems', 'title', 'mediaId')
    await this.addTriggerIfNotExists(sequelize, 'books', 'titleIgnorePrefix', 'id', 'libraryItems', 'titleIgnorePrefix', 'mediaId')
    await this.addTriggerIfNotExists(sequelize, 'podcasts', 'title', 'id', 'libraryItems', 'title', 'mediaId')
    await this.addTriggerIfNotExists(sequelize, 'podcasts', 'titleIgnorePrefix', 'id', 'libraryItems', 'titleIgnorePrefix', 'mediaId')
    await this.addAuthorNamesTriggersIfNotExist(sequelize)
  },

  async addTriggerIfNotExists(sequelize, sourceTable, sourceColumn, sourceIdColumn, targetTable, targetColumn, targetIdColumn) {
    const action = `update_${targetTable}_${targetColumn}`
    const fromSource = sourceTable === 'books' ? '' : `_from_${sourceTable}_${sourceColumn}`
    const triggerName = this.convertToSnakeCase(`${action}${fromSource}`)

    const [[{ count }]] = await sequelize.query(`SELECT COUNT(*) as count FROM sqlite_master WHERE type='trigger' AND name='${triggerName}'`)
    if (count > 0) return // Trigger already exists

    Logger.info(`[Database] Adding trigger ${triggerName}`)

    await sequelize.query(`
      CREATE TRIGGER ${triggerName}
        AFTER UPDATE OF ${sourceColumn} ON ${sourceTable}
        FOR EACH ROW
        BEGIN
          UPDATE ${targetTable}
            SET ${targetColumn} = NEW.${sourceColumn}
          WHERE ${targetTable}.${targetIdColumn} = NEW.${sourceIdColumn};
        END;
    `)
  },

  async addAuthorNamesTriggersIfNotExist(sequelize) {
    const libraryItems = 'libraryItems'
    const bookAuthors = 'bookAuthors'
    const authors = 'authors'
    const columns = [
      { name: 'authorNamesFirstLast', source: `${authors}.name`, spec: { type: Sequelize.STRING, allowNull: true } },
      { name: 'authorNamesLastFirst', source: `${authors}.lastFirst`, spec: { type: Sequelize.STRING, allowNull: true } }
    ]
    const authorsSort = `${bookAuthors}.createdAt ASC`
    const columnNames = columns.map((column) => column.name).join(', ')
    const columnSourcesExpression = columns.map((column) => `GROUP_CONCAT(${column.source}, ', ' ORDER BY ${authorsSort})`).join(', ')
    const authorsJoin = `${authors} JOIN ${bookAuthors} ON ${authors}.id = ${bookAuthors}.authorId`

    const addBookAuthorsTriggerIfNotExists = async (action) => {
      const modifiedRecord = action === 'delete' ? 'OLD' : 'NEW'
      const triggerName = this.convertToSnakeCase(`update_${libraryItems}_authorNames_on_${bookAuthors}_${action}`)
      const authorNamesSubQuery = `
        SELECT ${columnSourcesExpression}
        FROM ${authorsJoin}
        WHERE ${bookAuthors}.bookId = ${modifiedRecord}.bookId
      `
      const [[{ count }]] = await sequelize.query(`SELECT COUNT(*) as count FROM sqlite_master WHERE type='trigger' AND name='${triggerName}'`)
      if (count > 0) return // Trigger already exists

      Logger.info(`[Database] Adding trigger ${triggerName}`)

      await sequelize.query(`
        CREATE TRIGGER ${triggerName}
          AFTER ${action} ON ${bookAuthors}
          FOR EACH ROW
          BEGIN
            UPDATE ${libraryItems}
              SET (${columnNames}) = (${authorNamesSubQuery})
            WHERE mediaId = ${modifiedRecord}.bookId;
          END;
      `)
    }

    const addAuthorsUpdateTriggerIfNotExists = async () => {
      const triggerName = this.convertToSnakeCase(`update_${libraryItems}_authorNames_on_authors_update`)
      const authorNamesSubQuery = `
        SELECT ${columnSourcesExpression}
        FROM ${authorsJoin}
        WHERE ${bookAuthors}.bookId = ${libraryItems}.mediaId
      `

      const [[{ count }]] = await sequelize.query(`SELECT COUNT(*) as count FROM sqlite_master WHERE type='trigger' AND name='${triggerName}'`)
      if (count > 0) return // Trigger already exists

      Logger.info(`[Database] Adding trigger ${triggerName}`)

      await sequelize.query(`
        CREATE TRIGGER ${triggerName}
          AFTER UPDATE OF name ON ${authors}
          FOR EACH ROW
          BEGIN
            UPDATE ${libraryItems}
              SET (${columnNames}) = (${authorNamesSubQuery})
            WHERE mediaId IN (SELECT bookId FROM ${bookAuthors} WHERE authorId = NEW.id);
        END;
      `)
    }

    await addBookAuthorsTriggerIfNotExists('insert')
    await addBookAuthorsTriggerIfNotExists('delete')
    await addAuthorsUpdateTriggerIfNotExists()
  },

  /**
   * Copy the database to a new SQLite file while the server is running
   *
   * @see https://github.com/TryGhost/node-sqlite3/pull/1116
   * @param {Sequelize} sequelize - Not used
   * @param {string} dbPath
   * @param {string} backupPath
   * @returns {Promise<void>}
   */
  backup(sequelize, dbPath, backupPath) {
    const db = new sqlite3.Database(dbPath)
    return new Promise(async (resolve, reject) => {
      const backup = db.backup(backupPath)
      backup.step(-1)
      backup.finish()

      // Max time ~2 mins
      for (let i = 0; i < 240; i++) {
        if (backup.completed) {
          return resolve()
        } else if (backup.failed) {
          return reject(backup.message || 'Unknown failure reason')
        }
        await new Promise((r) => setTimeout(r, 500))
      }

      Logger.error(`[BackupManager] Backup sqlite timed out`)
      reject('Backup timed out')
    })
  },

  convertToSnakeCase(str) {
    return str.replace(/([A-Z])/g, '_$1').toLowerCase()
  }
}
