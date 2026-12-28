const { expect } = require('chai')

const Database = require('../../../../server/Database')
const libraryItemsPodcastFilters = require('../../../../server/utils/queries/libraryItemsPodcastFilters')
const { setupTestDatabase, teardownTestDatabase } = require('../../testDatabase')
const { createSamplePodcastLibrary, createOtherPodcastLibrary } = require('../../samplePodcastLibrary')

describe('libraryItemsPodcastFilters', () => {
  /** @type {Awaited<ReturnType<typeof createSamplePodcastLibrary>>} */
  let sample

  beforeEach(async () => {
    global.ServerSettings = { sortingIgnorePrefix: false }
    await setupTestDatabase()
    libraryItemsPodcastFilters.clearCountCache('test', 'beforeEach')
    sample = await createSamplePodcastLibrary()
    await createOtherPodcastLibrary()
  })

  afterEach(teardownTestDatabase)

  function setPermissions(permissions) {
    sample.listener.permissions = { ...sample.listener.permissions, ...permissions }
  }

  describe('getFilteredLibraryItems', () => {
    async function query({ filter = null, value = null, sort = 'media.metadata.title', desc = false, include = [], limit = 20, offset = 0 } = {}) {
      const { libraryItems, count } = await libraryItemsPodcastFilters.getFilteredLibraryItems(sample.library.id, sample.listener, filter, value, sort, desc, include, limit, offset)
      return { libraryItems, count, titles: libraryItems.map((li) => li.media.title) }
    }

    const ascending = {
      'media.metadata.title': ['Alpha Cast', 'beta talk', 'The Show'],
      addedAt: ['beta talk', 'The Show', 'Alpha Cast'],
      size: ['The Show', 'Alpha Cast', 'beta talk'],
      birthtimeMs: ['The Show', 'Alpha Cast', 'beta talk'],
      mtimeMs: ['Alpha Cast', 'The Show', 'beta talk'],
      'media.metadata.author': ['beta talk', 'Alpha Cast', 'The Show'],
      'media.numTracks': ['The Show', 'beta talk', 'Alpha Cast']
    }
    for (const [sort, titles] of Object.entries(ascending)) {
      it(`orders by ${sort}`, async () => {
        expect((await query({ sort })).titles).to.deep.equal(titles)
        expect((await query({ sort, desc: true })).titles).to.deep.equal([...titles].reverse())
      })
    }

    it('orders by title without its prefix when the server ignores prefixes', async () => {
      global.ServerSettings.sortingIgnorePrefix = true
      await sample.podcasts.alpha.update({ titleIgnorePrefix: 'zeta' })
      await sample.podcasts.beta.update({ titleIgnorePrefix: 'mango' })
      expect((await query()).titles).to.deep.equal(['beta talk', 'The Show', 'Alpha Cast'])
    })

    it('returns every podcast when the order is random', async () => {
      expect((await query({ sort: 'random' })).titles).to.have.members(ascending['media.metadata.title'])
    })

    // prettier-ignore
    const cases = [
      ['genres', 'News', ['Alpha Cast', 'beta talk']],
      ['genres', 'news', []],
      ['tags', 'daily', ['Alpha Cast']],
      ['languages', 'French', ['beta talk']],
      ['explicit', null, ['beta talk']],
      ['issues', null, ['The Show']],
      ['feed-open', null, []]
    ]
    for (const [filter, value, titles] of cases) {
      it(`matches ${filter}${value ? ` "${value}"` : ''}`, async () => {
        const result = await query({ filter, value })
        expect(result.titles).to.deep.equal(titles)
        expect(result.count).to.equal(titles.length)
      })
    }

    it('matches podcasts with an open feed, and returns the feed', async () => {
      await Database.feedModel.create({ slug: 'alpha', entityType: 'libraryItem', entityId: sample.libraryItems.alpha.id, feedURL: '/feed/alpha', title: 'Alpha' })
      const { libraryItems, titles } = await query({ filter: 'feed-open', include: ['rssfeed'] })
      expect(titles).to.deep.equal(['Alpha Cast'])
      expect(libraryItems[0].rssFeed.slug).to.equal('alpha')
    })

    it('counts every match but returns one page', async () => {
      const { titles, count } = await query({ limit: 1, offset: 1 })
      expect(titles).to.deep.equal(['beta talk'])
      expect(count).to.equal(3)
    })

    it('counts unfinished episodes', async () => {
      const { libraryItems } = await query({ include: ['numepisodesincomplete'] })
      expect(libraryItems.map((li) => li.numEpisodesIncomplete)).to.deep.equal([1, 1, 0])
    })

    it('hides explicit podcasts', async () => {
      setPermissions({ accessExplicitContent: false })
      expect((await query()).titles).to.deep.equal(['Alpha Cast', 'The Show'])
    })

    it('applies tag permissions', async () => {
      setPermissions({ accessAllTags: false, itemTagsSelected: ['adult'] })
      expect((await query()).titles).to.deep.equal(['beta talk'])
      setPermissions({ selectedTagsNotAccessible: true })
      expect((await query()).titles).to.deep.equal(['Alpha Cast', 'The Show'])
      setPermissions({ selectedTagsNotAccessible: false, itemTagsSelected: [] })
      expect((await query()).titles).to.deep.equal([])
    })
  })

  describe('getFilteredPodcastEpisodes', () => {
    async function query({ filter = null, value = null, sort = 'createdAt', desc = false, limit = 20, offset = 0, isHomePage = false } = {}) {
      const { libraryItems, count } = await libraryItemsPodcastFilters.getFilteredPodcastEpisodes(sample.library.id, sample.listener, filter, value, sort, desc, limit, offset, isHomePage)
      return { count, titles: libraryItems.map((li) => li.recentEpisode.title) }
    }

    it('orders by the date added', async () => {
      expect(await query()).to.deep.equal({ count: 3, titles: ['Pilot', 'pilot light', 'Second Helping'] })
      expect((await query({ desc: true, limit: 2 })).titles).to.deep.equal(['Second Helping', 'pilot light'])
    })

    it("filters and orders by the user's own progress", async () => {
      expect(await query({ filter: 'progress', value: 'in-progress', sort: 'progress', desc: true })).to.deep.equal({ count: 2, titles: ['Second Helping', 'pilot light'] })
      expect(await query({ filter: 'progress', value: 'in-progress', sort: 'progress' })).to.deep.equal({ count: 2, titles: ['pilot light', 'Second Helping'] })
      expect(await query({ filter: 'progress', value: 'finished', sort: 'progress' })).to.deep.equal({ count: 1, titles: ['Pilot'] })
    })

    it('leaves out episodes hidden from continue listening on the home page only', async () => {
      await Database.mediaProgressModel.update({ hideFromContinueListening: true }, { where: { mediaItemId: sample.episodes.b1.id } })
      const options = { filter: 'progress', value: 'in-progress', sort: 'progress' }
      expect((await query({ ...options, isHomePage: true })).titles).to.deep.equal(['Second Helping'])
      expect((await query(options)).titles).to.have.length(2)
    })

    it('hides episodes of podcasts the user cannot access', async () => {
      setPermissions({ accessAllTags: false, itemTagsSelected: ['news'] })
      expect((await query({ filter: 'progress', value: 'in-progress', sort: 'progress' })).titles).to.deep.equal(['Second Helping'])
    })
  })

  describe('getRecentEpisodes', () => {
    it('returns unfinished episodes, latest published first', async () => {
      const episodes = await libraryItemsPodcastFilters.getRecentEpisodes(sample.listener, sample.library, 10, 0)
      expect(episodes.map((ep) => ep.title)).to.deep.equal(['pilot light', 'Second Helping'])
      expect(episodes[0].podcast.metadata.title).to.equal('beta talk')
    })

    it('hides episodes of podcasts the user cannot access', async () => {
      setPermissions({ accessExplicitContent: false })
      const episodes = await libraryItemsPodcastFilters.getRecentEpisodes(sample.listener, sample.library, 10, 0)
      expect(episodes.map((ep) => ep.title)).to.deep.equal(['Second Helping'])
    })
  })

  describe('library stats', () => {
    it('totals size, duration, episodes and podcasts as numbers', async () => {
      expect(await libraryItemsPodcastFilters.getPodcastLibraryStats(sample.library.id)).to.deep.equal({
        totalDuration: 1300.5,
        numAudioFiles: 3,
        totalItems: 3,
        totalSize: 11000000100
      })
    })

    it('returns zeros for an empty library', async () => {
      const empty = await Database.libraryModel.create({ name: 'Empty', mediaType: 'podcast', settings: {} })
      expect(await libraryItemsPodcastFilters.getPodcastLibraryStats(empty.id)).to.deep.equal({ totalDuration: 0, numAudioFiles: 0, totalItems: 0, totalSize: 0 })
    })

    it('counts podcasts per genre', async () => {
      expect(await libraryItemsPodcastFilters.getGenresWithCount(sample.library.id)).to.deep.equal([
        { genre: 'News', count: 2 },
        { genre: 'Comedy', count: 1 }
      ])
    })

    it('lists the longest podcasts', async () => {
      expect(await libraryItemsPodcastFilters.getLongestPodcasts(sample.library.id, 2)).to.deep.equal([
        { id: sample.libraryItems.beta.id, title: 'beta talk', duration: 1000 },
        { id: sample.libraryItems.alpha.id, title: 'Alpha Cast', duration: 300.5 }
      ])
    })
  })
})
