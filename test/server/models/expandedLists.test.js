const { expect } = require('chai')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const ApiKeyController = require('../../../server/controllers/ApiKeyController')
const CustomMetadataProviderController = require('../../../server/controllers/CustomMetadataProviderController')
const SearchController = require('../../../server/controllers/SearchController')
const UserController = require('../../../server/controllers/UserController')
const libraryHelpers = require('../../../server/utils/libraryHelpers')
const libraryItemsBookFilters = require('../../../server/utils/queries/libraryItemsBookFilters')
const libraryItemsPodcastFilters = require('../../../server/utils/queries/libraryItemsPodcastFilters')
const seriesFilters = require('../../../server/utils/queries/seriesFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../testDatabase')
const { createSampleBookLibrary, day } = require('../sampleBookLibrary')
const { createSamplePodcastLibrary } = require('../samplePodcastLibrary')

describe('playlists, collections and other lists of items', () => {
  /** @type {Awaited<ReturnType<typeof createSampleBookLibrary>>} */
  let sample
  let podcasts

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    Database.serverSettings = global.ServerSettings
    await setupTestDatabase()
    for (const method of ['info', 'error']) sinon.stub(Logger, method)
    sample = await createSampleBookLibrary()
    podcasts = await createSamplePodcastLibrary()
  })

  afterEach(async () => {
    sinon.restore()
    Database.serverSettings = null
    await teardownTestDatabase()
  })

  async function createPlaylist(name, mediaItems) {
    const playlist = await Database.playlistModel.create({ name, userId: sample.reader.id, libraryId: sample.library.id })
    // Save them in another order than they are listed
    const rows = mediaItems.map((item, index) => ({ playlistId: playlist.id, mediaItemId: item.id, mediaItemType: item.podcastId ? 'podcastEpisode' : 'book', order: index + 1 }))
    await Database.playlistMediaItemModel.bulkCreate(rows.reverse())
    return playlist
  }

  it('lists playlists with books and podcast episodes in their order', async () => {
    const { apple, zoe } = sample.books
    const { a1, b1 } = podcasts.episodes
    await createPlaylist('Second', [b1, a1])
    await createPlaylist('First', [zoe, a1, apple])

    const playlists = await Database.playlistModel.getOldPlaylistsForUserAndLibrary(sample.reader.id, sample.library.id)
    expect(playlists.map((playlist) => playlist.name)).to.deep.equal(['First', 'Second'])
    const [first, second] = playlists.map((playlist) => playlist.items)
    expect(first.map((item) => item.episode?.title || item.libraryItem.media.metadata.title)).to.deep.equal([zoe.title, a1.title, apple.title])
    expect(second.map((item) => item.episodeId)).to.deep.equal([b1.id, a1.id])
    expect(first[1].libraryItem.media.metadata.title).to.be.a('string')
  })

  it('finds the playlists that have an item, with all of their items', async () => {
    const { apple, zoe, date } = sample.books
    const { a1 } = podcasts.episodes
    await createPlaylist('Both', [zoe, a1, apple])
    await createPlaylist('Episode', [a1])
    await createPlaylist('Neither', [date])

    const playlists = await Database.playlistModel.getPlaylistsForMediaItemIds([apple.id, a1.id])
    expect(playlists.map((playlist) => playlist.name)).to.have.members(['Both', 'Episode'])
    const both = playlists.find((playlist) => playlist.name === 'Both')
    expect(both.playlistMediaItems.map((item) => item.mediaItem.title)).to.deep.equal([zoe.title, a1.title, apple.title])
    expect(both.playlistMediaItems[1].mediaItem.podcast.libraryItem.id).to.be.a('string')
  })

  it('lists authors and series in the order they were added to a book', async () => {
    const { library, reader } = sample
    const book = await Database.bookModel.create({ title: 'Shared', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const libraryItem = await Database.libraryItemModel.create({ mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFiles: [], title: 'Shared' })
    const names = ['First', 'Second', 'Third']
    const authors = await Database.authorModel.bulkCreate(names.map((name) => ({ name, lastFirst: name, libraryId: library.id })))
    const series = await Database.seriesModel.bulkCreate(names.map((name) => ({ name, nameIgnorePrefix: name, libraryId: library.id })))
    for (const index of [2, 0, 1]) {
      await Database.bookAuthorModel.create({ bookId: book.id, authorId: authors[index].id, createdAt: day(index + 1) }, { silent: true })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series[index].id, sequence: '1', createdAt: day(index + 1) }, { silent: true })
    }
    const collection = await Database.collectionModel.create({ name: 'Collection', libraryId: library.id })
    await Database.collectionBookModel.create({ collectionId: collection.id, bookId: book.id, order: 1 })
    const playlist = await createPlaylist('Playlist', [book])

    const collapsed = await libraryHelpers.handleCollapseSubseries({ minified: true, include: [] }, series[0].id, reader, library)
    const { series: filteredSeries } = await seriesFilters.getFilteredSeries(library, reader, null, 'name', false, [], 100, 0)
    const lists = {
      collections: (await Database.collectionModel.getOldCollectionsJsonExpanded(null, library.id))[0].books[0].media.metadata,
      'collection by id': (await Database.collectionModel.getExpandedById(collection.id)).books[0],
      'collection books': (await collection.getBooksExpandedWithLibraryItem())[0],
      'collection items': (await libraryItemsBookFilters.getLibraryItemsForCollection({ books: [libraryItem.id] }))[0].media,
      playlists: (await Database.playlistModel.getOldPlaylistsForUserAndLibrary(reader.id))[0].items[0].libraryItem.media.metadata,
      'playlist by id': (await playlist.getMediaItemsExpandedWithLibraryItem())[0].mediaItem,
      series: (await series[0].getBooksExpandedWithLibraryItem())[0],
      author: (await Database.authorModel.getAllLibraryItemsForAuthor(authors[0].id))[0].media,
      search: (await libraryItemsBookFilters.search(reader, library, 'Shared', 10, 0)).book[0].libraryItem.media.metadata
    }
    const actual = {}
    for (const [name, item] of Object.entries(lists)) actual[name] = [item.authors.map((author) => author.name), item.series.map((series) => series.name)]
    expect(actual).to.deep.equal(Object.fromEntries(Object.keys(lists).map((name) => [name, [names, names]])))

    expect(collapsed[0].media.metadata.authorName).to.equal('First, Second, Third')
    expect(filteredSeries.find((series) => series.name === 'First').books[0].media.metadata.authorName).to.equal('First, Second, Third')
  })

  it('lists users, API keys and metadata providers in the order they were added', async () => {
    await Database.userModel.destroy({ where: {} })
    const names = ['first', 'second', 'third', 'fourth']
    // The ids sort the other way around
    const ids = names.map((_, index) => `${9 - index}0000000-0000-4000-8000-000000000000`)
    const users = []
    for (const [index, name] of names.entries()) {
      const times = { createdAt: day(index + 1), updatedAt: day(index + 1) }
      users.push(await Database.userModel.create({ id: ids[index], username: name, type: 'user', ...times }, { silent: true }))
      await Database.apiKeyModel.create({ id: ids[index], name, userId: ids[index], ...times }, { silent: true })
      await Database.customMetadataProviderModel.create({ id: ids[index], name, mediaType: 'book', url: 'http://provider', ...times }, { silent: true })
    }
    // Postgres moves a row when it is updated
    await users[0].update({ lastSeen: Date.now() })
    await Database.apiKeyModel.update({ description: 'Changed' }, { where: { id: ids[0] } })
    await Database.customMetadataProviderModel.update({ url: 'http://changed' }, { where: { id: ids[0] } })

    const getJson = async (controller, method) => {
      const res = { json: sinon.spy() }
      await controller[method]({ user: { isAdminOrUp: true }, query: {} }, res)
      return res.json.firstCall.args[0]
    }
    const lists = {
      users: (await getJson(UserController, 'findAll')).users.map((user) => user.username),
      'minified users': (await Database.userModel.getMinifiedUserObjects()).map((user) => user.username),
      'API keys': (await getJson(ApiKeyController, 'getAll')).apiKeys.map((apiKey) => apiKey.name),
      providers: (await getJson(CustomMetadataProviderController, 'getAll')).providers.map((provider) => provider.name),
      'providers for books': (await Database.customMetadataProviderModel.getForClientByMediaType('book')).map((provider) => provider.name),
      'providers for search': (await getJson(SearchController, 'getAllProviders')).providers.books.map((provider) => provider.text).filter((name) => names.includes(name))
    }
    expect(lists).to.deep.equal(Object.fromEntries(Object.keys(lists).map((name) => [name, names])))
  })

  it('lists podcast episodes in the order they were added', async () => {
    const { library } = podcasts
    const podcast = await Database.podcastModel.create({ title: 'Ordered', tags: [], genres: [] })
    const libraryItem = await Database.libraryItemModel.create({ mediaId: podcast.id, mediaType: 'podcast', libraryId: library.id, libraryFiles: [], title: 'Ordered' })
    const titles = ['Ordered 1', 'Ordered 2', 'Ordered 3', 'Ordered 4']
    const episodes = []
    for (const [index, title] of titles.entries()) {
      const id = `${9 - index}0000000-0000-4000-8000-000000000000`
      episodes.push(await Database.podcastEpisodeModel.create({ id, title, podcastId: podcast.id, audioFile: { metadata: { filename: '1.mp3' } }, chapters: [], createdAt: day(index + 1), updatedAt: day(index + 1) }, { silent: true }))
    }
    // Postgres moves a row when it is updated
    await episodes[0].update({ description: 'Changed' })

    const getTitles = (media) => media.podcastEpisodes.map((episode) => episode.title)
    const lists = {
      'all items': getTitles((await Database.libraryItemModel.findAllExpandedWhere({ id: libraryItem.id }))[0].media),
      'item by id': getTitles((await Database.libraryItemModel.getExpandedById(libraryItem.id)).media),
      'one item': getTitles((await Database.libraryItemModel.findOneExpanded({ id: libraryItem.id })).media),
      media: getTitles(await libraryItem.getMediaExpanded()),
      search: (await libraryItemsPodcastFilters.search(sample.reader, library, 'Ordered', 10, 0)).episodes.map((match) => match.libraryItem.recentEpisode.title)
    }
    expect(lists).to.deep.equal(Object.fromEntries(Object.keys(lists).map((name) => [name, titles])))
  })
})
