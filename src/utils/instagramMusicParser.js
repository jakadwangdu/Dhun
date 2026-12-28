// Pure open-source heuristic & NLP-style parser for Instagram Saved Music OCR text
// and user-supplied music info exports (JSON / CSV / TXT).
// Never invents missing song titles or artists; uncertain entries are flagged for review.

const UI_NOISE_PATTERNS = [
  /^\d{1,2}:\d{2}(\s?[ap]m)?$/i, // clocks & durations like 9:41, 0:30, 3:45
  /^\d{1,3}%$/, // battery
  /^(5g|4g|lte|wifi|wi-fi|vo?lte)$/i,
  /^(saved|saved audio|saved music|audio|reels?|posts?|all posts|collections?|favorites?|favourites?)$/i,
  /^(original audio|use audio|trending|see all|edit|done|cancel|search|filter|sort|recent|more|share|save)$/i,
  /^(follow|following|likes?|views?|plays?|comments?|bookmark|bookmarks|playlist|library)$/i,
  /^\d+([.,]\d+)?\s*[kmb]?\s*(reels?|posts?|uses?|plays?|views?|likes?|saved|songs?|tracks?)?$/i,
  /^(audio is unavailable|unavailable audio|this audio is not available)$/i,
  /^[\s\-_•·|.,:;!?/\\()[\]{}"'`~@#$%^&*+=<>]+$/, // punctuation-only artifacts
  /^@\w[\w.]*$/, // lone handles
  /^(q|back|menu|home|explore|profile|settings|next|prev|play|pause)$/i,
  /^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(\s+\d{2,4})?$/i
]

const INLINE_NOISE_SUFFIXES = [
  /\s*[·•|]\s*\d+([.,]\d+)?\s*[kmb]?\s*(reels?|posts?|uses?|plays?|views?)\s*$/i,
  /\s*[·•|]\s*\d{1,2}:\d{2}\s*$/,
  /\s*\[?\b(official\s+(music\s+)?video|official\s+audio|lyric(s)?\s+video|full\s+song|hd|4k|hq|visualizer)\b\]?\s*$/i,
  /\s*\(\s*(official\s+(music\s+)?video|official\s+audio|lyric(s)?\s+video|full\s+song|audio\s+only|visualizer)\s*\)\s*$/i,
  /\s+\b(trending|saved)\s*$/i
]

const INLINE_NOISE_PREFIXES = [
  /^[▶▸►♪♫♬•·\-–—*#•oO0]\s+/,
  /^\d+[.)]\s+/
]

function createEntryId(seed, index) {
  let hash = 0
  const str = `${seed}-${index}`
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0
  }
  return `ig-entry-${Math.abs(hash).toString(36)}-${index}`
}

/**
 * Clean a single raw OCR or text line without inventing information.
 */
export function cleanLine(raw) {
  if (!raw || typeof raw !== 'string') return ''
  let text = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '') // zero-width chars
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

  for (const prefix of INLINE_NOISE_PREFIXES) {
    text = text.replace(prefix, '').trim()
  }

  // Repeat suffix stripping in case multiple tags appear (e.g. "· 12K reels · 0:30")
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of INLINE_NOISE_SUFFIXES) {
      const next = text.replace(suffix, '').trim()
      if (next !== text) {
        text = next
        changed = true
      }
    }
  }

  // Trim stray leading/trailing separators left over by OCR
  text = text.replace(/^[\s·•|—–\-:,;]+|[\s·•|—–\-:,;]+$/g, '').trim()
  return text
}

/**
 * Return true if a line looks like Instagram UI chrome / OCR junk rather than music metadata.
 */
export function isNoiseLine(line) {
  if (!line || line.length < 2) return true
  if (line.length > 140) return true

  // Too few alphanumeric characters (e.g. icon misreads like "ll | >")
  const alphaNum = line.match(/[\p{L}\p{N}]/gu) || []
  if (alphaNum.length < 2) return true

  // Check explicit UI chrome regexes
  if (UI_NOISE_PATTERNS.some((re) => re.test(line))) return true

  // Lines containing mostly digits/symbols
  const letters = line.match(/\p{L}/gu) || []
  if (letters.length === 0) return true

  // Very short single all-caps OCR glitches (e.g. "II", "OO", "IG")
  if (line.length <= 2 && /^[A-Z0-9]+$/.test(line)) return true

  return false
}

/**
 * Normalize a string for fuzzy matching and duplicate detection.
 */
export function normalizeForMatch(str) {
  if (!str || typeof str !== 'string') return ''
  return str
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip diacritics
    .replace(/\b(feat|ft|featuring)\b\.?/gi, '')
    .replace(/\([^)]*(official|lyric|audio|video|remaster|version|edit|hd|4k|from\s+)[^)]*\)/gi, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Canonical deduplication key for a song entry.
 */
export function getSongDedupeKey(title, artist) {
  const normTitle = normalizeForMatch(title)
  const normArtist = normalizeForMatch(artist)
  if (!normTitle) return ''
  return `${normTitle}::${normArtist}`
}

/**
 * Compute token-based Jaccard similarity (0..1).
 */
export function computeTokenSimilarity(a, b) {
  const normA = normalizeForMatch(a)
  const normB = normalizeForMatch(b)
  if (!normA || !normB) return 0
  if (normA === normB) return 1

  const setA = new Set(normA.split(' ').filter(Boolean))
  const setB = new Set(normB.split(' ').filter(Boolean))
  if (setA.size === 0 || setB.size === 0) return 0

  let intersection = 0
  for (const token of setA) {
    if (setB.has(token)) intersection++
  }
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

/**
 * Detect whether a line looks like an Instagram artist + metadata secondary row
 * (e.g. "The Weeknd · After Hours", "Arijit Singh, Pritam", "Original audio").
 */
function looksLikeArtistLine(line) {
  if (!line) return false
  if (/[·•]/.test(line)) return true
  if (/\b(feat\.?|ft\.?|featuring|&|,)\b/i.test(line) && line.length < 75) return true
  if (/^[A-Z][\p{L}\s.'&-]{1,40}$/u.test(line) && line.split(/\s+/).length <= 5) return true
  return false
}

/**
 * Split a single line that contains an explicit separator between song title and artist.
 * Returns null if no clear separator is present.
 */
function splitCombinedLine(line) {
  // Prefer explicit separators: " - ", " — ", " – ", " · ", " • ", " | ", " by "
  const patterns = [
    { re: /\s+[—–-]\s+/, format: 'title-artist' },
    { re: /\s+[·•|]\s+/, format: 'title-artist' },
    { re: /\s+\bby\b\s+/i, format: 'title-artist' }
  ]

  for (const { re } of patterns) {
    const parts = line.split(re).map((p) => p.trim()).filter(Boolean)
    if (parts.length >= 2) {
      const first = parts[0]
      const second = parts[1]
      const third = parts.length >= 3 ? parts[2] : ''
      if (isNoiseLine(first) || isNoiseLine(second)) continue
      return {
        title: first,
        artist: second,
        album: third && !isNoiseLine(third) ? third : ''
      }
    }
  }
  return null
}

/**
 * Detect if a secondary line contains "Artist · Album" (common in Instagram music lists).
 */
function splitArtistAndAlbum(line) {
  const parts = line.split(/\s*[·•|]\s*/).map((p) => p.trim()).filter(Boolean)
  if (parts.length >= 2) {
    return {
      artist: parts[0],
      album: !isNoiseLine(parts[1]) ? parts[1] : ''
    }
  }
  return { artist: line, album: '' }
}

/**
 * Build a normalized candidate entry object.
 */
function buildCandidate({ title, artist, album = '', rawText = '', sourceFile = '', index = 0, ocrConfidence = 75, extraWarnings = [] }) {
  const cleanTitle = (title || '').trim()
  const cleanArtist = (artist || '').trim()
  const cleanAlbum = (album || '').trim()
  const warnings = [...extraWarnings]

  if (!cleanArtist) {
    warnings.push('Artist not detected — please edit or search manually')
  }
  if (ocrConfidence > 0 && ocrConfidence < 60) {
    warnings.push('Low OCR text confidence — verify spelling')
  }

  return {
    id: createEntryId(`${sourceFile}-${cleanTitle}-${cleanArtist}`, index),
    title: cleanTitle,
    artist: cleanArtist,
    album: cleanAlbum,
    rawText: rawText || [cleanTitle, cleanArtist].filter(Boolean).join(' - '),
    sourceFile,
    ocrConfidence: Math.round(ocrConfidence),
    matchStatus: cleanArtist ? 'pending' : 'needs_review',
    confidence: 0,
    musicBrainzId: null,
    musicBrainzUrl: null,
    matchedTrack: null, // playable track object { id, title, artist, thumbnail }
    playable: false,
    duplicateType: null, // 'in_batch' | 'in_library' | null
    duplicateSource: null,
    warnings,
    selected: false
  }
}

/**
 * Parse raw OCR output (text + optional Tesseract line confidences) from an Instagram screenshot.
 * Handles multi-song lists, two-line (Title / Artist · Album) layouts, and single-line "Title - Artist" layouts.
 */
export function parseOcrResult(ocrText, sourceFile = 'screenshot', ocrLines = []) {
  // Build ordered cleaned lines with confidence scores when available
  const rawLines = Array.isArray(ocrLines) && ocrLines.length > 0
    ? ocrLines.map((l) => ({
        text: cleanLine(l.text || ''),
        confidence: typeof l.confidence === 'number' ? l.confidence : 70
      }))
    : String(ocrText || '')
        .split(/\r?\n/)
        .map((line) => ({ text: cleanLine(line), confidence: 70 }))

  const lines = rawLines.filter((l) => !isNoiseLine(l.text))
  const entries = []
  let i = 0

  while (i < lines.length) {
    const current = lines[i]
    const combined = splitCombinedLine(current.text)

    if (combined) {
      entries.push(
        buildCandidate({
          title: combined.title,
          artist: combined.artist,
          album: combined.album,
          rawText: current.text,
          sourceFile,
          index: entries.length,
          ocrConfidence: current.confidence
        })
      )
      i += 1
      continue
    }

    // Two-line Instagram Saved Music pattern:
    // Line 1: Song Title (no separator)
    // Line 2: Artist name OR "Artist · Album" (middle dot / bullet metadata row)
    const next = lines[i + 1]
    const nextIsArtistAlbumMeta = Boolean(next && /[·•|]/.test(next.text) && !/\s+[—–-]\s+|\s+\bby\b\s+/i.test(next.text))
    if (next && (nextIsArtistAlbumMeta || (!splitCombinedLine(next.text) && looksLikeArtistLine(next.text)))) {
      const { artist, album } = splitArtistAndAlbum(next.text)
      const avgConf = (current.confidence + next.confidence) / 2
      entries.push(
        buildCandidate({
          title: current.text,
          artist,
          album,
          rawText: `${current.text} / ${next.text}`,
          sourceFile,
          index: entries.length,
          ocrConfidence: avgConf
        })
      )
      i += 2
      continue
    }

    // Single isolated line with no detectable artist: do NOT invent an artist!
    // Flag explicitly for manual review.
    entries.push(
      buildCandidate({
        title: current.text,
        artist: '',
        album: '',
        rawText: current.text,
        sourceFile,
        index: entries.length,
        ocrConfidence: current.confidence
      })
    )
    i += 1
  }

  return entries
}

/**
 * Parse CSV line respecting quoted fields.
 */
function splitCsvLine(line) {
  const result = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  result.push(current.trim())
  return result
}

/**
 * Recursively extract song-like records from arbitrary Instagram JSON data exports
 * or generic JSON track arrays without assuming a single rigid schema.
 */
function extractFromJsonNode(node, out, depth = 0) {
  if (!node || depth > 8) return
  if (Array.isArray(node)) {
    for (const item of node) {
      extractFromJsonNode(item, out, depth + 1)
    }
    return
  }
  if (typeof node !== 'object') return

  // Common direct track object shapes: { title, artist, album }, { song, artist }, { track_name, artist_name }
  const titleVal = node.title || node.song || node.track || node.track_name || node.song_title || node.name
  const artistVal = node.artist || node.artist_name || node.artists || node.author || node.singer || node.creator
  const albumVal = node.album || node.album_name || ''

  if (typeof titleVal === 'string' && titleVal.trim().length > 0 && (typeof artistVal === 'string' || Array.isArray(artistVal))) {
    const artistStr = Array.isArray(artistVal) ? artistVal.filter((x) => typeof x === 'string').join(', ') : artistVal
    const cleanedTitle = cleanLine(titleVal)
    const cleanedArtist = cleanLine(artistStr)
    if (!isNoiseLine(cleanedTitle)) {
      out.push({
        title: cleanedTitle,
        artist: cleanedArtist,
        album: typeof albumVal === 'string' ? cleanLine(albumVal) : ''
      })
      return
    }
  }

  // Instagram official "Download Your Information" string_map_data shape
  if (node.string_map_data && typeof node.string_map_data === 'object') {
    const smd = node.string_map_data
    const smTitle = smd.Title?.value || smd.Song?.value || smd.Track?.value || smd['Audio Name']?.value
    const smArtist = smd.Artist?.value || smd['Artist Name']?.value || smd.Author?.value
    const smAlbum = smd.Album?.value || ''
    if (typeof smTitle === 'string' && smTitle.trim()) {
      out.push({
        title: cleanLine(smTitle),
        artist: typeof smArtist === 'string' ? cleanLine(smArtist) : '',
        album: typeof smAlbum === 'string' ? cleanLine(smAlbum) : ''
      })
      return
    }
  }

  // Recurse into known nested arrays/objects (e.g. saved_saved_media, saved_collections, playlists, songs, tracks)
  for (const key of Object.keys(node)) {
    const val = node[key]
    if (val && typeof val === 'object') {
      extractFromJsonNode(val, out, depth + 1)
    }
  }
}

/**
 * Parse manually supplied text, CSV, or JSON export content into candidate entries.
 */
export function parseMusicInfoText(content, sourceFile = 'manual-list') {
  const trimmed = String(content || '').trim()
  if (!trimmed) return { entries: [], format: 'empty', error: null }

  // 1. JSON format (Instagram data export or generic track list JSON)
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      const rawItems = []
      extractFromJsonNode(parsed, rawItems)
      if (rawItems.length === 0) {
        return {
          entries: [],
          format: 'json',
          error: 'No song title/artist fields found in this JSON file. Try pasting lines like "Song Title - Artist Name".'
        }
      }
      const entries = rawItems.map((item, idx) =>
        buildCandidate({
          title: item.title,
          artist: item.artist,
          album: item.album,
          rawText: `${item.title}${item.artist ? ' - ' + item.artist : ''}`,
          sourceFile,
          index: idx,
          ocrConfidence: 100
        })
      )
      return { entries, format: 'json', error: null }
    } catch {
      return {
        entries: [],
        format: 'json',
        error: 'Could not parse JSON file. Please verify the file is valid JSON.'
      }
    }
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return { entries: [], format: 'empty', error: null }

  // 2. CSV detection (header row with title/song + artist, or >=2 comma columns)
  const firstCols = splitCsvLine(lines[0]).map((c) => c.toLowerCase())
  const isCsvHeader =
    firstCols.length >= 2 &&
    firstCols.some((c) => ['title', 'song', 'track', 'song title', 'track name'].includes(c)) &&
    firstCols.some((c) => ['artist', 'artists', 'artist name', 'singer'].includes(c))

  if (isCsvHeader || sourceFile.toLowerCase().endsWith('.csv')) {
    let titleIdx = 0
    let artistIdx = 1
    let albumIdx = -1
    let startRow = 0

    if (isCsvHeader) {
      titleIdx = firstCols.findIndex((c) => ['title', 'song', 'track', 'song title', 'track name'].includes(c))
      artistIdx = firstCols.findIndex((c) => ['artist', 'artists', 'artist name', 'singer'].includes(c))
      albumIdx = firstCols.findIndex((c) => ['album', 'album name'].includes(c))
      startRow = 1
    }

    const entries = []
    for (let i = startRow; i < lines.length; i++) {
      const cols = splitCsvLine(lines[i])
      const title = cleanLine(cols[titleIdx] || '')
      const artist = cleanLine(cols[artistIdx] || '')
      const album = albumIdx >= 0 ? cleanLine(cols[albumIdx] || '') : ''
      if (!title || isNoiseLine(title)) continue
      entries.push(
        buildCandidate({
          title,
          artist,
          album,
          rawText: lines[i],
          sourceFile,
          index: entries.length,
          ocrConfidence: 100
        })
      )
    }
    return { entries, format: 'csv', error: null }
  }

  // 3. Plain text list (uses same smart line parser as OCR)
  const entries = parseOcrResult(trimmed, sourceFile, [])
  return { entries, format: 'text', error: null }
}

/**
 * Mark duplicate entries both within the current import batch and against existing library songs.
 * Never deletes items — only marks them and adds a clear warning so the user can review.
 */
export function markDuplicates(entries, existingPlaylists = [], existingLiked = []) {
  const existingMap = new Map()
  const existingIds = new Map()

  const indexExistingSong = (song, label) => {
    if (!song) return
    if (song.id && !existingIds.has(song.id)) {
      existingIds.set(song.id, label)
    }
    const key = getSongDedupeKey(song.title, song.artist)
    if (key && !existingMap.has(key)) {
      existingMap.set(key, label)
    }
    // Index stripped title variants for YouTube-formatted titles like "The Weeknd - Blinding Lights"
    // or "Chaleya - Jawan" so Instagram's clean "Blinding Lights" / "The Weeknd" is caught as a duplicate.
    const parts = String(song.title || '').split(/\s+[—–-]\s+/).map((p) => p.trim()).filter(Boolean)
    if (parts.length >= 2) {
      for (const part of parts) {
        const partKey = getSongDedupeKey(part, song.artist)
        if (partKey && !existingMap.has(partKey)) {
          existingMap.set(partKey, label)
        }
      }
    }
    const titleOnly = normalizeForMatch(song.title)
    if (titleOnly && !existingMap.has(titleOnly)) {
      existingMap.set(titleOnly, label)
    }
  }

  for (const pl of existingPlaylists) {
    for (const song of pl.songs || []) {
      indexExistingSong(song, `Playlist: ${pl.name}`)
    }
  }

  for (const song of existingLiked) {
    indexExistingSong(song, 'Liked Songs')
  }

  const seenBatch = new Map()
  const seenBatchIds = new Map()

  return entries.map((entry) => {
    const key = getSongDedupeKey(entry.title, entry.artist)
    const titleOnly = normalizeForMatch(entry.title)
    const trackId = entry.matchedTrack?.id || null
    const cleanWarnings = (entry.warnings || []).filter((w) => !w.startsWith('Duplicate'))

    let duplicateType = null
    let duplicateSource = null

    if (trackId && seenBatchIds.has(trackId)) {
      duplicateType = 'in_batch'
      duplicateSource = `Duplicate of "${seenBatchIds.get(trackId)}" in this import`
      cleanWarnings.push(duplicateSource)
    } else if (key && seenBatch.has(key)) {
      duplicateType = 'in_batch'
      duplicateSource = `Duplicate of "${seenBatch.get(key)}" in this import`
      cleanWarnings.push(duplicateSource)
    } else if (trackId && existingIds.has(trackId)) {
      duplicateType = 'in_library'
      duplicateSource = `Already in ${existingIds.get(trackId)}`
      cleanWarnings.push(`Duplicate: ${duplicateSource}`)
    } else if (key && existingMap.has(key)) {
      duplicateType = 'in_library'
      duplicateSource = `Already in ${existingMap.get(key)}`
      cleanWarnings.push(`Duplicate: ${duplicateSource}`)
    } else if (entry.artist && titleOnly && existingMap.has(`${titleOnly}::`)) {
      duplicateType = 'in_library'
      duplicateSource = `Possible match in ${existingMap.get(`${titleOnly}::`)}`
      cleanWarnings.push(`Duplicate: ${duplicateSource}`)
    } else if (titleOnly && entry.title.length >= 6 && existingMap.has(titleOnly)) {
      const matchSrc = existingMap.get(titleOnly)
      duplicateType = 'in_library'
      duplicateSource = `Already in ${matchSrc}`
      cleanWarnings.push(`Duplicate: ${duplicateSource}`)
    }

    if (trackId && !seenBatchIds.has(trackId)) {
      seenBatchIds.set(trackId, entry.title)
    }
    if (key && !seenBatch.has(key)) {
      seenBatch.set(key, entry.title)
    }

    return {
      ...entry,
      duplicateType,
      duplicateSource,
      warnings: cleanWarnings
    }
  })
}
