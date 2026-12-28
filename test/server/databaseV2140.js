const schemaV2140 = require('./schemaV2140')
const { databasePath, withDatabaseFile } = require('./fileDatabase')

const NOW = '2024-01-01 00:00:00.000 +00:00'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ids = { library: uuid(1), folder: uuid(2), user: uuid(3), book: uuid(4), bookItem: uuid(5), author: uuid(6), otherAuthor: uuid(7), series: uuid(8), podcast: uuid(9), podcastItem: uuid(10), progress: uuid(11) }

/** Create the database file of a v2.14.0 server, which is older than all migrations */
async function createV2140Database() {
  await withDatabaseFile(databasePath(), async (db) => {
    for (const sql of schemaV2140) await db.run(sql)

    const insert = (table, row) => {
      const columns = Object.keys(row)
      return db.run(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row))
    }
    const dates = { createdAt: NOW, updatedAt: NOW }
    await insert('migrationsMeta', { key: 'version', value: '2.14.0' })
    await insert('migrationsMeta', { key: 'maxVersion', value: '2.14.0' })
    await insert('settings', { key: 'server-settings', value: JSON.stringify({ id: 'server-settings', version: '2.14.0', buildNumber: 1, tokenSecret: 'secret' }), ...dates })
    await insert('users', { id: ids.user, username: 'root', type: 'root', isActive: 1, permissions: '{}', bookmarks: '[]', extraData: '{}', ...dates })
    await insert('libraries', { id: ids.library, name: 'Library', mediaType: 'book', settings: '{}', ...dates })
    await insert('libraryFolders', { id: ids.folder, path: '/books', libraryId: ids.library, ...dates })
    await insert('books', { id: ids.book, title: 'The Book', titleIgnorePrefix: 'Book, The', duration: 100, tags: '["tag"]', genres: '[]', narrators: '[]', audioFiles: '[]', chapters: '[]', ...dates })
    await insert('podcasts', { id: ids.podcast, title: 'Podcast', titleIgnorePrefix: 'Podcast', tags: '[]', genres: '[]', ...dates })
    for (const n of [1, 2]) await insert('podcastEpisodes', { id: uuid(20 + n), title: `Episode ${n}`, podcastId: ids.podcast, audioFile: '{}', chapters: '[]', ...dates })
    const item = { libraryId: ids.library, libraryFolderId: ids.folder, libraryFiles: '[]', size: 5000000000, ...dates }
    await insert('libraryItems', { id: ids.bookItem, mediaId: ids.book, mediaType: 'book', path: '/books/1', ...item })
    await insert('libraryItems', { id: ids.podcastItem, mediaId: ids.podcast, mediaType: 'podcast', path: '/books/2', ...item })
    await insert('authors', { id: ids.author, name: 'Jane Adams', lastFirst: 'Adams, Jane', libraryId: ids.library, ...dates })
    await insert('authors', { id: ids.otherAuthor, name: 'Bob Baker', lastFirst: 'Baker, Bob', libraryId: ids.library, ...dates })
    await insert('bookAuthors', { id: uuid(30), bookId: ids.book, authorId: ids.author, createdAt: '2024-01-02 00:00:00.000 +00:00' })
    await insert('bookAuthors', { id: uuid(31), bookId: ids.book, authorId: ids.otherAuthor, createdAt: '2024-01-01 00:00:00.000 +00:00' })
    await insert('series', { id: ids.series, name: 'Series', nameIgnorePrefix: 'Series', libraryId: ids.library, ...dates })
    await insert('bookSeries', { id: uuid(32), bookId: ids.book, seriesId: ids.series, sequence: '1', createdAt: NOW })
    await insert('mediaProgresses', { id: ids.progress, userId: ids.user, mediaItemId: ids.book, mediaItemType: 'book', currentTime: 12.5, isFinished: 0, extraData: '{}', ...dates })
  })
}

module.exports = { createV2140Database, ids }
