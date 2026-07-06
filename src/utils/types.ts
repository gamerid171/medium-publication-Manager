export interface Submission {
  id: string
  title: string
  author: string
  authorUrl: string
  draftUrl: string
  submittedAt: string
  publication: string
  /** Topik/tag artikel (slug), dari __APOLLO_STATE__ halaman inbox */
  topics?: string[]
  /** Jumlah kata, dari __APOLLO_STATE__ halaman inbox */
  wordCount?: number
  /** true kalau previewImage.id terisi (proxy "artikel punya gambar") */
  hasImage?: boolean
  /** Hasil review otomatis berdasarkan aturan publikasi */
  review?: Review
}

export interface Review {
  recommendation: 'accept' | 'decline' | 'review'
  /** Penjelasan singkat tiap aturan yang dicek */
  reasons: string[]
  /** Topik final yang dipasang saat accept (topik lama + saran genre, max 5) */
  suggestedTopics?: string[]
  /** true = review belum final (mis. antre analisis LLM cycle berikutnya) */
  pending?: boolean
  reviewedAt: string
}

/** Isi artikel hasil GET_CONTENT dari halaman editor */
export interface ArticleContent {
  title: string
  text: string
  wordCount: number
  imageCount: number
}

export interface Instruction {
  postId: string
  action: 'accept' | 'decline'
  /** Catatan: UI decline Medium tidak punya kolom alasan — reason hanya dicatat di log */
  reason?: string
  /** Kalau diisi pada action accept: topik di-set dulu sebelum publish */
  topics?: string[]
}

export type BackgroundMessage =
  | { type: 'PING' }
  | { type: 'GET_SUBMISSIONS' }
  | { type: 'GET_CONTENT'; postId: string }
  | { type: 'ACCEPT_SUBMISSION'; postId: string }
  | { type: 'DECLINE_SUBMISSION'; postId: string; reason?: string }
  | { type: 'SET_TOPICS'; postId: string; topics: string[] }

export type ContentResponse =
  | { submissions: Submission[] }
  | { content: ArticleContent }
  | { success: boolean }
  | { error: string }

export interface Settings {
  /** Slug publikasi, mis. "médium-bercerita" (bagian URL setelah medium.com/) */
  publication: string
  /** Interval periodic check dalam menit */
  checkIntervalMinutes: number
  /** Base URL endpoint OpenAI-compatible tempat model (mis. Hermes) berjalan */
  llmBaseUrl: string
  llmApiKey: string
  llmModel: string
  /** Aturan 1: jumlah kata harus LEBIH DARI nilai ini; 0 = aturan nonaktif */
  minWords: number
  /** Daftar topik genre klasifikasi — artikel wajib memuat minimal satu */
  genreTopics: string[]
  /** Aturan 3: artikel wajib punya foto (tanpa foto → review manual) */
  requirePhoto: boolean
  /** Instruksi editor untuk LLM saat menyarankan genre (persona + kriteria).
   *  Format output JSON & daftar genre ditambahkan otomatis oleh kode. */
  llmPrompt: string
  /** true → saran langsung dieksekusi otomatis; false → tombol manual di popup */
  autoExecute: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  publication: 'médium-bercerita',
  checkIntervalMinutes: 15,
  // ⚠️ Sesuaikan dengan endpoint di dashboard penyedia LLM Anda
  llmBaseUrl: 'https://inference-api.nousresearch.com/v1',
  llmApiKey: '',
  llmModel: 'Hermes-4-405B',
  minWords: 300,
  genreTopics: ['cerpen', 'puisi', 'fiksi', 'esai'],
  requirePhoto: true,
  llmPrompt:
    'Kamu editor sebuah publikasi Medium berbahasa Indonesia. ' +
    'Pilih topik genre yang paling menggambarkan isi artikel.',
  autoExecute: false,
}

export type PopupMessage =
  | { type: 'CHECK_NOW' }
  | { type: 'GET_STATE' }
  | { type: 'SAVE_SETTINGS'; settings: Settings }
  | { type: 'EXECUTE_ACTION'; postId: string; action: 'accept' | 'decline' }
  | { type: 'TEST_LLM'; settings: Settings }

export interface PopupState {
  settings: Settings
  submissions: Submission[]
  lastCheckedAt: string | null
  lastError: string | null
  /** true kalau API key LLM sudah diisi */
  llmReady: boolean
}
