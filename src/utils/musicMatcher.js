// Multi-source open/public music metadata matcher + playable source resolver.
// Primary:  iTunes Search API (free, public, NO API key, CORS *, huge global + Indian catalog)
// Fallback: MusicBrainz public WS/2 API (CC0 data, NO API key, CORS *, rate-limited >= 1.15s)
// Playback: Existing Dhun local catalog + optional existing YouTube search helper.
// Does NOT invent songs, bypass auth, or download copyrighted audio.

import { computeTokenSimilarity, normalizeForMatch } from './instagramMusicParser.js'

const ITUNES_SEARCH_API = 'https://itunes.apple.com/search'
const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2/recording/'
const MIN_MB_INTERVAL_MS = 1150

let lastMbRequestTime = 0

async function waitForMbRateLimit(signal) {
  const now = Date.now()
  const elapsed = now - lastMbRequestTime
  if (elapsed < MIN_MB_INTERVAL_MS) {
    const waitMs = MIN_MB_INTERVAL_MS - elapsed
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, waitMs)
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new Error('Matching cancelled.'))
          },
          { once: true }
        )
      }
    })
  }
  lastMbRequestTime = Date.now()
}

function escapeLuceneTerm(str) {
  return String(str || '').replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1').trim()
}

/**
 * Compute character bigram Dice coefficient (0..1) so 1-2 char OCR typos
 * like "Blindng Lights" still match "Blinding Lights" accurately.
 */
function computeBigramSimilarity(a, b) {
  const s1 = normalizeForMatch(a).replace(/\s+/g, '')
  const s2 = normalizeForMatch(b).replace(/\s+/g, '')
  if (!s1 || !s2) return 0
  if (s1 === s2) return 1
  if (s1.length < 2 || s2.length < 2) return 0

  const bigrams = new Map()
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2)
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1)
  }

  let matches = 0
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2)
    const count = bigrams.get(bg) || 0
    if (count > 0) {
      bigrams.set(bg, count - 1)
      matches++
    }
  }
  return (2 * matches) / ((s1.length - 1) + (s2.length - 1))
}

/**
 * Compute a smart ranking score (0..100) comparing query vs candidate track.
 * Uses both token Jaccard and character bigram similarity to tolerate OCR typos.
 * Favors exact original tracks over remixes/covers/karaoke/slowed versions unless queried.
 */
function scoreCandidate({ queryTitle, queryArtist, candTitle, candArtist, baseScore = 80 }) {
  const tokenTitleSim = computeTokenSimilarity(queryTitle, candTitle)
  const bigramTitleSim = computeBigramSimilarity(queryTitle, candTitle)
  let effectiveTitleSim = Math.max(tokenTitleSim, bigramTitleSim)

  const normQueryTitle = normalizeForMatch(queryTitle)
  const normCandTitle = normalizeForMatch(candTitle)
  const normQueryArtist = normalizeForMatch(queryArtist)

  const tokenArtistSim = normQueryArtist ? computeTokenSimilarity(queryArtist, candArtist) : 0.6
  const bigramArtistSim = normQueryArtist ? computeBigramSimilarity(queryArtist, candArtist) : 0.6
  let artistSim = Math.max(tokenArtistSim, bigramArtistSim)
  // If candidate lists featured/composer artists containing our queried artist (e.g. "Pritam, Arijit Singh")
  if (normQueryArtist.length >= 3 && normalizeForMatch(candArtist).includes(normQueryArtist)) {
    artistSim = Math.max(artistSim, 0.88)
  }

  // Check substring containment for soundtrack titles like `Kesariya (From "Brahmastra")`
  const titleContained =
    normQueryTitle.length >= 3 &&
    (normCandTitle.includes(normQueryTitle) || normQueryTitle.includes(normCandTitle))

  if (titleContained && effectiveTitleSim < 0.8) {
    effectiveTitleSim = 0.8
  }

  let score = normQueryArtist
    ? effectiveTitleSim * 52 + artistSim * 36 + (baseScore / 100) * 12
    : effectiveTitleSim * 82 + (baseScore / 100) * 18

  // Exact normalized title bonus
  if (normQueryTitle && normCandTitle === normQueryTitle) {
    score += 8
  }

  // Penalize remix/karaoke/tribute/cover/instrumental/slowed if user didn't search for them
  const unwantedRe = /\b(remix|karaoke|instrumental|tribute|cover|sped up|slowed|reverb|lofi flip|8d audio|ringtone|acoustic cover)\b/i
  if (unwantedRe.test(candTitle) && !unwantedRe.test(queryTitle)) {
    score -= 18
  }

  return Math.max(0, Math.min(100, Math.round(score)))
}

/**
 * Search Apple's free public iTunes Search API (no API key, CORS-enabled).
 * Returns high-accuracy song title, artist, album, and cover artwork.
 */
export async function searchItunesMusic(title, artist = '', options = {}) {
  const { limit = 6, signal } = options
  const cleanTitle = (title || '').trim()
  const cleanArtist = (artist || '').trim()
  const term = [cleanTitle, cleanArtist].filter(Boolean).join(' ').trim()
  if (!term) return []

  const url = `${ITUNES_SEARCH_API}?term=${encodeURIComponent(term)}&media=music&entity=song&limit=${limit}`
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal
  })

  if (!response.ok) {
    throw new Error(`iTunes lookup failed (HTTP ${response.status})`)
  }

  const data = await response.json()
  const items = Array.isArray(data?.results) ? data.results : []

  return items
    .filter((item) => item?.trackName && item?.artistName)
    .map((item) => {
      const confidence = scoreCandidate({
        queryTitle: cleanTitle,
        queryArtist: cleanArtist,
        candTitle: item.trackName,
        candArtist: item.artistName,
        baseScore: 88
      })
      const artwork = typeof item.artworkUrl100 === 'string'
        ? item.artworkUrl100.replace('100x100bb', '600x600bb')
        : null

      return {
        source: 'itunes',
        itunesTrackId: item.trackId || null,
        musicBrainzId: null,
        externalUrl: item.trackViewUrl || null,
        title: item.trackName,
        artist: item.artistName,
        album: item.collectionName || '',
        artwork,
        confidence
      }
    })
    .sort((a, b) => b.confidence - a.confidence)
}

/**
 * Search MusicBrainz public WS/2 recordings (CC0 open database, rate-limited >= 1.15s).
 */
export async function searchMusicBrainz(title, artist = '', options = {}) {
  const { limit = 5, signal } = options
  const cleanTitle = (title || '').trim()
  const cleanArtist = (artist || '').trim()
  if (!cleanTitle) return []

  const parts = [`recording:"${escapeLuceneTerm(cleanTitle)}"`]
  if (cleanArtist) {
    parts.push(`artist:"${escapeLuceneTerm(cleanArtist)}"`)
  }
  const query = parts.join(' AND ')
  const url = `${MUSICBRAINZ_API}?query=${encodeURIComponent(query)}&fmt=json&limit=${limit}`

  await waitForMbRateLimit(signal)

  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal
  })

  if (response.status === 503 || response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 1600))
    lastMbRequestTime = Date.now()
    const retryResp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal
    })
    if (!retryResp.ok) {
      throw new Error(`MusicBrainz temporarily busy (HTTP ${retryResp.status})`)
    }
    const retryData = await retryResp.json()
    return rankMusicBrainzResults(retryData.recordings || [], cleanTitle, cleanArtist)
  }

  if (!response.ok) {
    throw new Error(`MusicBrainz request failed (HTTP ${response.status})`)
  }

  const data = await response.json()
  return rankMusicBrainzResults(data.recordings || [], cleanTitle, cleanArtist)
}

function rankMusicBrainzResults(recordings, queryTitle, queryArtist) {
  return recordings
    .map((rec) => {
      const mbTitle = rec.title || ''
      const artistCredit = Array.isArray(rec['artist-credit'])
        ? rec['artist-credit'].map((c) => c.name || c.artist?.name || '').filter(Boolean).join(', ')
        : ''
      const album = Array.isArray(rec.releases) && rec.releases.length > 0 ? rec.releases[0].title || '' : ''
      const mbScore = typeof rec.score === 'number' ? rec.score : 0

      const confidence = scoreCandidate({
        queryTitle,
        queryArtist,
        candTitle: mbTitle,
        candArtist: artistCredit,
        baseScore: mbScore
      })

      return {
        source: 'musicbrainz',
        musicBrainzId: rec.id,
        musicBrainzUrl: rec.id ? `https://musicbrainz.org/recording/${rec.id}` : null,
        externalUrl: rec.id ? `https://musicbrainz.org/recording/${rec.id}` : null,
        title: mbTitle,
        artist: artistCredit,
        album,
        artwork: null,
        confidence
      }
    })
    .sort((a, b) => b.confidence - a.confidence)
}

/**
 * Combined accurate metadata search across iTunes Search (primary) and MusicBrainz (fallback/supplement).
 */
export async function searchAccurateMetadata(title, artist = '', options = {}) {
  const { limit = 5, signal } = options
  const combined = []
  const errors = []

  // 1. Primary: iTunes Search API (fast, accurate titles/artists/albums/artwork, global + Indian)
  try {
    const itunesHits = await searchItunesMusic(title, artist, { limit: Math.max(6, limit), signal })
    combined.push(...itunesHits)
  } catch (err) {
    if (err?.name === 'AbortError' || err?.message === 'Matching cancelled.') throw err
    errors.push(err?.message || 'iTunes lookup unavailable')
  }

  // 2. Supplement / fallback: MusicBrainz if iTunes found nothing strong (< 82%)
  const topScore = combined.length > 0 ? combined[0].confidence : 0
  if (topScore < 82) {
    try {
      const mbHits = await searchMusicBrainz(title, artist, { limit, signal })
      combined.push(...mbHits)
    } catch (err) {
      if (err?.name === 'AbortError' || err?.message === 'Matching cancelled.') throw err
      errors.push(err?.message || 'MusicBrainz lookup unavailable')
    }
  }

  // Deduplicate by normalized title+artist, keeping highest confidence
  const seen = new Set()
  const ranked = combined
    .sort((a, b) => b.confidence - a.confidence)
    .filter((item) => {
      const key = `${normalizeForMatch(item.title)}::${normalizeForMatch(item.artist)}`
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, limit)

  return { results: ranked, errors }
}

/**
 * Find a matching playable track from the user's existing local Dhun catalog.
 */
export function findInLocalCatalog(title, artist = '', localCatalog = []) {
  const normTitle = normalizeForMatch(title)
  const normArtist = normalizeForMatch(artist)
  if (!normTitle || !Array.isArray(localCatalog) || localCatalog.length === 0) return null

  let bestMatch = null
  let bestScore = 0

  for (const song of localCatalog) {
    if (!song || !song.id || !song.title) continue
    if (String(song.id).startsWith('ig-meta-')) continue // skip unlinked metadata-only placeholders
    const songTitleSim = computeTokenSimilarity(title, song.title)
    const combinedTarget = `${song.title} ${song.artist || ''}`
    const queryCombined = `${title} ${artist}`.trim()
    const combinedSim = computeTokenSimilarity(queryCombined, combinedTarget)
    const artistSim = normArtist ? computeTokenSimilarity(artist, song.artist || '') : 0.5

    const normSongTitle = normalizeForMatch(song.title)
    const titleContained = normSongTitle.includes(normTitle) && normTitle.length >= 4

    const score = Math.max(
      combinedSim * 100,
      songTitleSim * 65 + artistSim * 35,
      titleContained && artistSim >= 0.4 ? 82 : 0
    )

    if (score > bestScore) {
      bestScore = score
      bestMatch = song
    }
  }

  if (bestMatch && bestScore >= 62) {
    return {
      track: {
        id: bestMatch.id,
        title: bestMatch.title,
        artist: bestMatch.artist || artist,
        thumbnail: bestMatch.thumbnail || `https://i.ytimg.com/vi/${bestMatch.id}/hqdefault.jpg`
      },
      score: Math.round(bestScore),
      source: 'library'
    }
  }

  return null
}

/**
 * Match a single extracted song entry against:
 * 1. iTunes Search API (primary accurate song-name fetcher) + MusicBrainz fallback
 * 2. Existing local Dhun catalog (instant playable match)
 * 3. Existing Dhun YouTube search callback (optional playable match)
 */
export async function matchSongEntry(entry, options = {}) {
  const {
    useMusicBrainz = true, // covers external open/public metadata lookup (iTunes + MusicBrainz)
    localCatalog = [],
    searchPlayableTrack = null,
    signal
  } = options

  let next = { ...entry }
  const warnings = (entry.warnings || []).filter(
    (w) => !w.startsWith('MusicBrainz') && !w.startsWith('Metadata lookup') && !w.startsWith('No playable')
  )

  // Step 1: Fetch accurate song title / artist / album / artwork
  let bestMeta = null
  if (useMusicBrainz && next.title) {
    const { results, errors } = await searchAccurateMetadata(next.title, next.artist, { limit: 4, signal })
    if (results.length > 0) {
      bestMeta = results[0]
    } else if (errors.length > 0) {
      warnings.push('Metadata lookup unavailable — kept original text')
    }
  }

  if (bestMeta && bestMeta.confidence >= 58) {
    next.metadataSource = bestMeta.source
    next.musicBrainzId = bestMeta.musicBrainzId || null
    next.musicBrainzUrl = bestMeta.externalUrl || bestMeta.musicBrainzUrl || null
    next.artwork = bestMeta.artwork || next.artwork || null
    next.confidence = bestMeta.confidence

    // Adopt canonical verified song name/artist/album when confidence is strong
    if (bestMeta.confidence >= 70) {
      next.title = bestMeta.title || next.title
      if (!next.artist || computeTokenSimilarity(next.artist, bestMeta.artist) >= 0.35 || bestMeta.confidence >= 80) {
        next.artist = bestMeta.artist || next.artist
      }
      if (!next.album && bestMeta.album) {
        next.album = bestMeta.album
      }
    } else {
      warnings.push('Close metadata match found — please double check title/artist')
    }
  } else if (bestMeta) {
    next.confidence = bestMeta.confidence
  }

  // Step 2: Resolve playable YouTube track via existing local catalog first
  let resolved = findInLocalCatalog(next.title, next.artist, localCatalog)

  // Step 3: If not in local catalog and existing YouTube search helper is available, try it
  if (!resolved && typeof searchPlayableTrack === 'function' && next.title) {
    try {
      const searchQuery = [next.title, next.artist].filter(Boolean).join(' ')
      const ytTrack = await searchPlayableTrack(searchQuery, next.title, next.artist)
      if (ytTrack && ytTrack.id) {
        resolved = {
          track: ytTrack,
          score: Math.max(next.confidence || 0, 72),
          source: 'youtube'
        }
      }
    } catch {
      // Leave playable=false; user can still import into folder or search manually
    }
  }

  if (resolved) {
    next.matchedTrack = resolved.track
    next.playable = true
    next.playSource = resolved.source
    next.confidence = Math.max(next.confidence || 0, resolved.score)
  } else {
    next.matchedTrack = null
    next.playable = false
    next.playSource = null
    warnings.push('No YouTube stream linked yet — saved as verified track name (click Search to link audio)')
  }

  // Final status classification
  if (!next.artist) {
    next.matchStatus = 'needs_review'
  } else if (next.playable && next.confidence >= 72) {
    next.matchStatus = 'matched'
  } else if (bestMeta && next.confidence >= 72) {
    next.matchStatus = 'metadata_only'
  } else if (next.playable) {
    next.matchStatus = 'needs_review'
  } else {
    next.matchStatus = 'unmatched'
  }

  next.warnings = warnings
  // Pre-select all non-duplicate recognized entries with a song title so "add all into inport" is effortless
  next.selected = Boolean(next.title) && !next.duplicateType

  return next
}
