const Database = require('../../server/Database')
const { day } = require('./sampleBookLibrary')

const PODCASTS = [
  {
    key: 'alpha',
    title: 'Alpha Cast',
    titleIgnorePrefix: 'Alpha Cast',
    author: 'Zed Host',
    itunesId: '1111',
    itunesArtistId: '9001',
    language: 'English',
    tags: ['news', 'daily'],
    genres: ['News'],
    size: 5000000000,
    addedDay: 3,
    episodes: [
      { key: 'a1', title: 'Pilot', duration: 100.5, addedDay: 10 },
      { key: 'a2', title: 'Second Helping', duration: 200, addedDay: 12 }
    ]
  },
  {
    key: 'beta',
    title: 'beta talk',
    titleIgnorePrefix: 'beta talk',
    author: 'amy Host',
    itunesId: '2222',
    language: 'French',
    tags: ['adult'],
    genres: ['News', 'Comedy'],
    explicit: true,
    size: 6000000000,
    addedDay: 1,
    episodes: [{ key: 'b1', title: 'pilot light', duration: 1000, addedDay: 11 }]
  },
  {
    key: 'show',
    title: 'The Show',
    titleIgnorePrefix: 'Show, The',
    author: null,
    tags: [],
    genres: [],
    size: 100,
    isInvalid: true,
    addedDay: 2,
    episodes: []
  }
]

/**
 * Create a podcast library with episodes, two users and their progress.
 * Timestamps are fixed so that results do not depend on when the test runs.
 */
async function createSamplePodcastLibrary() {
  const library = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast', settings: {} })
  const folder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: library.id })

  const podcasts = {}
  const episodes = {}
  const libraryItems = {}

  for (const { key, episodes: podcastEpisodes, size, addedDay, isInvalid = false, ...podcast } of PODCASTS) {
    const createdAt = day(addedDay)
    podcasts[key] = await Database.podcastModel.create({ explicit: false, ...podcast, numEpisodes: podcastEpisodes.length, createdAt, updatedAt: createdAt }, { silent: true })
    libraryItems[key] = await Database.libraryItemModel.create(
      {
        ino: `item-${key}`,
        path: `/podcasts/${key}`,
        relPath: key,
        mediaId: podcasts[key].id,
        mediaType: 'podcast',
        isFile: false,
        isMissing: false,
        isInvalid,
        // Three different orders, so that a query can't mix up the columns
        mtime: day(100 - addedDay),
        birthtime: day(200 + ((addedDay + 1) % 3)),
        size,
        libraryFiles: [],
        libraryId: library.id,
        libraryFolderId: folder.id,
        title: podcast.title,
        titleIgnorePrefix: podcast.titleIgnorePrefix,
        createdAt,
        updatedAt: createdAt
      },
      { silent: true }
    )
    for (const { key: episodeKey, title, duration, addedDay } of podcastEpisodes) {
      const createdAt = day(addedDay)
      episodes[episodeKey] = await Database.podcastEpisodeModel.create(
        {
          title,
          podcastId: podcasts[key].id,
          audioFile: { index: 1, ino: `audio-${episodeKey}`, duration, metadata: { filename: `${episodeKey}.mp3`, size: 1000 } },
          chapters: [],
          // Deliberately the reverse of the added order
          publishedAt: day(100 - addedDay),
          createdAt,
          updatedAt: createdAt
        },
        { silent: true }
      )
    }
  }

  const createUser = (username) =>
    Database.userModel.create({
      username,
      pash: '',
      type: 'user',
      isActive: true,
      permissions: { accessAllLibraries: true, accessAllTags: true, accessExplicitContent: true, librariesAccessible: [], itemTagsSelected: [] },
      bookmarks: [],
      extraData: {}
    })
  const listener = await createUser('listener')
  // Another user's progress must never leak into the listener's results
  const otherUser = await createUser('other-listener')

  const createProgress = (user, key, updatedDay, progress) =>
    Database.mediaProgressModel.create(
      {
        userId: user.id,
        mediaItemId: episodes[key].id,
        mediaItemType: 'podcastEpisode',
        podcastId: episodes[key].podcastId,
        duration: episodes[key].audioFile.duration,
        currentTime: 0,
        isFinished: false,
        hideFromContinueListening: false,
        createdAt: day(20),
        updatedAt: day(updatedDay),
        ...progress
      },
      { silent: true }
    )
  await createProgress(listener, 'a1', 30, { currentTime: 100, isFinished: true, finishedAt: day(30) })
  await createProgress(listener, 'a2', 32, { currentTime: 50 })
  await createProgress(listener, 'b1', 31, { currentTime: 60 })
  await createProgress(otherUser, 'a2', 33, { currentTime: 200, isFinished: true, finishedAt: day(33) })

  // Filters read progress from the loaded user
  listener.mediaProgresses = await Database.mediaProgressModel.findAll({ where: { userId: listener.id } })

  return { library, folder, podcasts, episodes, libraryItems, listener, otherUser }
}

/** Create another library with a podcast like one in the sample, which must never show up in results for the sample */
async function createOtherPodcastLibrary() {
  const dates = { createdAt: day(13), updatedAt: day(13) }
  const library = await Database.libraryModel.create({ name: 'Other podcasts', mediaType: 'podcast', settings: {} })
  const { key, episodes, size, addedDay, ...values } = PODCASTS[0]
  const podcast = await Database.podcastModel.create({ explicit: false, ...values, numEpisodes: 1, ...dates }, { silent: true })
  await Database.libraryItemModel.create({ ino: 'other', path: '/other', relPath: 'other', mediaId: podcast.id, mediaType: 'podcast', libraryFiles: [], libraryId: library.id, title: podcast.title, titleIgnorePrefix: podcast.title, size: 9000000000, ...dates }, { silent: true })
  await Database.podcastEpisodeModel.create({ title: 'Pilot', podcastId: podcast.id, audioFile: { index: 1, ino: 'other', duration: 9999, metadata: { filename: 'other.mp3', size: 1000 } }, chapters: [], publishedAt: day(99), ...dates }, { silent: true })
}

module.exports = { createSamplePodcastLibrary, createOtherPodcastLibrary }
