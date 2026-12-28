import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import {
  Camera,
  FileText,
  UploadCloud,
  X,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  Search,
  Edit3,
  Check,
  FolderPlus,
  ExternalLink,
  RefreshCw,
  ArrowLeft
} from 'lucide-react'
import './InstagramImporterModal.css'
import {
  validateScreenshotFile,
  runLocalOcrBatch,
  MAX_SCREENSHOTS_PER_BATCH
} from '../utils/instagramOcr'
import {
  parseOcrResult,
  parseMusicInfoText,
  markDuplicates,
  getSongDedupeKey
} from '../utils/instagramMusicParser'
import {
  matchSongEntry,
  searchAccurateMetadata,
  findInLocalCatalog
} from '../utils/musicMatcher'

const DEFAULT_FOLDER_NAME = 'inport'

function createMetaTrackId(title, artist) {
  let hash = 0
  const str = `${(title || '').toLowerCase().trim()}::${(artist || '').toLowerCase().trim()}`
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0
  }
  return `ig-meta-${Math.abs(hash).toString(36)}`
}

function formatBytes(bytes) {
  if (!bytes) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getSuggestedFolderName(existingPlaylists) {
  const names = new Set((existingPlaylists || []).map((p) => (p.name || '').trim().toLowerCase()))
  if (!names.has(DEFAULT_FOLDER_NAME.toLowerCase())) return DEFAULT_FOLDER_NAME
  let counter = 2
  while (names.has(`${DEFAULT_FOLDER_NAME} (${counter})`.toLowerCase())) {
    counter++
  }
  return `${DEFAULT_FOLDER_NAME} (${counter})`
}

export default function InstagramImporterModal({
  isOpen,
  onClose,
  existingPlaylists = [],
  existingLiked = [],
  localCatalog = [],
  searchPlayableTracks,
  onConfirmImport
}) {
  const [method, setMethod] = useState('screenshots') // 'screenshots' | 'info'
  const [step, setStep] = useState('input') // 'input' | 'processing' | 'review' | 'conflict' | 'success'

  // Method A: Screenshot Upload State
  const [screenshots, setScreenshots] = useState([]) // [{ id, file, previewUrl }]
  const [isDragging, setIsDragging] = useState(false)
  const [preprocessEnabled, setPreprocessEnabled] = useState(true)
  const [binarizeEnabled, setBinarizeEnabled] = useState(false)
  const [uploadError, setUploadError] = useState(null)
  const fileInputRef = useRef(null)

  // Method B: Export / Manual Music Info State
  const [manualText, setManualText] = useState('')
  const [infoFileName, setInfoFileName] = useState('')
  const [infoError, setInfoError] = useState(null)
  const infoFileInputRef = useRef(null)

  // Privacy Consent for optional external metadata lookup (iTunes Search + MusicBrainz)
  const [allowMusicBrainz, setAllowMusicBrainz] = useState(true)

  // Target folder name (defaults to "inport")
  const [targetFolderName, setTargetFolderName] = useState(DEFAULT_FOLDER_NAME)
  const [ocrModelLabel, setOcrModelLabel] = useState('')

  // Processing Progress State
  const [progressPct, setProgressPct] = useState(0)
  const [progressMsg, setProgressMsg] = useState('')
  const [processingWarnings, setProcessingWarnings] = useState([])
  const abortControllerRef = useRef(null)

  // Extracted & Matched Entries State
  const [entries, setEntries] = useState([])

  // Inline Editing State
  const [editingId, setEditingId] = useState(null)
  const [editDraft, setEditDraft] = useState({ title: '', artist: '', album: '' })

  // Manual Search Drawer State
  const [searchTargetId, setSearchTargetId] = useState(null)
  const [manualQuery, setManualQuery] = useState('')
  const [manualSearching, setManualSearching] = useState(false)
  const [manualResults, setManualResults] = useState({ playable: [], metadata: [], error: null })

  // Playlist Conflict State
  const [conflictMode, setConflictMode] = useState('append') // 'append' | 'new'
  const [newFolderName, setNewFolderName] = useState('')

  // Import Result Summary
  const [importSummary, setImportSummary] = useState(null)

  // Clean up object URLs on unmount
  const screenshotsRef = useRef([])
  useEffect(() => {
    screenshotsRef.current = screenshots
  }, [screenshots])

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      screenshotsRef.current.forEach((item) => {
        try {
          URL.revokeObjectURL(item.previewUrl)
        } catch {
          // ignore
        }
      })
    }
  }, [])

  // Handle Escape key to close safely
  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && step !== 'processing') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isOpen, step, onClose])

  const existingDefaultFolder = useMemo(() => {
    const clean = (targetFolderName || DEFAULT_FOLDER_NAME).trim().toLowerCase()
    return existingPlaylists.find(
      (p) => (p.name || '').trim().toLowerCase() === clean
    ) || null
  }, [existingPlaylists, targetFolderName])

  const addScreenshotFiles = useCallback((fileList) => {
    setUploadError(null)
    const incoming = Array.from(fileList || [])
    if (incoming.length === 0) return

    const errors = []
    const validItems = []

    setScreenshots((prev) => {
      const remainingSlots = Math.max(0, MAX_SCREENSHOTS_PER_BATCH - prev.length)
      if (incoming.length > remainingSlots) {
        errors.push(`Maximum ${MAX_SCREENSHOTS_PER_BATCH} screenshots per batch.`)
      }

      const toCheck = incoming.slice(0, remainingSlots)
      for (const file of toCheck) {
        const check = validateScreenshotFile(file)
        if (!check.valid) {
          errors.push(check.error)
          continue
        }
        // Skip exact duplicate filename+size in the queue
        const alreadyQueued = prev.some((x) => x.file.name === file.name && x.file.size === file.size)
        if (alreadyQueued) continue
        validItems.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          previewUrl: URL.createObjectURL(file)
        })
      }

      if (errors.length > 0) {
        setUploadError(errors.join(' '))
      }
      return [...prev, ...validItems]
    })
  }, [])

  const removeScreenshot = (id) => {
    setScreenshots((prev) => {
      const target = prev.find((item) => item.id === id)
      if (target) {
        try {
          URL.revokeObjectURL(target.previewUrl)
        } catch {
          // ignore
        }
      }
      return prev.filter((item) => item.id !== id)
    })
  }

  const handleInfoFileUpload = async (e) => {
    setInfoError(null)
    const file = e.target.files?.[0]
    if (!file) return

    const allowedExt = ['.json', '.csv', '.txt']
    const lower = file.name.toLowerCase()
    if (!allowedExt.some((ext) => lower.endsWith(ext))) {
      setInfoError('Please upload a .json, .csv, or .txt file.')
      e.target.value = ''
      return
    }

    if (file.size > 5 * 1024 * 1024) {
      setInfoError('Export file is too large (max 5 MB).')
      e.target.value = ''
      return
    }

    try {
      const text = await file.text()
      setManualText(text)
      setInfoFileName(file.name)
    } catch {
      setInfoError('Could not read the selected file.')
    }
    e.target.value = ''
  }

  const searchOnePlayable = useCallback(
    async (query, title, artist) => {
      if (typeof searchPlayableTracks !== 'function') return null
      const results = await searchPlayableTracks(query)
      if (!Array.isArray(results) || results.length === 0) return null
      const ranked = findInLocalCatalog(title, artist, results)
      return ranked ? ranked.track : results[0]
    },
    [searchPlayableTracks]
  )

  const runMatchingPipeline = async (rawEntries, initialWarnings = []) => {
    const controller = new AbortController()
    abortControllerRef.current = controller

    if (rawEntries.length === 0) {
      setProcessingWarnings([
        ...initialWarnings,
        'No readable song entries were detected. Try clearer screenshots or paste tracks manually under "Music Info / Export".'
      ])
      setEntries([])
      setStep('review')
      return
    }

    // Deduplicate markers first so matching knows which items are duplicates
    const dedupedInitial = markDuplicates(rawEntries, existingPlaylists, existingLiked)
    const matched = []

    for (let i = 0; i < dedupedInitial.length; i++) {
      if (controller.signal.aborted) break
      const item = dedupedInitial[i]
      const pct = Math.round(50 + ((i + 1) / dedupedInitial.length) * 48)
      setProgressPct(pct)
      setProgressMsg(
        allowMusicBrainz
          ? `Fetching accurate song name (${i + 1}/${dedupedInitial.length}): "${item.title}"...`
          : `Matching (${i + 1}/${dedupedInitial.length}): "${item.title}" in library...`
      )

      const result = await matchSongEntry(item, {
        useMusicBrainz: allowMusicBrainz,
        localCatalog,
        searchPlayableTrack: searchOnePlayable,
        signal: controller.signal
      })
      matched.push(result)
    }

    if (controller.signal.aborted) return

    const finalEntries = markDuplicates(matched, existingPlaylists, existingLiked)
    setProcessingWarnings(initialWarnings)
    setEntries(finalEntries)
    setProgressPct(100)
    setStep('review')
  }

  const handleProcessScreenshots = async () => {
    if (screenshots.length === 0) {
      setUploadError('Please add at least one Instagram Saved Music screenshot.')
      return
    }

    setUploadError(null)
    setProcessingWarnings([])
    setStep('processing')
    setProgressPct(2)
    setProgressMsg('Preparing screenshots for local OCR...')

    const controller = new AbortController()
    abortControllerRef.current = controller

    try {
      const files = screenshots.map((s) => s.file)
      const { results, errors, modelLabel } = await runLocalOcrBatch(files, {
        preprocess: preprocessEnabled,
        binarize: binarizeEnabled,
        signal: controller.signal,
        onProgress: ({ progress, message, modelLabel: label }) => {
          if (label) setOcrModelLabel(label)
          setProgressPct(Math.max(2, Math.round(progress * 50)))
          setProgressMsg(message)
        }
      })
      if (modelLabel) setOcrModelLabel(modelLabel)

      if (controller.signal.aborted) return

      const warnings = errors.map((err) => `Could not read "${err.fileName}": ${err.error}`)
      const extracted = []
      for (const r of results) {
        const parsed = parseOcrResult(r.text, r.fileName, r.lines)
        if (parsed.length === 0) {
          warnings.push(`No song lines detected in "${r.fileName}".`)
        }
        extracted.push(...parsed)
      }

      await runMatchingPipeline(extracted, warnings)
    } catch (err) {
      if (controller.signal.aborted) {
        setStep('input')
        return
      }
      setUploadError(err?.message || 'OCR processing failed. Please try again.')
      setStep('input')
    } finally {
      abortControllerRef.current = null
    }
  }

  const handleProcessManualInfo = async () => {
    setInfoError(null)
    const { entries: parsed, error } = parseMusicInfoText(
      manualText,
      infoFileName || 'manual-list'
    )
    if (error) {
      setInfoError(error)
      return
    }
    if (parsed.length === 0) {
      setInfoError('Please paste at least one song line (e.g. "Blinding Lights - The Weeknd") or upload a JSON/CSV/TXT file.')
      return
    }

    setProcessingWarnings([])
    setStep('processing')
    setProgressPct(45)
    setProgressMsg(`Parsed ${parsed.length} song entries. Matching metadata & playable sources...`)

    try {
      await runMatchingPipeline(parsed, [])
    } catch (err) {
      if (err?.message === 'Matching cancelled.') {
        setStep('input')
        return
      }
      setInfoError(err?.message || 'Could not match supplied songs.')
      setStep('input')
    } finally {
      abortControllerRef.current = null
    }
  }

  const handleCancelProcessing = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
    setStep('input')
  }

  // Review screen stats
  const stats = useMemo(() => {
    const total = entries.length
    const matched = entries.filter((e) => e.matchStatus === 'matched' || e.matchStatus === 'metadata_only').length
    const needsReview = entries.filter((e) => e.matchStatus === 'needs_review' || e.matchStatus === 'unmatched').length
    const duplicates = entries.filter((e) => Boolean(e.duplicateType)).length
    const selected = entries.filter((e) => e.selected).length
    return { total, matched, needsReview, duplicates, selected }
  }, [entries])

  const toggleSelectEntry = (id) => {
    setEntries((prev) =>
      prev.map((e) => (e.id === id ? { ...e, selected: !e.selected } : e))
    )
  }

  const selectByRule = (rule) => {
    setEntries((prev) =>
      prev.map((e) => {
        if (rule === 'all') {
          return { ...e, selected: Boolean(e.title) }
        }
        if (rule === 'matched') {
          return {
            ...e,
            selected: (e.matchStatus === 'matched' || e.matchStatus === 'metadata_only') && !e.duplicateType
          }
        }
        if (rule === 'all_playable') {
          return { ...e, selected: e.playable && !e.duplicateType }
        }
        return { ...e, selected: false }
      })
    )
  }

  // Inline Edit handlers
  const startEditing = (entry) => {
    setEditingId(entry.id)
    setEditDraft({ title: entry.title, artist: entry.artist, album: entry.album || '' })
  }

  const saveEdit = () => {
    if (!editDraft.title.trim()) return
    setEntries((prev) => {
      const updated = prev.map((e) => {
        if (e.id !== editingId) return e
        const nextTitle = editDraft.title.trim()
        const nextArtist = editDraft.artist.trim()
        const nextAlbum = editDraft.album.trim()
        const localHit = findInLocalCatalog(nextTitle, nextArtist, localCatalog)
        const baseWarnings = (e.warnings || []).filter(
          (w) => !w.startsWith('Artist not detected') && !w.startsWith('No playable')
        )
        if (!nextArtist) {
          baseWarnings.push('Artist not detected — please edit or search manually')
        }
        if (!localHit && !e.playable) {
          baseWarnings.push('No playable source found yet — click Search to match')
        }

        const matchedTrack = localHit ? localHit.track : e.matchedTrack
        const playable = Boolean(matchedTrack?.id)
        return {
          ...e,
          title: nextTitle,
          artist: nextArtist,
          album: nextAlbum,
          matchedTrack,
          playable,
          playSource: localHit ? 'library' : e.playSource,
          matchStatus: !nextArtist
            ? 'needs_review'
            : playable
            ? 'matched'
            : e.musicBrainzId
            ? 'metadata_only'
            : 'needs_review',
          warnings: baseWarnings,
          selected: playable && Boolean(nextArtist)
        }
      })
      return markDuplicates(updated, existingPlaylists, existingLiked)
    })
    setEditingId(null)
  }

  // Manual Search drawer
  const openManualSearch = (entry) => {
    setSearchTargetId(entry.id)
    const q = [entry.title, entry.artist].filter(Boolean).join(' ')
    setManualQuery(q)
    setManualResults({ playable: [], metadata: [], error: null })
  }

  const runManualSearch = async () => {
    const q = manualQuery.trim()
    if (!q) return
    setManualSearching(true)
    setManualResults({ playable: [], metadata: [], error: null })

    try {
      const playableList = []
      const seenIds = new Set()

      // Search existing local catalog first
      const qLower = q.toLowerCase()
      const tokens = qLower.split(/\s+/).filter(Boolean)
      for (const s of localCatalog) {
        const hay = `${s.title || ''} ${s.artist || ''}`.toLowerCase()
        if (tokens.every((t) => hay.includes(t)) && !seenIds.has(s.id)) {
          seenIds.add(s.id)
          playableList.push({ ...s, _source: 'Library' })
        }
      }

      // Search existing Dhun YouTube search infrastructure
      if (typeof searchPlayableTracks === 'function') {
        try {
          const ytItems = await searchPlayableTracks(q)
          for (const item of ytItems || []) {
            if (item?.id && !seenIds.has(item.id)) {
              seenIds.add(item.id)
              playableList.push({ ...item, _source: 'YouTube' })
            }
          }
        } catch {
          // Non-fatal: still show local/MusicBrainz results
        }
      }

      // Accurate metadata lookup across iTunes Search + MusicBrainz if user allowed it
      let mbItems = []
      if (allowMusicBrainz) {
        try {
          const res = await searchAccurateMetadata(q, '', { limit: 5 })
          mbItems = res.results || []
        } catch {
          // Non-fatal
        }
      }

      setManualResults({
        playable: playableList.slice(0, 8),
        metadata: mbItems,
        error:
          playableList.length === 0 && mbItems.length === 0
            ? 'No matches found. Try simplifying the song title or artist name.'
            : null
      })
    } finally {
      setManualSearching(false)
    }
  }

  const applyPlayableMatch = (entryId, track) => {
    setEntries((prev) => {
      const updated = prev.map((e) => {
        if (e.id !== entryId) return e
        const cleanWarnings = (e.warnings || []).filter(
          (w) => !w.startsWith('No playable') && !w.startsWith('Artist not detected')
        )
        return {
          ...e,
          title: e.title || track.title,
          artist: e.artist || track.artist || '',
          matchedTrack: {
            id: track.id,
            title: track.title,
            artist: track.artist || e.artist || 'Unknown Artist',
            thumbnail: track.thumbnail || `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`
          },
          playable: true,
          playSource: track._source === 'Library' ? 'library' : 'youtube',
          confidence: Math.max(e.confidence || 0, 90),
          matchStatus: 'matched',
          warnings: cleanWarnings,
          selected: true
        }
      })
      return markDuplicates(updated, existingPlaylists, existingLiked)
    })
    setSearchTargetId(null)
  }

  const applyMetadataOnly = (entryId, mbRec) => {
    setEntries((prev) => {
      const updated = prev.map((e) => {
        if (e.id !== entryId) return e
        const localHit = findInLocalCatalog(mbRec.title, mbRec.artist, localCatalog)
        return {
          ...e,
          title: mbRec.title,
          artist: mbRec.artist,
          album: mbRec.album || e.album,
          artwork: mbRec.artwork || e.artwork || null,
          metadataSource: mbRec.source || 'musicbrainz',
          musicBrainzId: mbRec.musicBrainzId || null,
          musicBrainzUrl: mbRec.externalUrl || mbRec.musicBrainzUrl || null,
          confidence: mbRec.confidence,
          matchedTrack: localHit ? localHit.track : e.matchedTrack,
          playable: localHit ? true : e.playable,
          playSource: localHit ? 'library' : e.playSource,
          matchStatus: localHit ? 'matched' : 'metadata_only',
          selected: true
        }
      })
      return markDuplicates(updated, existingPlaylists, existingLiked)
    })
  }

  // Final Import execution
  const handleStartImport = () => {
    const chosen = entries.filter((e) => e.selected && e.title)
    if (chosen.length === 0) return

    const desiredName = (targetFolderName || DEFAULT_FOLDER_NAME).trim() || DEFAULT_FOLDER_NAME
    if (existingDefaultFolder) {
      setConflictMode('append')
      setNewFolderName(getSuggestedFolderName(existingPlaylists))
      setStep('conflict')
      return
    }

    finalizeImport({ mode: 'new', folderName: desiredName, chosen })
  }

  const finalizeImport = ({ mode, folderName, chosen }) => {
    const targetName = (folderName || targetFolderName || DEFAULT_FOLDER_NAME).trim() || DEFAULT_FOLDER_NAME
    const seenTrackIds = new Set()
    const seenKeys = new Set()
    const tracksToAdd = []
    let skippedDupes = 0

    for (const item of chosen) {
      const hasPlayable = Boolean(item.playable && item.matchedTrack?.id)
      const trackId = hasPlayable ? item.matchedTrack.id : createMetaTrackId(item.title, item.artist)
      const trackTitle = hasPlayable ? item.matchedTrack.title : item.title
      const trackArtist = hasPlayable ? (item.matchedTrack.artist || item.artist || 'Unknown Artist') : (item.artist || 'Unknown Artist')
      const key = getSongDedupeKey(trackTitle, trackArtist)
      if (seenTrackIds.has(trackId) || (key && seenKeys.has(key))) {
        skippedDupes++
        continue
      }
      seenTrackIds.add(trackId)
      if (key) seenKeys.add(key)

      tracksToAdd.push({
        id: trackId,
        title: trackTitle,
        artist: trackArtist,
        thumbnail: hasPlayable
          ? (item.matchedTrack.thumbnail || `https://i.ytimg.com/vi/${trackId}/hqdefault.jpg`)
          : (item.artwork || 'https://images.unsplash.com/photo-1614613535308-eb5fbd3d2c17?q=80&w=300&auto=format&fit=crop'),
        ...(item.album ? { album: item.album } : {}),
        ...(item.musicBrainzId ? { musicBrainzId: item.musicBrainzId } : {}),
        ...(hasPlayable ? {} : { needsPlaybackMatch: true }),
        importSource: 'instagram'
      })
    }

    const result = onConfirmImport({
      mode,
      targetPlaylistId: mode === 'append' ? existingDefaultFolder?.id : null,
      folderName: targetName,
      tracks: tracksToAdd
    })

    setImportSummary({
      playlistName: result?.playlistName || targetName,
      playlistId: result?.playlistId || null,
      addedCount: result?.addedCount ?? tracksToAdd.length,
      skippedDuplicates: (result?.skippedDuplicates ?? 0) + skippedDupes,
      unselectedOrUnplayable: entries.length - chosen.length
    })
    setStep('success')
  }

  const handleOpenCreatedPlaylist = () => {
    onClose(importSummary?.playlistId || null)
  }

  if (!isOpen) return null

  const searchTargetEntry = entries.find((e) => e.id === searchTargetId) || null

  return (
    <div
      className="coffee-modal-overlay"
      onClick={() => {
        if (step !== 'processing') onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Import from Instagram"
    >
      <div
        className="coffee-modal ig-imp-modal"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="modal-header">
          <div className="ig-imp-header-title">
            <div className="ig-imp-header-icon">
              <Camera size={16} />
            </div>
            <div>
              <h3 className="coffee-modal-title">Import from Instagram</h3>
              <span className="ig-imp-header-sub">LSTM Best OCR · iTunes + MusicBrainz Matcher</span>
            </div>
          </div>
          {step !== 'processing' && (
            <button
              className="coffee-modal-close"
              onClick={() => onClose()}
              aria-label="Close Instagram importer"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Body */}
        <div className="ig-imp-body">
          {/* ==================== STEP 1: INPUT ==================== */}
          {step === 'input' && (
            <>
              <div className="ig-imp-tabs" role="tablist" aria-label="Import method">
                <button
                  type="button"
                  role="tab"
                  aria-selected={method === 'screenshots'}
                  className={`ig-imp-tab${method === 'screenshots' ? ' active' : ''}`}
                  onClick={() => setMethod('screenshots')}
                >
                  <Camera size={15} />
                  <span>Import using Screenshots</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={method === 'info'}
                  className={`ig-imp-tab${method === 'info' ? ' active' : ''}`}
                  onClick={() => setMethod('info')}
                >
                  <FileText size={15} />
                  <span>Import Saved Music Info</span>
                </button>
              </div>

              {method === 'screenshots' ? (
                <>
                  <div className="ig-imp-callout">
                    <ShieldCheck size={16} className="ig-imp-callout-icon" />
                    <div>
                      <strong>100% private, high-accuracy on-device OCR.</strong> Screenshots are processed locally in your browser using the open-source <strong>Tesseract.js LSTM Best</strong> model with layout filtering. Images are never uploaded to any third-party service.
                    </div>
                  </div>

                  <div
                    className={`ig-imp-dropzone${isDragging ? ' dragging' : ''}`}
                    onClick={() => fileInputRef.current?.click()}
                    onDragOver={(e) => {
                      e.preventDefault()
                      setIsDragging(true)
                    }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={(e) => {
                      e.preventDefault()
                      setIsDragging(false)
                      addScreenshotFiles(e.dataTransfer.files)
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        fileInputRef.current?.click()
                      }
                    }}
                  >
                    <UploadCloud size={26} />
                    <p className="ig-imp-dropzone-title">
                      Drop Instagram Saved Music screenshots here, or click to browse
                    </p>
                    <p className="ig-imp-dropzone-hint">
                      Supports JPG, JPEG, PNG, WebP · Up to {MAX_SCREENSHOTS_PER_BATCH} images (max 15 MB each)
                    </p>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                      multiple
                      className="ig-imp-file-input"
                      onChange={(e) => {
                        addScreenshotFiles(e.target.files)
                        e.target.value = ''
                      }}
                    />
                  </div>

                  {uploadError && (
                    <div className="ig-imp-callout ig-imp-callout-error" role="alert">
                      <AlertTriangle size={15} className="ig-imp-callout-icon" />
                      <span>{uploadError}</span>
                    </div>
                  )}

                  {screenshots.length > 0 && (
                    <>
                      <div className="ig-imp-preview-header">
                        <span>{screenshots.length} screenshot{screenshots.length === 1 ? '' : 's'} ready</span>
                        <button
                          type="button"
                          className="ig-imp-btn-link"
                          onClick={() => {
                            screenshots.forEach((s) => {
                              try { URL.revokeObjectURL(s.previewUrl) } catch { /* ignore */ }
                            })
                            setScreenshots([])
                          }}
                        >
                          Clear all
                        </button>
                      </div>
                      <div className="ig-imp-preview-grid">
                        {screenshots.map((item) => (
                          <div key={item.id} className="ig-imp-preview-card">
                            <div className="ig-imp-preview-img-wrap">
                              <img
                                src={item.previewUrl}
                                alt={item.file.name}
                                className="ig-imp-preview-img"
                              />
                            </div>
                            <button
                              type="button"
                              className="ig-imp-preview-remove"
                              onClick={() => removeScreenshot(item.id)}
                              aria-label={`Remove ${item.file.name}`}
                            >
                              <X size={13} />
                            </button>
                            <div className="ig-imp-preview-meta">
                              <span className="ig-imp-preview-name" title={item.file.name}>{item.file.name}</span>
                              <span className="ig-imp-preview-size">{formatBytes(item.file.size)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}

                  <div className="ig-imp-options">
                    <label className="ig-imp-checkbox-row">
                      <input
                        type="checkbox"
                        checked={preprocessEnabled}
                        onChange={(e) => setPreprocessEnabled(e.target.checked)}
                      />
                      <span>
                        <strong>Enhance screenshots before OCR</strong> — grayscale, contrast stretch, and auto-invert Instagram dark mode for cleaner text recognition.
                      </span>
                    </label>
                    {preprocessEnabled && (
                      <label className="ig-imp-checkbox-row">
                        <input
                          type="checkbox"
                          checked={binarizeEnabled}
                          onChange={(e) => setBinarizeEnabled(e.target.checked)}
                        />
                        <span>
                          <strong>High-contrast threshold mode</strong> — helpful for small or faint fonts (optional).
                        </span>
                      </label>
                    )}
                    <label className="ig-imp-checkbox-row">
                      <input
                        type="checkbox"
                        checked={allowMusicBrainz}
                        onChange={(e) => setAllowMusicBrainz(e.target.checked)}
                      />
                      <span>
                        <strong>Fetch accurate song names (iTunes + MusicBrainz)</strong> — sends only extracted song title/artist text (never images) to verify exact official song titles, artists, albums, and cover art.
                      </span>
                    </label>
                  </div>
                </>
              ) : (
                <>
                  <div className="ig-imp-callout ig-imp-callout-warn">
                    <AlertTriangle size={16} className="ig-imp-callout-icon" />
                    <div>
                      <strong>Direct Instagram sync is not officially supported.</strong> Instagram does not provide a public API for Saved Music collections. We never scrape private pages or ask for your password, cookies, or session tokens. Instead, upload a supported export file or paste your saved track list below, or{' '}
                      <button
                        type="button"
                        className="ig-imp-btn-link"
                        onClick={() => setMethod('screenshots')}
                      >
                        switch to Screenshot Import
                      </button>
                      .
                    </div>
                  </div>

                  <div className="ig-imp-toolbar">
                    <button
                      type="button"
                      className="ig-imp-btn-secondary"
                      onClick={() => infoFileInputRef.current?.click()}
                    >
                      <UploadCloud size={14} />
                      <span>Upload JSON / CSV / TXT Export</span>
                    </button>
                    <input
                      ref={infoFileInputRef}
                      type="file"
                      accept=".json,.csv,.txt,application/json,text/csv,text/plain"
                      className="ig-imp-file-input"
                      onChange={handleInfoFileUpload}
                    />
                    {infoFileName && (
                      <span className="ig-imp-preview-size">Loaded: {infoFileName}</span>
                    )}
                  </div>

                  <textarea
                    className="ig-imp-textarea"
                    placeholder={`Paste one song per line, e.g.:\nBlinding Lights - The Weeknd\nKesariya · Arijit Singh\nShape of You by Ed Sheeran\n\nOr upload an Instagram JSON / CSV / TXT file above.`}
                    value={manualText}
                    onChange={(e) => {
                      setManualText(e.target.value)
                      setInfoError(null)
                    }}
                    aria-label="Saved music list or export data"
                  />

                  {infoError && (
                    <div className="ig-imp-callout ig-imp-callout-error" role="alert">
                      <AlertTriangle size={15} className="ig-imp-callout-icon" />
                      <span>{infoError}</span>
                    </div>
                  )}

                  <div className="ig-imp-options">
                    <label className="ig-imp-checkbox-row">
                      <input
                        type="checkbox"
                        checked={allowMusicBrainz}
                        onChange={(e) => setAllowMusicBrainz(e.target.checked)}
                      />
                      <span>
                        <strong>Fetch accurate song names (iTunes + MusicBrainz)</strong> — normalizes spelling, pulls album art, and assigns match confidence scores.
                      </span>
                    </label>
                  </div>
                </>
              )}
            </>
          )}

          {/* ==================== STEP 2: PROCESSING ==================== */}
          {step === 'processing' && (
            <div className="ig-imp-progress-card" role="status" aria-live="polite">
              <div className="ig-imp-progress-top">
                <span>{progressMsg || 'Processing...'}</span>
                <span className="ig-imp-progress-pct">{progressPct}%</span>
              </div>
              <div className="ig-imp-progress-track">
                <div
                  className="ig-imp-progress-fill"
                  style={{ width: `${Math.max(2, Math.min(100, progressPct))}%` }}
                />
              </div>
              <p className="ig-imp-dropzone-hint">
                First-time OCR loads the open-source Tesseract English model locally in your browser. Please keep this window open.
              </p>
            </div>
          )}

          {/* ==================== STEP 3: REVIEW & MATCH RESULTS ==================== */}
          {step === 'review' && (
            <>
              <div className="ig-imp-stats">
                <div className="ig-imp-stat">
                  <span className="ig-imp-stat-val">{stats.total}</span>
                  <span className="ig-imp-stat-label">Recognized</span>
                </div>
                <div className="ig-imp-stat">
                  <span className="ig-imp-stat-val">{stats.matched}</span>
                  <span className="ig-imp-stat-label">Matched</span>
                </div>
                <div className="ig-imp-stat">
                  <span className="ig-imp-stat-val">{stats.needsReview}</span>
                  <span className="ig-imp-stat-label">Needs Review</span>
                </div>
                <div className="ig-imp-stat">
                  <span className="ig-imp-stat-val">{stats.duplicates}</span>
                  <span className="ig-imp-stat-label">Duplicates</span>
                </div>
              </div>

              {processingWarnings.length > 0 && (
                <div className="ig-imp-callout ig-imp-callout-warn">
                  <AlertTriangle size={15} className="ig-imp-callout-icon" />
                  <div>
                    {processingWarnings.map((w, idx) => (
                      <div key={idx}>{w}</div>
                    ))}
                  </div>
                </div>
              )}

              <div className="ig-imp-callout">
                <ShieldCheck size={15} className="ig-imp-callout-icon" />
                <span>
                  All selected songs will be saved into your folder below{ocrModelLabel ? ` (OCR: ${ocrModelLabel})` : ''}. Songs with a YouTube match play immediately; verified metadata-only songs resolve automatically when clicked or via <strong>Search</strong>.
                </span>
              </div>

              <div className="ig-imp-toolbar">
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, flex: 1, minWidth: 220 }}>
                  <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>Target folder:</span>
                  <input
                    type="text"
                    className="ig-imp-input"
                    value={targetFolderName}
                    onChange={(e) => setTargetFolderName(e.target.value)}
                    placeholder="inport"
                    aria-label="Target playlist folder name"
                  />
                </label>
              </div>

              {entries.length > 0 && (
                <>
                  <div className="ig-imp-toolbar">
                    <div className="ig-imp-toolbar-group">
                      <button type="button" className="ig-imp-btn-secondary ig-imp-btn-sm" onClick={() => selectByRule('all')}>
                        Select All
                      </button>
                      <button type="button" className="ig-imp-btn-secondary ig-imp-btn-sm" onClick={() => selectByRule('matched')}>
                        Select Verified
                      </button>
                      <button type="button" className="ig-imp-btn-secondary ig-imp-btn-sm" onClick={() => selectByRule('all_playable')}>
                        Select Playable
                      </button>
                      <button type="button" className="ig-imp-btn-secondary ig-imp-btn-sm" onClick={() => selectByRule('none')}>
                        Clear
                      </button>
                    </div>
                    <span className="ig-imp-preview-size">
                      {stats.selected} song{stats.selected === 1 ? '' : 's'} selected to import
                    </span>
                  </div>

                  {/* Manual Search Drawer */}
                  {searchTargetEntry && (
                    <div className="ig-imp-search-panel">
                      <div className="ig-imp-toolbar">
                        <strong style={{ fontSize: 12.5 }}>
                          Manual Match for: "{searchTargetEntry.title}"
                        </strong>
                        <button
                          type="button"
                          className="ig-imp-btn-link"
                          onClick={() => setSearchTargetId(null)}
                        >
                          Close
                        </button>
                      </div>
                      <div className="ig-imp-search-row">
                        <input
                          type="text"
                          className="ig-imp-input"
                          placeholder="Search song title and artist..."
                          value={manualQuery}
                          onChange={(e) => setManualQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              runManualSearch()
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="ig-imp-btn-primary ig-imp-btn-sm"
                          onClick={runManualSearch}
                          disabled={manualSearching}
                        >
                          {manualSearching ? <RefreshCw size={13} /> : <Search size={13} />}
                          <span>{manualSearching ? 'Searching...' : 'Search'}</span>
                        </button>
                      </div>

                      {manualResults.error && (
                        <p className="ig-imp-dropzone-hint">{manualResults.error}</p>
                      )}

                      {manualResults.playable.length > 0 && (
                        <div className="ig-imp-search-results">
                          <span className="ig-imp-stat-label">Playable Matches (Dhun / YouTube)</span>
                          {manualResults.playable.map((track) => (
                            <div key={track.id} className="ig-imp-search-item">
                              <img
                                src={track.thumbnail || `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`}
                                alt=""
                                className="ig-imp-search-thumb"
                              />
                              <div className="ig-imp-search-info">
                                <p className="ig-imp-search-title">{track.title}</p>
                                <p className="ig-imp-search-artist">
                                  {track.artist} · {track._source}
                                </p>
                              </div>
                              <button
                                type="button"
                                className="ig-imp-btn-primary ig-imp-btn-sm"
                                onClick={() => applyPlayableMatch(searchTargetEntry.id, track)}
                              >
                                Select
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      {manualResults.metadata.length > 0 && (
                        <div className="ig-imp-search-results">
                          <span className="ig-imp-stat-label">Verified Song Names (iTunes / MusicBrainz)</span>
                          {manualResults.metadata.map((rec, idx) => (
                            <div key={rec.musicBrainzId || rec.itunesTrackId || idx} className="ig-imp-search-item">
                              {rec.artwork && (
                                <img src={rec.artwork} alt="" className="ig-imp-search-thumb" />
                              )}
                              <div className="ig-imp-search-info">
                                <p className="ig-imp-search-title">{rec.title}</p>
                                <p className="ig-imp-search-artist">
                                  {rec.artist}{rec.album ? ` · ${rec.album}` : ''} · {rec.source} · {rec.confidence}%
                                </p>
                              </div>
                              <button
                                type="button"
                                className="ig-imp-btn-secondary ig-imp-btn-sm"
                                onClick={() => applyMetadataOnly(searchTargetEntry.id, rec)}
                              >
                                Use Name
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Song Results Table */}
                  <div className="ig-imp-table-wrap">
                    <table className="ig-imp-table">
                      <thead>
                        <tr>
                          <th>Song</th>
                          <th>Artist</th>
                          <th>Match Status</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map((entry) => {
                          const isEditing = editingId === entry.id
                          return (
                            <tr
                              key={entry.id}
                              className={entry.duplicateType ? 'is-duplicate' : undefined}
                            >
                              <td>
                                {isEditing ? (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                                    <input
                                      type="text"
                                      className="ig-imp-input"
                                      value={editDraft.title}
                                      placeholder="Song title"
                                      onChange={(e) => setEditDraft((d) => ({ ...d, title: e.target.value }))}
                                    />
                                    <input
                                      type="text"
                                      className="ig-imp-input"
                                      value={editDraft.album}
                                      placeholder="Album (optional)"
                                      onChange={(e) => setEditDraft((d) => ({ ...d, album: e.target.value }))}
                                    />
                                  </div>
                                ) : (
                                  <div className="ig-imp-song-cell">
                                    <input
                                      type="checkbox"
                                      className="ig-imp-song-check"
                                      checked={Boolean(entry.selected)}
                                      onChange={() => toggleSelectEntry(entry.id)}
                                      aria-label={`Select ${entry.title}`}
                                      title="Include in import folder"
                                    />
                                    <div>
                                      <div className="ig-imp-song-title">{entry.title}</div>
                                      {entry.album && (
                                        <div className="ig-imp-song-sub">{entry.album}</div>
                                      )}
                                      {entry.duplicateType && (
                                        <div className="ig-imp-warn-text">
                                          <AlertTriangle size={11} />
                                          <span>{entry.duplicateSource}</span>
                                        </div>
                                      )}
                                      {!entry.duplicateType && entry.warnings?.length > 0 && (
                                        <div className="ig-imp-warn-text">
                                          <AlertTriangle size={11} />
                                          <span>{entry.warnings[0]}</span>
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </td>

                              <td>
                                {isEditing ? (
                                  <input
                                    type="text"
                                    className="ig-imp-input"
                                    value={editDraft.artist}
                                    placeholder="Artist name"
                                    onChange={(e) => setEditDraft((d) => ({ ...d, artist: e.target.value }))}
                                  />
                                ) : (
                                  <span>{entry.artist || '—'}</span>
                                )}
                              </td>

                              <td>
                                {entry.matchStatus === 'matched' && (
                                  <span className="ig-imp-badge ig-imp-badge-matched">
                                    <CheckCircle2 size={11} /> Matched {entry.confidence > 0 ? `· ${entry.confidence}%` : ''}
                                  </span>
                                )}
                                {entry.matchStatus === 'needs_review' && (
                                  <span className="ig-imp-badge ig-imp-badge-review">
                                    <AlertTriangle size={11} /> Needs Review
                                  </span>
                                )}
                                {entry.matchStatus === 'metadata_only' && (
                                  <span className="ig-imp-badge ig-imp-badge-matched">
                                    <CheckCircle2 size={11} /> Verified {entry.confidence > 0 ? `· ${entry.confidence}%` : ''}
                                  </span>
                                )}
                                {entry.matchStatus === 'unmatched' && (
                                  <span className="ig-imp-badge ig-imp-badge-unmatched">
                                    Unmatched
                                  </span>
                                )}
                                <div className="ig-imp-badge-meta">
                                  <span>
                                    {entry.playable
                                      ? `Playable (${entry.playSource})`
                                      : entry.metadataSource
                                      ? `${entry.metadataSource} name · pending stream`
                                      : 'Pending stream match'}
                                  </span>
                                  {entry.musicBrainzUrl && (
                                    <a href={entry.musicBrainzUrl} target="_blank" rel="noreferrer" title="View on MusicBrainz">
                                      <ExternalLink size={10} />
                                    </a>
                                  )}
                                </div>
                              </td>

                              <td>
                                {isEditing ? (
                                  <div className="ig-imp-row-actions">
                                    <button
                                      type="button"
                                      className="ig-imp-btn-primary ig-imp-btn-sm"
                                      onClick={saveEdit}
                                    >
                                      <Check size={12} /> Save
                                    </button>
                                    <button
                                      type="button"
                                      className="ig-imp-btn-secondary ig-imp-btn-sm"
                                      onClick={() => setEditingId(null)}
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <div className="ig-imp-row-actions">
                                    <button
                                      type="button"
                                      className="ig-imp-btn-secondary ig-imp-btn-sm"
                                      onClick={() => startEditing(entry)}
                                      title="Edit song details"
                                    >
                                      <Edit3 size={12} /> Edit
                                    </button>
                                    <button
                                      type="button"
                                      className="ig-imp-btn-secondary ig-imp-btn-sm"
                                      onClick={() => openManualSearch(entry)}
                                      title="Search playable match"
                                    >
                                      <Search size={12} /> Search
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </>
          )}

          {/* ==================== STEP 4: PLAYLIST CONFLICT ==================== */}
          {step === 'conflict' && existingDefaultFolder && (
            <div className="ig-imp-conflict-card">
              <div className="ig-imp-callout ig-imp-callout-warn">
                <FolderPlus size={16} className="ig-imp-callout-icon" />
                <div>
                  A playlist named <strong>"{existingDefaultFolder.name}"</strong> already exists ({existingDefaultFolder.songs?.length || 0} tracks). How would you like to import your {stats.selected} selected song{stats.selected === 1 ? '' : 's'}?
                </div>
              </div>

              <label className={`ig-imp-radio-card${conflictMode === 'append' ? ' selected' : ''}`}>
                <input
                  type="radio"
                  name="ig-conflict-mode"
                  checked={conflictMode === 'append'}
                  onChange={() => setConflictMode('append')}
                />
                <div>
                  <strong>Add to existing "{existingDefaultFolder.name}"</strong>
                  <p className="ig-imp-dropzone-hint">Appends new unique songs and skips duplicates. Existing tracks are preserved.</p>
                </div>
              </label>

              <label className={`ig-imp-radio-card${conflictMode === 'new' ? ' selected' : ''}`}>
                <input
                  type="radio"
                  name="ig-conflict-mode"
                  checked={conflictMode === 'new'}
                  onChange={() => setConflictMode('new')}
                />
                <div style={{ flex: 1 }}>
                  <strong>Create a new playlist</strong>
                  <p className="ig-imp-dropzone-hint" style={{ marginBottom: 8 }}>Leaves existing playlists completely untouched.</p>
                  {conflictMode === 'new' && (
                    <input
                      type="text"
                      className="ig-imp-input"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder="New playlist name"
                    />
                  )}
                </div>
              </label>
            </div>
          )}

          {/* ==================== STEP 5: SUCCESS SUMMARY ==================== */}
          {step === 'success' && importSummary && (
            <div className="ig-imp-callout ig-imp-callout-success">
              <CheckCircle2 size={20} className="ig-imp-callout-icon" />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <strong style={{ fontSize: 15 }}>
                  Imported into "{importSummary.playlistName}"
                </strong>
                <p>
                  Added <strong>{importSummary.addedCount}</strong> song{importSummary.addedCount === 1 ? '' : 's'} to your <strong>"{importSummary.playlistName}"</strong> folder.
                </p>
                {importSummary.skippedDuplicates > 0 && (
                  <p>Skipped {importSummary.skippedDuplicates} duplicate song{importSummary.skippedDuplicates === 1 ? '' : 's'}.</p>
                )}
                {importSummary.unselectedOrUnplayable > 0 && (
                  <p>{importSummary.unselectedOrUnplayable} entry/entries were left out (unselected or no playable source).</p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="ig-imp-footer">
          {step === 'input' && (
            <>
              <span className="ig-imp-dropzone-hint">
                {method === 'screenshots' ? 'Local OCR · No upload' : 'No Instagram login needed'}
              </span>
              <div className="ig-imp-footer-right">
                <button type="button" className="ig-imp-btn-secondary" onClick={() => onClose()}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="ig-imp-btn-primary"
                  onClick={method === 'screenshots' ? handleProcessScreenshots : handleProcessManualInfo}
                  disabled={method === 'screenshots' ? screenshots.length === 0 : !manualText.trim()}
                >
                  <span>
                    {method === 'screenshots'
                      ? `Scan ${screenshots.length || ''} Screenshot${screenshots.length === 1 ? '' : 's'}`
                      : 'Parse & Match Songs'}
                  </span>
                </button>
              </div>
            </>
          )}

          {step === 'processing' && (
            <div className="ig-imp-footer-right">
              <button type="button" className="ig-imp-btn-secondary" onClick={handleCancelProcessing}>
                Cancel Processing
              </button>
            </div>
          )}

          {step === 'review' && (
            <>
              <button
                type="button"
                className="ig-imp-btn-secondary"
                onClick={() => setStep('input')}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>
              <div className="ig-imp-footer-right">
                <button type="button" className="ig-imp-btn-secondary" onClick={() => onClose()}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="ig-imp-btn-primary"
                  onClick={handleStartImport}
                  disabled={stats.selected === 0}
                >
                  <FolderPlus size={14} />
                  <span>Import Selected Songs ({stats.selected})</span>
                </button>
              </div>
            </>
          )}

          {step === 'conflict' && (
            <>
              <button
                type="button"
                className="ig-imp-btn-secondary"
                onClick={() => setStep('review')}
              >
                <ArrowLeft size={14} />
                <span>Back</span>
              </button>
              <div className="ig-imp-footer-right">
                <button
                  type="button"
                  className="ig-imp-btn-primary"
                  onClick={() => {
                    const chosen = entries.filter((e) => e.selected && e.title)
                    finalizeImport({
                      mode: conflictMode,
                      folderName: conflictMode === 'new' ? newFolderName : existingDefaultFolder?.name,
                      chosen
                    })
                  }}
                >
                  <span>Confirm Import</span>
                </button>
              </div>
            </>
          )}

          {step === 'success' && (
            <div className="ig-imp-footer-right">
              <button type="button" className="ig-imp-btn-secondary" onClick={() => onClose()}>
                Close
              </button>
              <button type="button" className="ig-imp-btn-primary" onClick={handleOpenCreatedPlaylist}>
                <span>Open Playlist</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
