// Client-side high-accuracy open-source OCR pipeline using Tesseract.js (Apache-2.0)
// with the full-precision LSTM `tessdata_best` English model (fallback: default model),
// HTML5 Canvas preprocessing, and bounding-box layout filtering for Instagram screenshots.
// Runs 100% locally in the user's browser: screenshots are NEVER uploaded to any third-party service.

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp']
export const ALLOWED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp']
export const MAX_IMAGE_SIZE_BYTES = 15 * 1024 * 1024 // 15 MB per screenshot
export const MAX_SCREENSHOTS_PER_BATCH = 15

// Full-precision LSTM neural network traineddata (much higher accuracy on small UI fonts)
const TESSDATA_BEST_URL = 'https://tessdata.projectnaptha.com/4.0.0_best'
const TESSDATA_BEST_INT_URL = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0_best_int'

/**
 * Validate a user-selected screenshot file before reading or processing.
 */
export function validateScreenshotFile(file) {
  if (!file) {
    return { valid: false, error: 'Empty file selection.' }
  }

  const nameLower = (file.name || '').toLowerCase()
  const extValid = ALLOWED_IMAGE_EXTENSIONS.some((ext) => nameLower.endsWith(ext))
  const typeValid = ALLOWED_IMAGE_TYPES.includes((file.type || '').toLowerCase())

  if (!typeValid && !extValid) {
    return {
      valid: false,
      error: `"${file.name}" is not supported. Use JPG, JPEG, PNG, or WebP.`
    }
  }

  if (file.size === 0) {
    return {
      valid: false,
      error: `"${file.name}" appears to be empty or corrupted.`
    }
  }

  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1)
    return {
      valid: false,
      error: `"${file.name}" is ${mb} MB. Max allowed size is 15 MB per screenshot.`
    }
  }

  return { valid: true, error: null }
}

/**
 * Load a File/Blob into an HTMLImageElement.
 */
function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      if (!img.naturalWidth || !img.naturalHeight) {
        reject(new Error('Image dimensions could not be read.'))
        return
      }
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not decode image. The file may be corrupted.'))
    }
    img.src = url
  })
}

/**
 * OpenCV-style lightweight preprocessing on HTML5 Canvas to boost OCR accuracy
 * on Instagram screenshots (both Light Mode and Dark Mode):
 * 1. Upscale to crisp target width (1600px–2400px) for clean LSTM character segmentation
 * 2. Luminance grayscale conversion
 * 3. Detect dark background & auto-invert to dark text on white background
 * 4. Percentile contrast stretching (removes muddy gray tones)
 * 5. Mild unsharp-style local contrast boost (or high-contrast binarization when toggled)
 */
export async function preprocessScreenshot(file, options = {}) {
  const { binarize = false, autoInvertDark = true } = options
  const img = await loadImageFromFile(file)

  const srcW = img.naturalWidth
  const srcH = img.naturalHeight

  let scale = 1
  if (srcW < 1600) {
    scale = Math.min(2.5, 1650 / srcW)
  } else if (srcW > 2400) {
    scale = 2400 / srcW
  }

  const width = Math.max(1, Math.round(srcW * scale))
  const height = Math.max(1, Math.round(srcH * scale))

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable in this browser.')
  }

  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, width, height)

  const imageData = ctx.getImageData(0, 0, width, height)
  const data = imageData.data
  const pixelCount = width * height
  const gray = new Uint8Array(pixelCount)
  const hist = new Uint32Array(256)

  let sumLum = 0
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
    gray[p] = lum
    hist[lum]++
    sumLum += lum
  }

  const avgLum = sumLum / Math.max(1, pixelCount)
  const isDarkTheme = autoInvertDark && avgLum < 120

  // Percentile-based min/max for contrast stretching (1st and 99th percentile)
  const lowTarget = pixelCount * 0.01
  const highTarget = pixelCount * 0.99
  let acc = 0
  let pLow = 0
  let pHigh = 255
  for (let i = 0; i < 256; i++) {
    acc += hist[i]
    if (acc >= lowTarget) {
      pLow = i
      break
    }
  }
  acc = 0
  for (let i = 255; i >= 0; i--) {
    acc += hist[i]
    if (acc >= pixelCount - highTarget) {
      pHigh = i
      break
    }
  }
  const range = Math.max(1, pHigh - pLow)

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    let val = ((gray[p] - pLow) / range) * 255
    if (val < 0) val = 0
    if (val > 255) val = 255

    // Invert dark-mode Instagram screenshots so Tesseract reads dark ink on white paper
    if (isDarkTheme) {
      val = 255 - val
    }

    if (binarize) {
      val = val > 165 ? 255 : val < 95 ? 0 : Math.round(val)
    } else {
      // Gentle S-curve push around mid-gray sharpens thin anti-aliased UI fonts
      const norm = val / 255
      const sharpened = norm < 0.5 ? Math.pow(norm * 2, 1.15) / 2 : 1 - Math.pow((1 - norm) * 2, 1.15) / 2
      val = Math.round(sharpened * 255)
    }

    data[i] = val
    data[i + 1] = val
    data[i + 2] = val
    data[i + 3] = 255
  }

  ctx.putImageData(imageData, 0, 0)
  return { canvas, isDarkTheme, width, height }
}

/**
 * Filter Tesseract bounding-box lines to strip phone status bars, bottom nav icons,
 * and tiny cover-art labels, keeping track-list text in clean top-to-bottom order.
 */
function filterLayoutLines(rawLines, imgWidth, imgHeight) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return []

  const hasBbox = rawLines.some((l) => l?.bbox && typeof l.bbox.y0 === 'number')
  if (!hasBbox || !imgHeight || !imgWidth) {
    return rawLines.map((line) => ({
      text: line.text || '',
      confidence: typeof line.confidence === 'number' ? line.confidence : 70
    }))
  }

  const isPortraitPhone = imgHeight >= imgWidth * 1.25
  const topCutoff = isPortraitPhone ? imgHeight * 0.055 : 0
  const bottomCutoff = isPortraitPhone ? imgHeight * 0.945 : imgHeight
  const minLineHeight = imgHeight * 0.008

  return rawLines
    .filter((line) => {
      const text = (line.text || '').trim()
      if (!text) return false
      const b = line.bbox
      if (!b) return true
      const lineHeight = Math.max(0, b.y1 - b.y0)
      if (b.y1 < topCutoff) return false // status bar clock / battery / signal
      if (b.y0 > bottomCutoff) return false // bottom app navigation bar
      if (lineHeight > 0 && lineHeight < minLineHeight) return false // microscopic icon/cover text
      return true
    })
    .sort((a, b) => (a.bbox?.y0 ?? 0) - (b.bbox?.y0 ?? 0))
    .map((line) => ({
      text: line.text || '',
      confidence: typeof line.confidence === 'number' ? line.confidence : 70
    }))
}

/**
 * Create the highest-accuracy Tesseract.js LSTM worker available,
 * trying `4.0.0_best` -> `4.0.0_best_int` -> default model gracefully.
 */
async function createAccurateWorker(createWorker, oem, logger) {
  const attempts = [
    { label: 'LSTM Best (high accuracy)', options: { langPath: TESSDATA_BEST_URL, logger } },
    { label: 'LSTM Best-Int (balanced)', options: { langPath: TESSDATA_BEST_INT_URL, logger } },
    { label: 'Standard LSTM (fallback)', options: { logger } }
  ]

  let lastErr = null
  for (const attempt of attempts) {
    try {
      const worker = await createWorker('eng', oem ?? 1, attempt.options)
      return { worker, modelLabel: attempt.label }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error('Could not load any Tesseract.js English model.')
}

/**
 * Process one or more screenshots locally using the high-accuracy Tesseract.js LSTM worker.
 * Reports progress through onProgress({ stage, fileIndex, totalFiles, fileName, progress, message, modelLabel }).
 */
export async function runLocalOcrBatch(files, options = {}) {
  const { onProgress, preprocess = true, binarize = false, signal } = options
  if (!Array.isArray(files) || files.length === 0) {
    return { results: [], errors: [], modelLabel: '' }
  }

  const report = (payload) => {
    if (typeof onProgress === 'function') onProgress(payload)
  }

  report({
    stage: 'loading_engine',
    fileIndex: 0,
    totalFiles: files.length,
    fileName: '',
    progress: 0.02,
    message: 'Loading high-accuracy Tesseract.js LSTM Best model...'
  })

  // Dynamic import so Tesseract.js never increases initial app bundle load time
  const Tesseract = await import('tesseract.js')
  const createWorker = Tesseract.createWorker || Tesseract.default?.createWorker
  const OEM = Tesseract.OEM || Tesseract.default?.OEM
  const PSM = Tesseract.PSM || Tesseract.default?.PSM
  if (typeof createWorker !== 'function') {
    throw new Error('Could not initialize Tesseract.js OCR worker.')
  }

  let activeFileIndex = 0
  let activeFileName = ''

  const logger = (m) => {
    if (m && typeof m.progress === 'number') {
      const base = activeFileIndex / files.length
      const span = 1 / files.length
      const msgMap = {
        'loading tesseract core': 'Loading OCR runtime...',
        'initializing tesseract': 'Initializing high-accuracy LSTM engine...',
        'loading language traineddata': 'Downloading LSTM Best English model (cached locally)...',
        'initializing api': 'Preparing text recognition...',
        'recognizing text': `Reading "${activeFileName}" with LSTM Best...`
      }
      report({
        stage: m.status === 'recognizing text' ? 'recognizing' : 'loading_engine',
        fileIndex: activeFileIndex,
        totalFiles: files.length,
        fileName: activeFileName,
        progress: Math.min(0.99, base + m.progress * span),
        message: msgMap[m.status] || `Processing (${Math.round(m.progress * 100)}%)...`
      })
    }
  }

  const { worker, modelLabel } = await createAccurateWorker(createWorker, OEM?.LSTM_ONLY ?? 1, logger)

  const results = []
  const errors = []

  try {
    if (typeof worker.setParameters === 'function') {
      await worker.setParameters({
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
        tessedit_pageseg_mode: PSM?.AUTO ?? '3'
      })
    }

    for (let i = 0; i < files.length; i++) {
      if (signal?.aborted) {
        throw new Error('OCR processing cancelled.')
      }

      const file = files[i]
      activeFileIndex = i
      activeFileName = file.name || `Screenshot ${i + 1}`

      try {
        report({
          stage: 'preprocessing',
          fileIndex: i,
          totalFiles: files.length,
          fileName: activeFileName,
          progress: i / files.length,
          message: `Enhancing "${activeFileName}" for high-accuracy OCR...`,
          modelLabel
        })

        let inputSource = file
        let isDarkTheme = false
        let imgW = 0
        let imgH = 0

        if (preprocess) {
          const processed = await preprocessScreenshot(file, { binarize, autoInvertDark: true })
          inputSource = processed.canvas
          isDarkTheme = processed.isDarkTheme
          imgW = processed.width
          imgH = processed.height
        } else {
          const img = await loadImageFromFile(file)
          imgW = img.naturalWidth
          imgH = img.naturalHeight
        }

        const response = await worker.recognize(inputSource)
        const data = response?.data || {}
        const text = data.text || ''
        const lines = filterLayoutLines(data.lines, imgW, imgH)

        results.push({
          fileName: activeFileName,
          text,
          lines,
          confidence: typeof data.confidence === 'number' ? Math.round(data.confidence) : 0,
          isDarkTheme,
          modelLabel
        })
      } catch (err) {
        errors.push({
          fileName: activeFileName,
          error: err?.message || 'Failed to read text from this screenshot.'
        })
      }
    }
  } finally {
    try {
      await worker.terminate()
    } catch {
      // Ignore cleanup errors
    }
  }

  return { results, errors, modelLabel }
}
