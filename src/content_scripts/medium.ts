import { MEDIUM_SELECTORS } from '../utils/selectors'
import type { BackgroundMessage, ContentResponse, Submission } from '../utils/types'

const SEL = MEDIUM_SELECTORS.submissions
const ED = MEDIUM_SELECTORS.editor
const DEC = MEDIUM_SELECTORS.declinePage

// ---------------------------------------------------------------------------
// DOM helpers (pola OmniPost-AI)
// ---------------------------------------------------------------------------

function waitForElement(selector: string, timeout = 10000): Promise<Element> {
  return new Promise((resolve, reject) => {
    const el = document.querySelector(selector)
    if (el) return resolve(el)
    const observer = new MutationObserver(() => {
      const found = document.querySelector(selector)
      if (found) {
        observer.disconnect()
        resolve(found)
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    setTimeout(() => {
      observer.disconnect()
      reject(new Error(`Timeout menunggu selector: ${selector}`))
    }, timeout)
  })
}

function safeClick(element: Element): void {
  const el = element as HTMLElement
  el.scrollIntoView({ block: 'center' })
  el.click()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Deteksi halaman
// ---------------------------------------------------------------------------

// Inbox publikasi: /<publication>/manage/inbox — slug bisa mengandung karakter
// non-ASCII ter-encode (médium-bercerita → /m%C3%A9dium-bercerita/manage/inbox)
const INBOX_PATH_RE = /^\/([^/]+)\/manage\/inbox\/?$/
// Detail submission (editor klasik): /p/<postId>/edit
const EDITOR_PATH_RE = /^\/p\/([^/]+)\/edit\/?$/
// Konfirmasi decline: /p/<postId>/decline
const DECLINE_PATH_RE = /^\/p\/([^/]+)\/decline\/?$/

function decodedPathname(): string {
  try {
    return decodeURIComponent(location.pathname)
  } catch {
    return location.pathname
  }
}

function isSubmissionsPage(): boolean {
  if (location.hostname !== 'medium.com' || !INBOX_PATH_RE.test(decodedPathname())) return false
  // Halaman inbox punya tab: Submissions (default) | Scheduled | Published | ...
  const tab = new URLSearchParams(location.search).get('tab')
  return tab === null || tab === 'inbox-submissions'
}

function getPublicationSlug(): string {
  return INBOX_PATH_RE.exec(decodedPathname())?.[1] ?? ''
}

function editorPostId(): string | null {
  return EDITOR_PATH_RE.exec(decodedPathname())?.[1] ?? null
}

function declinePagePostId(): string | null {
  return DECLINE_PATH_RE.exec(decodedPathname())?.[1] ?? null
}

function extractPostId(draftUrl: string): string {
  // Link editor berbentuk https://medium.com/p/<postId>/edit?source=...
  const match = /\/p\/([^/?#]+)/.exec(draftUrl)
  return match?.[1] ?? ''
}

// ---------------------------------------------------------------------------
// Halaman inbox: ekstraksi daftar submission + topik
// ---------------------------------------------------------------------------

/** Tanggal di baris berupa teks polos, mis. "Published Jun 5" / "Submitted ...". */
function extractSubmittedAt(item: Element): string {
  const time = item.querySelector('time')
  if (time) return time.getAttribute('datetime') ?? time.textContent?.trim() ?? ''
  for (const p of item.querySelectorAll('p')) {
    const text = p.textContent?.replace(/\s+/g, ' ').trim() ?? ''
    if (/^(Submitted|Published|First shared)\b/i.test(text)) return text
  }
  return ''
}

interface ApolloRef {
  __ref?: string
}

interface ApolloPost {
  tags?: ApolloRef[]
  wordCount?: number
  previewImage?: { id?: string | null }
  firstPublishedAt?: number
}

interface ApolloPostData {
  topics: string[]
  wordCount?: number
  hasImage?: boolean
  firstPublishedAt?: number
}

/**
 * Data tiap post (topik, jumlah kata, ada/tidaknya gambar, waktu publish)
 * tersedia gratis di window.__APOLLO_STATE__ yang di-embed server di halaman
 * inbox — dibaca dari <script>, bukan dari objek window (content script
 * berjalan di isolated world).
 */
function readApolloPostData(): Map<string, ApolloPostData> {
  const byPost = new Map<string, ApolloPostData>()
  const marker = 'window.__APOLLO_STATE__'
  for (const script of document.querySelectorAll('script:not([src])')) {
    const text = script.textContent ?? ''
    const idx = text.indexOf(marker)
    if (idx === -1) continue
    try {
      const eq = text.indexOf('=', idx + marker.length)
      const json = text.slice(eq + 1).trim().replace(/;\s*$/, '')
      const state = JSON.parse(json) as Record<string, ApolloPost | undefined>
      for (const [key, value] of Object.entries(state)) {
        if (!key.startsWith('Post:') || !value) continue
        const postId = key.slice('Post:'.length)
        byPost.set(postId, {
          topics: (value.tags ?? [])
            .map((tag) => tag.__ref ?? '')
            .filter((ref) => ref.startsWith('Tag:'))
            .map((ref) => ref.slice('Tag:'.length)),
          wordCount: typeof value.wordCount === 'number' ? value.wordCount : undefined,
          // previewImage.id kosong ("") kalau artikel tidak punya gambar
          hasImage:
            value.previewImage === undefined ? undefined : Boolean(value.previewImage?.id),
          firstPublishedAt: value.firstPublishedAt,
        })
      }
    } catch (err) {
      console.warn('[MPM] Gagal parse __APOLLO_STATE__:', err)
    }
    break
  }
  return byPost
}

async function getSubmissions(): Promise<ContentResponse> {
  if (!isSubmissionsPage()) {
    return {
      error: `Bukan halaman inbox tab Submissions (${location.href}). Buka medium.com/<publikasi>/manage/inbox terlebih dahulu.`,
    }
  }

  let container: Element
  try {
    container = await waitForElement(SEL.container)
  } catch {
    return {
      error:
        `Tabel daftar submission tidak ditemukan (selector: ${SEL.container}). ` +
        'Struktur halaman Medium mungkin berubah — cek src/utils/selectors.ts.',
    }
  }

  const publication = getPublicationSlug()
  const apolloData = readApolloPostData()
  const submissions: Submission[] = []

  for (const item of container.querySelectorAll(SEL.item)) {
    const draftUrl = item.querySelector<HTMLAnchorElement>(SEL.draftLink)?.href ?? ''
    const id = extractPostId(draftUrl)
    if (!id) continue // tanpa post id, baris tidak bisa di-accept/decline

    const apollo = apolloData.get(id)
    submissions.push({
      id,
      title: item.querySelector(SEL.title)?.textContent?.trim() ?? '(tanpa judul)',
      author: item.querySelector(SEL.author)?.textContent?.trim() ?? '',
      authorUrl: item.querySelector<HTMLAnchorElement>(SEL.authorLink)?.href ?? '',
      draftUrl,
      submittedAt: apollo?.firstPublishedAt
        ? new Date(apollo.firstPublishedAt).toISOString()
        : extractSubmittedAt(item),
      publication,
      topics: apollo?.topics,
      wordCount: apollo?.wordCount,
      hasImage: apollo?.hasImage,
    })
  }

  return { submissions }
}

// ---------------------------------------------------------------------------
// Halaman editor: accept & set topics
// Background service worker menavigasi tab ke /p/<id>/edit lebih dulu.
// ---------------------------------------------------------------------------

function ensureEditorPage(postId: string): string | null {
  const pageId = editorPostId()
  if (!pageId) {
    return `Bukan halaman editor (${location.href}). Aksi ini hanya bisa di https://medium.com/p/<postId>/edit.`
  }
  if (pageId !== postId) return `Halaman editor ini untuk post ${pageId}, bukan ${postId}.`
  return null
}

/** Ekstrak isi artikel dari editor: teks, jumlah kata, jumlah gambar. */
async function getContent(postId: string): Promise<ContentResponse> {
  const pageError = ensureEditorPage(postId)
  if (pageError) return { error: pageError }

  let article: Element
  try {
    article = await waitForElement(ED.articleContent, 15000)
  } catch {
    return {
      error: `Konten artikel tidak ditemukan (selector: ${ED.articleContent}). Cek src/utils/selectors.ts.`,
    }
  }
  await delay(500) // beri waktu editor selesai me-render isi

  const title = article.querySelector(ED.articleTitle)?.textContent?.trim() ?? ''
  const text = (article.textContent ?? '').replace(/\s+/g, ' ').trim()
  return {
    content: {
      title,
      text,
      wordCount: text ? text.split(/\s+/).length : 0,
      imageCount: article.querySelectorAll('img').length,
    },
  }
}

/** Klik "Approve and publish" — langsung menerima & publish, tanpa konfirmasi. */
async function acceptSubmission(postId: string): Promise<ContentResponse> {
  const pageError = ensureEditorPage(postId)
  if (pageError) return { error: pageError }

  let btn: Element
  try {
    btn = await waitForElement(ED.acceptButton)
  } catch {
    return {
      error: `Tombol "Approve and publish" tidak ditemukan (selector: ${ED.acceptButton}). Cek src/utils/selectors.ts.`,
    }
  }

  // Tombol bisa disabled sesaat sampai editor selesai load
  const deadline = Date.now() + 5000
  while (btn.hasAttribute('disabled') && Date.now() < deadline) await delay(250)

  safeClick(btn)
  await delay(1500) // beri waktu request publish terkirim
  return { success: true }
}

/** Buka popover "Change topics", kosongkan token lama, isi topik baru, simpan. */
async function setTopics(postId: string, topics: string[]): Promise<ContentResponse> {
  const pageError = ensureEditorPage(postId)
  if (pageError) return { error: pageError }

  // Item "Change topics" ada di dalam popover ⋯ — buka dulu kalau belum dirender
  let changeBtn = document.querySelector(ED.changeTopicsButton)
  if (!changeBtn) {
    const actionsBtn = await waitForElement(ED.actionsPopoverButton).catch(() => null)
    if (!actionsBtn) {
      return { error: `Tombol ⋯ tidak ditemukan (selector: ${ED.actionsPopoverButton}).` }
    }
    safeClick(actionsBtn)
    changeBtn = await waitForElement(ED.changeTopicsButton, 5000).catch(() => null)
    if (!changeBtn) {
      return { error: `Item "Change topics" tidak ditemukan (selector: ${ED.changeTopicsButton}).` }
    }
  }
  safeClick(changeBtn)

  let popover: Element
  try {
    popover = await waitForElement(ED.tagsPopover, 5000)
  } catch {
    return { error: `Popover topik tidak muncul (selector: ${ED.tagsPopover}).` }
  }

  // Hapus semua token lama
  for (let i = 0; i < 10; i++) {
    const remove = popover.querySelector<HTMLElement>(ED.tagTokenRemove)
    if (!remove) break
    safeClick(remove)
    await delay(250)
  }

  // Ketik topik baru — input contenteditable, tokenize dengan Enter
  const input = popover.querySelector<HTMLElement>(ED.tagInput)
  if (!input) return { error: `Input topik tidak ditemukan (selector: ${ED.tagInput}).` }

  for (const topic of topics.slice(0, 5)) {
    input.focus()
    document.execCommand('insertText', false, topic)
    await delay(200)
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    // Editor klasik membaca keyCode/which — tidak bisa di-set via constructor
    Object.defineProperty(enter, 'keyCode', { get: () => 13 })
    Object.defineProperty(enter, 'which', { get: () => 13 })
    input.dispatchEvent(enter)
    await delay(400)
  }

  const applied = Array.from(popover.querySelectorAll(ED.tagToken))
    .map((token) => token.getAttribute('data-value') ?? '')
    .filter(Boolean)
  if (topics.length > 0 && applied.length === 0) {
    const cancel = popover.querySelector<HTMLElement>(ED.tagsCancel)
    if (cancel) safeClick(cancel)
    return {
      error:
        'Topik gagal ditokenisasi (simulasi Enter tidak diterima editor). ' +
        'Token tidak terbentuk — perubahan dibatalkan, topik lama tidak dihapus permanen sebelum Save.',
    }
  }

  const save = popover.querySelector<HTMLElement>(ED.tagsSave)
  if (!save) return { error: `Tombol Save topik tidak ditemukan (selector: ${ED.tagsSave}).` }
  safeClick(save)
  await delay(800)
  console.debug('[MPM] Topik di-set:', applied.join(', '))
  return { success: true }
}

// ---------------------------------------------------------------------------
// Halaman /p/<id>/decline: konfirmasi decline
// ---------------------------------------------------------------------------

async function declineSubmission(postId: string, reason?: string): Promise<ContentResponse> {
  const pageId = declinePagePostId()
  if (!pageId) {
    return {
      error: `Bukan halaman konfirmasi decline (${location.href}). Aksi decline hanya bisa di https://medium.com/p/<postId>/decline.`,
    }
  }
  if (pageId !== postId) {
    return { error: `Halaman decline ini untuk post ${pageId}, bukan ${postId}.` }
  }
  if (reason) {
    // UI decline Medium tidak punya kolom alasan — hanya dicatat di log
    console.info(`[MPM] Alasan decline ${postId} (tidak dikirim ke Medium): ${reason}`)
  }

  let confirmBtn: Element
  try {
    confirmBtn = await waitForElement(DEC.confirmButton)
  } catch {
    return {
      error: `Tombol Confirm tidak ditemukan (selector: ${DEC.confirmButton}). Cek src/utils/selectors.ts.`,
    }
  }
  safeClick(confirmBtn)
  await delay(1500) // beri waktu request decline terkirim
  return { success: true }
}

// ---------------------------------------------------------------------------
// Message listener dari background service worker
// ---------------------------------------------------------------------------

// Guard idempoten: background bisa meng-inject ulang script ini via
// chrome.scripting (untuk tab yang terbuka sebelum extension di-load) —
// listener tidak boleh terdaftar dua kali agar aksi tidak tereksekusi ganda.
// Cek chrome.runtime?.id juga: script "yatim" (tab lama setelah extension
// di-reload) punya chrome.runtime undefined dan akan melempar TypeError.
const w = window as typeof window & { __mpmContentLoaded?: boolean }
if (!w.__mpmContentLoaded && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  w.__mpmContentLoaded = true

  chrome.runtime.onMessage.addListener(
    (message: BackgroundMessage, _sender, sendResponse: (response: ContentResponse) => void) => {
      const fail = (err: unknown) => sendResponse({ error: String(err) })
      switch (message.type) {
        case 'PING':
          sendResponse({ success: true })
          break
        case 'GET_SUBMISSIONS':
          getSubmissions().then(sendResponse).catch(fail)
          break
        case 'GET_CONTENT':
          getContent(message.postId).then(sendResponse).catch(fail)
          break
        case 'ACCEPT_SUBMISSION':
          acceptSubmission(message.postId).then(sendResponse).catch(fail)
          break
        case 'DECLINE_SUBMISSION':
          declineSubmission(message.postId, message.reason).then(sendResponse).catch(fail)
          break
        case 'SET_TOPICS':
          setTopics(message.postId, message.topics).then(sendResponse).catch(fail)
          break
        default:
          return
      }
      return true // response dikirim async
    },
  )

  console.debug('[Medium Publication Manager] content script aktif di', location.href)
}
