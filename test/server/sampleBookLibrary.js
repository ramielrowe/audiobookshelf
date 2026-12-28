const Database = require('../../server/Database')

const DAY = 24 * 60 * 60 * 1000
const BASE_TIME = Date.UTC(2024, 0, 1)

/** @param {number} days */
const day = (days) => new Date(BASE_TIME + days * DAY)

const audioFile = (index) => ({ index, ino: `audio-${index}`, duration: 60, metadata: { filename: `${index}.mp3`, size: 1000 } })

/**
 * Six books chosen to exercise sorting and filtering edge cases: mixed-case and accented names, a title prefix,
 * a non-numeric year and series sequence, tied durations, sizes over 32 bits, and empty or missing values.
 * */
const BOOKS = [
  {
    key: 'apple',
    title: 'Apple Pie',
    titleIgnorePrefix: 'Apple Pie',
    publishedYear: '2001',
    publisher: 'Orchard',
    language: 'English',
    duration: 100,
    audioFiles: [audioFile(1)],
    tags: ['fruit', 'classic'],
    genres: ['Cooking'],
    narrators: ['Nora Reed'],
    chapters: [{ id: 0, start: 0, end: 100, title: 'One' }],
    description: 'About apples',
    coverPath: '/covers/apple.jpg',
    author: 'Jane Adams',
    series: ['The Saga', '1'],
    size: 5000000000,
    addedDay: 3
  },
  {
    key: 'banana',
    title: 'banana split',
    titleIgnorePrefix: 'banana split',
    publishedYear: '1999',
    publisher: 'Orchard',
    language: 'English',
    duration: 200,
    audioFiles: [audioFile(1), audioFile(2)],
    tags: ['fruit'],
    genres: ['Cooking', 'Humor'],
    narrators: ['Nora Reed', 'Omar Day'],
    description: '',
    author: 'bob Baker',
    series: ['The Saga', '2'],
    size: 300,
    addedDay: 1
  },
  {
    key: 'cherry',
    title: 'The Cherry',
    titleIgnorePrefix: 'Cherry, The',
    publishedYear: 'c. 1999',
    language: 'French',
    duration: 300,
    audioFiles: [audioFile(1)],
    tags: ['fruit', 'adult'],
    genres: [],
    narrators: [],
    explicit: true,
    author: 'Jane Adams',
    series: ['The Saga', '10'],
    size: 6000000000,
    addedDay: 5
  },
  {
    key: 'date',
    title: 'Date Night',
    titleIgnorePrefix: 'Date Night',
    ebookFile: { ino: 'ebook-1', ebookFormat: 'epub', metadata: { filename: 'date.epub' } },
    duration: 0,
    tags: ['adult'],
    author: 'Carl Cole',
    series: ['Evenings', '2.5a'],
    size: 100,
    addedDay: 2
  },
  {
    key: 'elder',
    title: 'Elder',
    titleIgnorePrefix: 'Elder',
    publishedYear: '1985',
    duration: 50,
    audioFiles: [audioFile(1)],
    isMissing: true,
    size: 200,
    addedDay: 4
  },
  {
    key: 'zoe',
    title: 'Zoë',
    titleIgnorePrefix: 'Zoë',
    publishedYear: '2010',
    duration: 200,
    audioFiles: [audioFile(1)],
    abridged: true,
    author: 'Zoé Zola',
    libraryFiles: [{ ino: 'supplement-1', isSupplementary: true, metadata: { filename: 'notes.pdf' } }],
    size: 400,
    addedDay: 6
  }
]

/**
 * Create a book library with authors, series, two users and their progress.
 * Timestamps are fixed so that results do not depend on when the test runs.
 */
async function createSampleBookLibrary() {
  const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', settings: {} })
  const folder = await Database.libraryFolderModel.create({ path: '/books', libraryId: library.id })

  const authors = {}
  const series = {}
  const books = {}
  const libraryItems = {}

  for (const { key, author, series: bookSeries, addedDay, size, isMissing = false, libraryFiles = [], ...book } of BOOKS) {
    const createdAt = day(addedDay)
    books[key] = await Database.bookModel.create({ audioFiles: [], tags: [], genres: [], narrators: [], chapters: [], explicit: false, abridged: false, ...book, createdAt, updatedAt: createdAt }, { silent: true })
    libraryItems[key] = await Database.libraryItemModel.create(
      {
        ino: `item-${key}`,
        path: `/books/${key}`,
        relPath: key,
        mediaId: books[key].id,
        mediaType: 'book',
        isFile: false,
        isMissing,
        isInvalid: false,
        // Three different orders, so that a query can't mix up the columns
        mtime: day(100 - addedDay),
        birthtime: day(200 + ((addedDay * 3) % 7)),
        size,
        libraryFiles,
        libraryId: library.id,
        libraryFolderId: folder.id,
        title: book.title,
        titleIgnorePrefix: book.titleIgnorePrefix,
        createdAt,
        updatedAt: createdAt
      },
      { silent: true }
    )

    if (author) {
      authors[author] ??= await Database.authorModel.create({ name: author, lastFirst: Database.authorModel.getLastFirst(author), libraryId: library.id, createdAt, updatedAt: createdAt }, { silent: true })
      await Database.bookAuthorModel.create({ bookId: books[key].id, authorId: authors[author].id })
    }
    if (bookSeries) {
      const [name, sequence] = bookSeries
      series[name] ??= await Database.seriesModel.create({ name, nameIgnorePrefix: name.startsWith('The ') ? `${name.slice(4)}, The` : name, libraryId: library.id, createdAt, updatedAt: createdAt }, { silent: true })
      await Database.bookSeriesModel.create({ bookId: books[key].id, seriesId: series[name].id, sequence })
    }
  }

  const createUser = (username, type, permissions) =>
    Database.userModel.create({
      username,
      pash: '',
      type,
      isActive: true,
      permissions: { accessAllLibraries: true, accessAllTags: true, accessExplicitContent: true, librariesAccessible: [], itemTagsSelected: [], ...permissions },
      bookmarks: [],
      extraData: { seriesHideFromContinueListening: [] }
    })
  const reader = await createUser('reader', 'user', {})
  // Another user's progress must never leak into the reader's results
  const otherUser = await createUser('other', 'user', {})

  const createProgress = (user, key, startedDay, progress) =>
    Database.mediaProgressModel.create(
      {
        userId: user.id,
        mediaItemId: books[key].id,
        mediaItemType: 'book',
        duration: books[key].duration,
        currentTime: 0,
        ebookProgress: 0,
        isFinished: false,
        hideFromContinueListening: false,
        createdAt: day(startedDay),
        updatedAt: day(startedDay + 5),
        ...progress
      },
      { silent: true }
    )
  const progress = {}
  progress.apple = await createProgress(reader, 'apple', 20, { currentTime: 100, isFinished: true, finishedAt: day(40) })
  await createProgress(reader, 'zoe', 22, { currentTime: 200, isFinished: true, finishedAt: day(30) })
  await createProgress(reader, 'cherry', 24, { currentTime: 150 })
  await createProgress(reader, 'date', 21, { ebookProgress: 0.5 })
  await createProgress(otherUser, 'banana', 23, { currentTime: 200, isFinished: true, finishedAt: day(35) })

  return { library, folder, authors, series, books, libraryItems, progress, reader, otherUser }
}

/** Create another library with a book like one in the sample, which must never show up in results for the sample */
async function createOtherBookLibrary() {
  const dates = { createdAt: day(7), updatedAt: day(7) }
  const library = await Database.libraryModel.create({ name: 'Other books', mediaType: 'book', settings: {} })
  const { key, author, series, size, addedDay, ...values } = BOOKS[0]
  const book = await Database.bookModel.create({ explicit: false, abridged: false, ...values, duration: 9999, ...dates }, { silent: true })
  const libraryItem = await Database.libraryItemModel.create({ ino: 'other', path: '/other', relPath: 'other', mediaId: book.id, mediaType: 'book', libraryFiles: [], libraryId: library.id, title: book.title, titleIgnorePrefix: book.title, size: 9000000000, ...dates }, { silent: true })
  const { id: authorId } = await Database.authorModel.create({ name: author, lastFirst: 'Adams, Jane', libraryId: library.id, ...dates }, { silent: true })
  await Database.bookAuthorModel.create({ bookId: book.id, authorId })
  const { id: seriesId } = await Database.seriesModel.create({ name: series[0], nameIgnorePrefix: 'Saga, The', libraryId: library.id, ...dates }, { silent: true })
  await Database.bookSeriesModel.create({ bookId: book.id, seriesId, sequence: '1' })
  return { library, book, libraryItem }
}

module.exports = { createSampleBookLibrary, createOtherBookLibrary, day }
