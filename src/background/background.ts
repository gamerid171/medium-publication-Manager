import type {
  ArticleContent,
  BackgroundMessage,
  ContentResponse,
  Instruction,
  PopupMessage,
  PopupState,
  Review,
  Settings,
  Submission,
} from '../utils/types'
import { DEFAULT_SETTINGS } from '../utils/types'

const ALARM_NAME = 'checkSubmissions'
/** Batas kunjungan halaman artikel (untuk analisis LLM) per cycle check */
const MAX_CONTENT_FETCHES_PER_CYCLE = 5

// ---------------------------------------------------------------------------
// Settings & state (chrome.storage)
// ---------------------------------------------------------------------------

async function getSettings(): Promise<Settings> {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS)
  return stored as Settings
}

async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.sync.set(settings)
  await scheduleAlarm(settings.checkIntervalMinutes)
}

interface LocalState {
  submissions: Submission[]
  lastCheckedAt: string | null
  lastError: string | null
  /** Fingerprint settings saat review terakhir — berubah = cache review batal */
  reviewSettingsKey: string
}

const LOCAL_DEFAULTS: LocalState = {
  submissions: [],
  lastCheckedAt: null,
  lastError: null,
  reviewSettingsKey: '',
}

async function getLocalState(): Promise<LocalState> {
  const stored = await chrome.storage.local.get(LOCAL_DEFAULTS)
  return stored as LocalState
}

async function getState(): Promise<PopupState> {
  const [settings, local] = await Promise.all([getSettings(), getLocalState()])
  return {
    settings,
    submissions: local.submissions,
    lastCheckedAt: local.lastCheckedAt,
    lastError: local.lastError,
    llmReady: settings.llmApiKey.trim().length > 0,
  }
}

// ---------------------------------------------------------------------------
// Tab management (pola OmniPost-AI)
// ---------------------------------------------------------------------------

function inboxUrl(publication: string): string {
  return `https://medium.com/${encodeURIComponent(publication)}/manage/inbox`
}

// Halaman detail submission (editor) — tempat accept, set topics, baca konten
function editorUrl(postId: string): string {
  return `https://medium.com/p/${encodeURIComponent(postId)}/edit`
}

// Halaman konfirmasi decline — dibuka langsung, tanpa lewat tombol di editor
function declineUrl(postId: string): string {
  return `https://medium.com/p/${encodeURIComponent(postId)}/decline`
}

function waitForTabComplete(tabId: number, timeoutMs = 30000): Promise<void> {
  return new Promise((resolve, reject) => {
    const listener = (updatedTabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        cleanup()
        resolve()
      }
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Timeout menunggu tab Medium selesai dimuat'))
    }, timeoutMs)
    function cleanup() {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(listener)
    }
    chrome.tabs.onUpdated.addListener(listener)
    // Cek langsung, kalau tab sudah selesai load sebelum listener terpasang
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === 'complete') {
          cleanup()
          resolve()
        }
      })
      .catch((err) => {
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      })
  })
}

function samePath(tabUrl: string | undefined, targetUrl: string): boolean {
  if (!tabUrl) return false
  try {
    const decode = (u: string) => {
      const { pathname } = new URL(u)
      try {
        return decodeURIComponent(pathname).replace(/\/$/, '')
      } catch {
        return pathname.replace(/\/$/, '')
      }
    }
    return decode(tabUrl) === decode(targetUrl)
  } catch {
    return false
  }
}

async function ensureTab(url: string, forceReload = false): Promise<number> {
  const mediumTabs = await chrome.tabs.query({ url: 'https://medium.com/*' })

  // 1. Tab yang sudah berada di halaman target
  const onTarget = mediumTabs.find((t) => samePath(t.url, url))
  if (onTarget?.id != null) {
    if (forceReload) {
      // Halaman inbox = SPA; DOM & __APOLLO_STATE__ adalah snapshot saat load.
      // Tanpa reload, accept/decline manual atau perubahan topik tidak terbaca.
      await chrome.tabs.reload(onTarget.id)
      await delay(300) // tunggu status tab berubah ke loading dulu
      await waitForTabComplete(onTarget.id)
    } else if (onTarget.status !== 'complete') {
      await waitForTabComplete(onTarget.id)
    }
    return onTarget.id
  }

  // 2. Reuse tab medium.com lain, arahkan ke target
  const reusable = mediumTabs.find((t) => t.id != null)
  const tab =
    reusable?.id != null
      ? await chrome.tabs.update(reusable.id, { url })
      : await chrome.tabs.create({ url, active: false })

  if (tab?.id == null) throw new Error('Gagal membuka tab Medium')
  await waitForTabComplete(tab.id)
  return tab.id
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Tab yang sudah terbuka SEBELUM extension di-load/reload tidak punya content
 * script (Chrome hanya inject saat halaman dimuat). Inject ulang secara
 * programatik — file diambil dari manifest hasil build, dan content script
 * punya guard supaya listener tidak terdaftar ganda.
 */
async function injectContentScript(tabId: number): Promise<void> {
  const files = chrome.runtime.getManifest().content_scripts?.[0]?.js ?? []
  if (files.length === 0) return
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [...files] })
  } catch (err) {
    console.warn('[MPM] Gagal inject content script:', err)
  }
}

async function sendToTab<T extends ContentResponse>(
  tabId: number,
  message: BackgroundMessage,
  retries = 5,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return (await chrome.tabs.sendMessage(tabId, message)) as T
    } catch (err) {
      // Content script belum ready, atau tab terbuka sebelum extension
      // di-load (tidak ada content script sama sekali) — inject lalu retry
      lastError = err
      if (attempt === 1) await injectContentScript(tabId)
      if (attempt < retries) await delay(1000 * attempt)
    }
  }
  throw new Error(`Content script tidak merespons setelah ${retries}x percobaan: ${String(lastError)}`)
}

// ---------------------------------------------------------------------------
// LLM (endpoint OpenAI-compatible, mis. Hermes by Nous Research)
// ---------------------------------------------------------------------------

function slugify(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '-')
}

interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/** Panggil endpoint OpenAI-compatible; return isi pesan balasan model. */
async function llmChat(settings: Settings, messages: ChatMessage[]): Promise<string> {
  const base = settings.llmBaseUrl.trim().replace(/\/+$/, '')
  if (!base) throw new Error('Base URL LLM belum diisi di Settings')
  if (!settings.llmApiKey.trim()) throw new Error('API key LLM belum diisi di Settings')

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llmApiKey.trim()}`,
    },
    body: JSON.stringify({ model: settings.llmModel, temperature: 0.2, messages }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    // Server membalas halaman web → base URL bukan endpoint API
    if (/<!doctype|<html/i.test(body)) {
      throw new Error(
        `HTTP ${res.status} — base URL tampaknya BUKAN endpoint API (server membalas halaman web). ` +
          'Periksa "LLM base URL" di Settings: ambil dari dashboard/dokumentasi penyedia, ' +
          'umumnya diakhiri /v1. Gunakan tombol "Test LLM" untuk memverifikasi.',
      )
    }
    throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 200)}`)
  }

  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  return data.choices?.[0]?.message?.content ?? ''
}

/** Tes koneksi LLM dengan prompt kecil (dipakai tombol "Test LLM" di popup). */
async function testLlm(settings: Settings): Promise<{ ok: boolean; message: string }> {
  try {
    const reply = await llmChat(settings, [{ role: 'user', content: 'Balas dengan satu kata: OK' }])
    return { ok: true, message: `Terhubung ✓ — respons model: "${reply.trim().slice(0, 60)}"` }
  } catch (err) {
    return { ok: false, message: String(err) }
  }
}

/**
 * Minta LLM memilih topik genre yang sesuai untuk artikel — HANYA dari daftar
 * genre milik user. Persona/kriteria editor diambil dari settings.llmPrompt;
 * instruksi format JSON & daftar genre ditambahkan oleh kode supaya parsing
 * tetap andal meskipun prompt diedit.
 */
async function suggestGenreTopics(settings: Settings, article: ArticleContent): Promise<string[]> {
  const content = await llmChat(settings, [
    {
      role: 'system',
      content:
        `${settings.llmPrompt.trim()}\n\n` +
        `Pilih topik HANYA dari daftar berikut (jangan mengarang topik baru): ${settings.genreTopics.join(', ')}.\n` +
        'Jawab HANYA dengan JSON valid berformat {"topics": ["..."]} berisi 1 sampai 2 topik dari daftar.',
    },
    {
      role: 'user',
      content: `Judul artikel: ${article.title}\n\nIsi artikel:\n${article.text.slice(0, 8000)}`,
    },
  ])
  const jsonMatch = /\{[\s\S]*?\}/.exec(content)
  if (!jsonMatch) throw new Error(`Respons LLM tidak berisi JSON: ${content.slice(0, 120)}`)

  const parsed = JSON.parse(jsonMatch[0]) as { topics?: unknown[] }
  const allowed = new Map(settings.genreTopics.map((t) => [slugify(t), slugify(t)]))
  const picked = (parsed.topics ?? [])
    .map((t) => allowed.get(slugify(String(t))))
    .filter((t): t is string => Boolean(t))
  if (picked.length === 0) throw new Error('LLM tidak memilih topik dari daftar genre')
  return [...new Set(picked)].slice(0, 2)
}

// ---------------------------------------------------------------------------
// Review engine — aturan publikasi (semuanya bisa diatur di Settings)
//   1. Jumlah kata harus > minWords (0 = nonaktif), kalau tidak → decline
//   2. Topik harus memuat salah satu genre dari daftar; kalau belum → baca
//      artikel & minta LLM menyarankan genre dari daftar
//   3. requirePhoto: artikel harus punya foto — kalau tidak → review manual
// ---------------------------------------------------------------------------

interface ReviewContext {
  settings: Settings
  /** Ambil isi artikel (navigasi ke editor); null kalau jatah cycle ini habis */
  fetchContent: (postId: string) => Promise<ArticleContent | null>
}

async function buildReview(ctx: ReviewContext, submission: Submission): Promise<Review> {
  const reviewedAt = new Date().toISOString()
  const reasons: string[] = []
  const { settings } = ctx

  // Aturan 1 — jumlah kata (minWords 0 = nonaktif)
  if (settings.minWords > 0) {
    if (typeof submission.wordCount !== 'number') {
      return {
        recommendation: 'review',
        reasons: ['jumlah kata tidak terbaca dari inbox'],
        reviewedAt,
      }
    }
    if (submission.wordCount <= settings.minWords) {
      return {
        recommendation: 'decline',
        reasons: [`${submission.wordCount} kata (syarat: > ${settings.minWords})`],
        reviewedAt,
      }
    }
    reasons.push(`${submission.wordCount} kata ✓`)
  }

  // Aturan 3 — foto (previewImage kosong = artikel tanpa gambar)
  const noImage = settings.requirePhoto && submission.hasImage === false
  if (settings.requirePhoto) {
    if (noImage) reasons.push('tidak ada foto ✗')
    else if (submission.hasImage === true) reasons.push('ada foto ✓')
    else reasons.push('foto tidak terdeteksi')
  }

  // Aturan 2 — topik genre
  const genreSlugs = new Set(settings.genreTopics.map(slugify))
  const matched = (submission.topics ?? []).filter((t) => genreSlugs.has(slugify(t)))
  let suggestedTopics: string[] | undefined

  if (matched.length > 0) {
    reasons.push(`genre: ${matched.join(', ')} ✓`)
  } else {
    // Genre belum ada → butuh isi artikel + LLM untuk saran
    if (!settings.llmApiKey.trim()) {
      reasons.push('genre belum ada — isi API key LLM di Settings untuk dapat saran topik')
      return { recommendation: 'review', reasons, reviewedAt }
    }
    const article = await ctx.fetchContent(submission.id)
    if (article === null) {
      reasons.push('genre belum ada — antre analisis LLM di cycle berikutnya')
      return { recommendation: 'review', reasons, pending: true, reviewedAt }
    }
    try {
      const genres = await suggestGenreTopics(settings, article)
      suggestedTopics = [...new Set([...(submission.topics ?? []), ...genres])].slice(0, 5)
      reasons.push(`genre disarankan LLM: ${genres.join(', ')}`)
    } catch (err) {
      reasons.push(`saran genre gagal: ${String(err)}`)
      // pending → tidak di-cache, dicoba ulang di cycle berikutnya
      return { recommendation: 'review', reasons, pending: true, reviewedAt }
    }
  }

  // Keputusan akhir: foto wajib ada; tanpa foto → review manual
  if (noImage) return { recommendation: 'review', reasons, suggestedTopics, reviewedAt }
  return { recommendation: 'accept', reasons, suggestedTopics, reviewedAt }
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
}

/** Fingerprint bagian settings yang mempengaruhi hasil review. */
function reviewSettingsKey(settings: Settings): string {
  return JSON.stringify({
    genres: settings.genreTopics.map(slugify).sort(),
    llmReady: settings.llmApiKey.trim().length > 0,
    model: settings.llmModel,
    minWords: settings.minWords,
    requirePhoto: settings.requirePhoto,
    prompt: settings.llmPrompt,
  })
}

async function reviewSubmissions(settings: Settings, submissions: Submission[]): Promise<void> {
  const previous = await getLocalState()
  const settingsKey = reviewSettingsKey(settings)
  // Settings review berubah (daftar genre / API key / model) → semua cache batal
  const cacheValid = previous.reviewSettingsKey === settingsKey
  const previousById = new Map(
    cacheValid ? previous.submissions.map((s) => [s.id, s] as const) : [],
  )

  let contentFetches = 0
  const ctx: ReviewContext = {
    settings,
    fetchContent: async (postId) => {
      if (contentFetches >= MAX_CONTENT_FETCHES_PER_CYCLE) return null
      contentFetches++
      const tabId = await ensureTab(editorUrl(postId))
      const response = await sendToTab(tabId, { type: 'GET_CONTENT', postId })
      if ('content' in response) return response.content
      throw new Error('error' in response ? response.error : 'GET_CONTENT gagal')
    },
  }

  for (const submission of submissions) {
    const prev = previousById.get(submission.id)
    const unchanged =
      prev?.review &&
      !prev.review.pending &&
      prev.wordCount === submission.wordCount &&
      prev.hasImage === submission.hasImage &&
      sameStringArray(prev.topics, submission.topics)
    if (unchanged && prev.review) {
      submission.review = prev.review // data tidak berubah → pakai review lama
      continue
    }
    try {
      submission.review = await buildReview(ctx, submission)
    } catch (err) {
      submission.review = {
        recommendation: 'review',
        reasons: [`review gagal: ${String(err)}`],
        pending: true, // dicoba ulang di cycle berikutnya
        reviewedAt: new Date().toISOString(),
      }
    }
  }

  await chrome.storage.local.set({ reviewSettingsKey: settingsKey })
}

// ---------------------------------------------------------------------------
// Eksekusi aksi di Medium
//   accept : /p/<id>/edit → (opsional) SET_TOPICS → klik "Approve and publish"
//   decline: /p/<id>/decline → klik Confirm
// ---------------------------------------------------------------------------

async function executeInstruction(instruction: Instruction): Promise<void> {
  const { postId, action } = instruction

  if (action === 'accept') {
    const tabId = await ensureTab(editorUrl(postId))
    if (instruction.topics && instruction.topics.length > 0) {
      const topicsResult = await sendToTab(tabId, {
        type: 'SET_TOPICS',
        postId,
        topics: instruction.topics,
      })
      if ('error' in topicsResult) {
        // Topik gagal di-set → jangan publish; biarkan review manual
        throw new Error(`SET_TOPICS gagal, accept dibatalkan: ${topicsResult.error}`)
      }
    }
    const result = await sendToTab(tabId, { type: 'ACCEPT_SUBMISSION', postId })
    if ('error' in result) throw new Error(result.error)
    return
  }

  const tabId = await ensureTab(declineUrl(postId))
  const result = await sendToTab(tabId, {
    type: 'DECLINE_SUBMISSION',
    postId,
    reason: instruction.reason,
  })
  if ('error' in result) throw new Error(result.error)
}

// ---------------------------------------------------------------------------
// Periodic check
// ---------------------------------------------------------------------------

function notifyNewSubmissions(count: number): void {
  const icon = chrome.runtime.getManifest().icons?.['128'] ?? ''
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL(icon),
    title: 'Medium Publication Manager',
    message: `${count} submission baru menunggu review`,
  })
}

async function readInbox(publication: string): Promise<Submission[]> {
  // forceReload: pastikan data segar (aksi manual di Medium ikut terbaca)
  const tabId = await ensureTab(inboxUrl(publication), true)
  const response = await sendToTab(tabId, { type: 'GET_SUBMISSIONS' })
  if ('error' in response) throw new Error(response.error)
  if (!('submissions' in response)) throw new Error('Respons content script tidak dikenal')
  return response.submissions
}

let checkInProgress = false

async function checkSubmissions(): Promise<PopupState> {
  if (checkInProgress) return getState()
  checkInProgress = true
  try {
    const settings = await getSettings()
    const previous = await getLocalState()

    let submissions = await readInbox(settings.publication)

    const previousIds = new Set(previous.submissions.map((s) => s.id))
    const fresh = submissions.filter((s) => !previousIds.has(s.id))
    if (fresh.length > 0) notifyNewSubmissions(fresh.length)

    // Review 3 aturan (bisa navigasi ke halaman artikel untuk analisis LLM)
    await reviewSubmissions(settings, submissions)
    await chrome.storage.local.set({
      submissions,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    })

    // Mode auto-execute: saran accept/decline langsung dieksekusi
    if (settings.autoExecute) {
      const actionable = submissions.filter(
        (s) => s.review?.recommendation === 'accept' || s.review?.recommendation === 'decline',
      )
      for (const s of actionable) {
        try {
          await executeInstruction({
            postId: s.id,
            action: s.review!.recommendation as 'accept' | 'decline',
            topics: s.review!.suggestedTopics,
            reason: s.review!.reasons.join('; '),
          })
          await delay(2000)
        } catch (err) {
          console.warn(`[MPM] Auto-execute ${s.id} gagal:`, err)
        }
      }
      if (actionable.length > 0) {
        // Baca ulang inbox setelah eksekusi supaya daftar tersimpan akurat
        submissions = await readInbox(settings.publication)
        await reviewSubmissions(settings, submissions)
        await chrome.storage.local.set({ submissions })
      }
    }

    // Kembalikan tab ke inbox (analisis konten/eksekusi bisa berpindah halaman)
    await ensureTab(inboxUrl(settings.publication)).catch(() => undefined)

    return getState()
  } catch (err) {
    await chrome.storage.local.set({
      lastCheckedAt: new Date().toISOString(),
      lastError: String(err),
    })
    return getState()
  } finally {
    checkInProgress = false
  }
}

/** Eksekusi manual dari tombol popup (Terima/Tolak). */
async function executeFromPopup(postId: string, action: 'accept' | 'decline'): Promise<PopupState> {
  const local = await getLocalState()
  const submission = local.submissions.find((s) => s.id === postId)
  if (!submission) throw new Error(`Submission ${postId} tidak ditemukan di data lokal`)

  await executeInstruction({
    postId,
    action,
    topics: action === 'accept' ? submission.review?.suggestedTopics : undefined,
  })
  return checkSubmissions() // refresh daftar setelah aksi
}

// ---------------------------------------------------------------------------
// Alarms & lifecycle
// ---------------------------------------------------------------------------

async function scheduleAlarm(periodInMinutes: number): Promise<void> {
  await chrome.alarms.clear(ALARM_NAME)
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: Math.max(1, periodInMinutes) })
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    const settings = await getSettings()
    await chrome.storage.sync.set(settings) // persist default untuk key yang belum ada
    await scheduleAlarm(settings.checkIntervalMinutes)
  })()
})

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    const settings = await getSettings()
    await scheduleAlarm(settings.checkIntervalMinutes)
  })()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void checkSubmissions()
})

// ---------------------------------------------------------------------------
// Messages dari popup
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener(
  (message: PopupMessage, _sender, sendResponse: (response: unknown) => void) => {
    switch (message.type) {
      case 'CHECK_NOW':
        checkSubmissions()
          .then(sendResponse)
          .catch((err) => sendResponse({ error: String(err) }))
        break
      case 'GET_STATE':
        getState()
          .then(sendResponse)
          .catch((err) => sendResponse({ error: String(err) }))
        break
      case 'SAVE_SETTINGS':
        saveSettings(message.settings)
          .then(() => getState())
          .then(sendResponse)
          .catch((err) => sendResponse({ error: String(err) }))
        break
      case 'EXECUTE_ACTION':
        executeFromPopup(message.postId, message.action)
          .then(sendResponse)
          .catch((err) => sendResponse({ error: String(err) }))
        break
      case 'TEST_LLM':
        // Dites dengan isian form terkini (belum tentu tersimpan)
        testLlm(message.settings)
          .then(sendResponse)
          .catch((err) => sendResponse({ ok: false, message: String(err) }))
        break
      default:
        return
    }
    return true // response dikirim async
  },
)
