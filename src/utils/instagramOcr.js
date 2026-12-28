// Client-side open-source OCR pipeline using Tesseract.js (Apache-2.0)
// and lightweight HTML5 Canvas image preprocessing.
// Runs 100% locally in the user's browser: screenshots are NEVER uploaded to any third-party AI service.

export const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp']
export const ALLOWED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp']
export const MAX_IMAGE_SIZE_BYTES = 15 * 1024 * 1024 // 15 MB per screenshot
export const MAX_SCREENSHOTS_PER_BATCH = 15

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
 * 1. Auto-upscale small images / gently cap huge images for speed & memory safety
 * 2. Luminance grayscale conversion
 * 3. Detect dark background & auto-invert to dark text on white background (best for Tesseract)
 * 4. Percentile contrast stretching (removes muddy gray tones)
 * 5. Optional soft threshold binarization for crisp small fonts
 */
export async function preprocessScreenshot(file, options = {}) {
  const { binarize = false, autoInvertDark = true } = options
  const img = await loadImageFromFile(file)

  const srcW = img.naturalWidth
  const srcH = img.naturalHeight

  // Keep effective width between 1100px and 2200px for crisp OCR without excessive RAM usage
  let scale = 1
  if (srcW < 1100) {
    scale = Math.min(2.5, 1300 / srcW)
  } else if (srcW > 2200) {
    scale = 2200 / srcW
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
  const isDarkTheme = autoInvertDark && avgLum < 115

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
      // Soft adaptive-style cutoff biased slightly above mid-gray for thin sans-serif fonts
      val = val > 158 ? 255 : val < 95 ? 0 : Math.round(val)
    } else {
      val = Math.round(val)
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
 * Process one or more screenshots locally using a lazily-loaded Tesseract.js worker.
 * Reports progress through onProgress({ stage, fileIndex, totalFiles, fileName, progress, message }).
 */
export async function runLocalOcrBatch(files, options = {}) {
  const { onProgress, preprocess = true, binarize = false, signal } = options
  if (!Array.isArray(files) || files.length === 0) {
    return { results: [], errors: [] }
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
    message: 'Loading local Tesseract.js OCR engine...'
  })

  // Dynamic import so Tesseract.js never increases initial app bundle load time
  const Tesseract = await import('tesseract.js')
  const createWorker = Tesseract.createWorker || Tesseract.default?.createWorker
  if (typeof createWorker !== 'function') {
    throw new Error('Could not initialize Tesseract.js OCR worker.')
  }

  let activeFileIndex = 0
  let activeFileName = ''

  const worker = await createWorker('eng', 1, {
    logger: (m) => {
      if (m && typeof m.progress === 'number') {
        const base = activeFileIndex / files.length
        const span = 1 / files.length
        const msgMap = {
          'loading tesseract core': 'Loading OCR runtime...',
          'initializing tesseract': 'Initializing OCR engine...',
          'loading language traineddata': 'Loading English text model...',
          'initializing api': 'Preparing text recognition...',
          'recognizing text': `Reading "${activeFileName}"...`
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
  })

  const results = []
  const errors = []

  try {
    // Page segmentation mode 6 works cleanly for uniform blocks/lists of song entries
    if (typeof worker.setParameters === 'function') {
      await worker.setParameters({
        preserve_interword_spaces: '1'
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
          message: `Preprocessing "${activeFileName}"...`
        })

        let inputSource = file
        let isDarkTheme = false
        if (preprocess) {
          const processed = await preprocessScreenshot(file, { binarize, autoInvertDark: true })
          inputSource = processed.canvas
          isDarkTheme = processed.isDarkTheme
        }

        const response = await worker.recognize(inputSource)
        const data = response?.data || {}
        const text = data.text || ''
        const lines = Array.isArray(data.lines)
          ? data.lines.map((line) => ({
              text: line.text || '',
              confidence: typeof line.confidence === 'number' ? line.confidence : 70
            }))
          : []

        results.push({
          fileName: activeFileName,
          text,
          lines,
          confidence: typeof data.confidence === 'number' ? Math.round(data.confidence) : 0,
          isDarkTheme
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

  return { results, errors }
}
