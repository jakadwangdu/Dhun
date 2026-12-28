// Open-source MusicBrainz metadata matching + playable source resolution helper.
// Uses MusicBrainz public WS/2 API (CC0 data, no API key required, rate-limited >= 1.1s).
// Does NOT download copyrighted audio or invent playable audio URLs.

import { computeTokenSimilarity, normalizeForMatch } from './instagramMusicParser.js'

const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2/recording/'
const MIN_REQUEST_INTERVAL_MS = 1150

let lastRequestTime = 0

async function waitForRateLimit(signal) {
  const now = Date.now()
  const elapsed = now - lastRequestTime
  if (elapsed < MIN_REQUEST_INTERVAL_MS) {
    const waitMs = MIN_REQUEST_INTERVAL_MS - elapsed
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
  lastRequestTime = Date.now()
}

function escapeLuceneTerm(str) {
  return String(str || '').replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1').trim()
}

/**
 * Search MusicBrainz recordings for a song title & optional artist.
 * Returns normalized candidates ranked by combined MusicBrainz + token similarity score.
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

  await waitForRateLimit(signal)

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    },
    signal
  })

  if (response.status === 503 || response.status === 429) {
    // Graceful backoff once on MusicBrainz rate limiting
    await new Promise((resolve) => setTimeout(resolve, 1600))
    lastRequestTime = Date.now()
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

      const titleSim = computeTokenSimilarity(queryTitle, mbTitle)
      const artistSim = queryArtist ? computeTokenSimilarity(queryArtist, artistCredit) : 0.5

      // Weighted confidence (0..100) balancing MusicBrainz score & direct token similarity
      const rawConfidence = queryArtist
        ? titleSim * 45 + artistSim * 35 + (mbScore / 100) * 20
        : titleSim * 70 + (mbScore / 100) * 30

      const confidence = Math.max(0, Math.min(100, Math.round(rawConfidence)))

      return {
        musicBrainzId: rec.id,
        musicBrainzUrl: rec.id ? `https://musicbrainz.org/recording/${rec.id}` : null,
        title: mbTitle,
        artist: artistCredit,
        album,
        mbScore,
        confidence
      }
    })
    .sort((a, b) => b.confidence - a.confidence)
}

/**
 * Find a matching playable track from the user's existing local Dhun catalog
 * (curated playlists, user playlists, liked songs, recently played).
 */
export function findInLocalCatalog(title, artist = '', localCatalog = []) {
  const normTitle = normalizeForMatch(title)
  const normArtist = normalizeForMatch(artist)
  if (!normTitle || !Array.isArray(localCatalog) || localCatalog.length === 0) return null

  let bestMatch = null
  let bestScore = 0

  for (const song of localCatalog) {
    if (!song || !song.id || !song.title) continue
    const songTitleSim = computeTokenSimilarity(title, song.title)
    const combinedTarget = `${song.title} ${song.artist || ''}`
    const queryCombined = `${title} ${artist}`.trim()
    const combinedSim = computeTokenSimilarity(queryCombined, combinedTarget)
    const artistSim = normArtist ? computeTokenSimilarity(artist, song.artist || '') : 0.5

    // Check if the YouTube title already includes both title & artist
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
 * 1. Existing local Dhun catalog (instant, playable)
 * 2. MusicBrainz open database (optional, requires user consent for external lookup)
 * 3. Existing Dhun YouTube search callback (optional, uses existing app infrastructure only)
 */
export async function matchSongEntry(entry, options = {}) {
  const {
    useMusicBrainz = true,
    localCatalog = [],
    searchPlayableTrack = null,
    signal
  } = options

  let next = { ...entry }
  const warnings = (entry.warnings || []).filter(
    (w) => !w.startsWith('MusicBrainz') && !w.startsWith('No playable')
  )

  // Step 1: Try MusicBrainz metadata normalization (open-source CC0 database)
  let mbBest = null
  if (useMusicBrainz && next.title) {
    try {
      const candidates = await searchMusicBrainz(next.title, next.artist, { limit: 3, signal })
      if (candidates.length > 0) {
        mbBest = candidates[0]
      }
    } catch (err) {
      if (err?.name === 'AbortError' || err?.message === 'Matching cancelled.') {
        throw err
      }
      warnings.push('MusicBrainz lookup unavailable — kept original text')
    }
  }

  // Only adopt MusicBrainz metadata when confidence is reasonably strong; never overwrite with bad guesses
  if (mbBest && mbBest.confidence >= 60) {
    next.musicBrainzId = mbBest.musicBrainzId
    next.musicBrainzUrl = mbBest.musicBrainzUrl
    next.confidence = mbBest.confidence
    if (mbBest.confidence >= 76) {
      next.title = mbBest.title || next.title
      if (!next.artist || computeTokenSimilarity(next.artist, mbBest.artist) >= 0.4) {
        next.artist = mbBest.artist || next.artist
      }
      if (!next.album && mbBest.album) {
        next.album = mbBest.album
      }
    } else {
      warnings.push('Close MusicBrainz match found — please double check title/artist')
    }
  } else if (mbBest) {
    next.confidence = mbBest.confidence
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
      // Leave unplayable; user can search manually or configure API key in Settings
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
    warnings.push('No playable source found yet — click Search to match')
  }

  // Assign final match status clearly (never pretend uncertain items are matched)
  if (!next.artist) {
    next.matchStatus = 'needs_review'
  } else if (next.playable && next.confidence >= 74) {
    next.matchStatus = 'matched'
  } else if (next.musicBrainzId && next.confidence >= 76) {
    next.matchStatus = 'metadata_only'
  } else if (next.playable) {
    next.matchStatus = 'needs_review'
  } else {
    next.matchStatus = 'unmatched'
  }

  next.warnings = warnings
  // Only pre-select reliably matched & playable non-duplicate entries
  next.selected = next.playable && next.matchStatus === 'matched' && !next.duplicateType

  return next
}
