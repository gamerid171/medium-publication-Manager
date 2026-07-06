import './style.css'
import type { PopupMessage, PopupState, Settings, Submission } from '../utils/types'

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Elemen #${id} tidak ditemukan`)
  return el as T
}

function send<T>(message: PopupMessage): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>
}

function showError(err: unknown): void {
  const errorEl = $('error')
  errorEl.classList.remove('hidden')
  errorEl.textContent = String(err)
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

const BADGE = {
  accept: { text: '✓ layak terbit', cls: 'bg-green-100 text-green-800' },
  decline: { text: '✗ tolak', cls: 'bg-red-100 text-red-700' },
  review: { text: '? review manual', cls: 'bg-amber-100 text-amber-800' },
} as const

function actionButton(
  label: string,
  cls: string,
  postId: string,
  action: 'accept' | 'decline',
  confirmText: string,
): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.className = `text-xs rounded-md px-2 py-1 font-medium disabled:opacity-50 ${cls}`
  btn.textContent = label
  btn.addEventListener('click', () => {
    if (!window.confirm(confirmText)) return
    btn.disabled = true
    btn.textContent = '⏳'
    send<PopupState>({ type: 'EXECUTE_ACTION', postId, action })
      .then(renderState)
      .catch((err) => {
        showError(err)
        btn.disabled = false
        btn.textContent = label
      })
  })
  return btn
}

function renderSubmission(submission: Submission): HTMLElement {
  const card = document.createElement('div')
  card.className = 'bg-white rounded-lg border border-gray-200 p-2 space-y-1'

  // Baris atas: info + tombol preview
  const top = document.createElement('div')
  top.className = 'flex items-start gap-2'

  const info = document.createElement('div')
  info.className = 'flex-1 min-w-0'

  const title = document.createElement('div')
  title.className = 'font-medium truncate'
  title.textContent = submission.title
  title.title = submission.title

  const author = document.createElement('div')
  author.className = 'text-xs text-gray-500 truncate'
  author.textContent = submission.author ? `by ${submission.author}` : ''

  const topics = document.createElement('div')
  if (submission.topics && submission.topics.length > 0) {
    topics.className = 'text-xs text-gray-400 truncate'
    topics.textContent = submission.topics.join(' · ')
    topics.title = submission.topics.join(', ')
  } else {
    topics.className = 'text-xs text-amber-600'
    topics.textContent = '⚠ belum ada topik'
  }

  info.append(title, author, topics)

  const preview = document.createElement('button')
  preview.className = 'shrink-0 hover:bg-gray-100 rounded-md px-1.5 py-0.5'
  preview.textContent = '👁'
  preview.title = 'Buka draft di tab baru'
  preview.disabled = !submission.draftUrl
  preview.addEventListener('click', () => {
    void chrome.tabs.create({ url: submission.draftUrl })
  })

  top.append(info, preview)
  card.append(top)

  // Baris review: badge + alasan + saran topik + tombol aksi
  const review = submission.review
  if (review) {
    const badgeRow = document.createElement('div')
    badgeRow.className = 'flex items-center gap-2 flex-wrap'

    const badge = document.createElement('span')
    const style = BADGE[review.recommendation]
    badge.className = `text-xs rounded px-1.5 py-0.5 font-medium ${style.cls}`
    badge.textContent = style.text
    badgeRow.append(badge)

    badgeRow.append(
      actionButton(
        '✓ Terima',
        'bg-green-700 hover:bg-green-800 text-white',
        submission.id,
        'accept',
        `Terima & publish "${submission.title}"?` +
          (review.suggestedTopics?.length
            ? `\nTopik akan di-set: ${review.suggestedTopics.join(', ')}`
            : ''),
      ),
      actionButton(
        '✗ Tolak',
        'bg-red-600 hover:bg-red-700 text-white',
        submission.id,
        'decline',
        `Tolak submission "${submission.title}"?`,
      ),
    )
    card.append(badgeRow)

    const reasons = document.createElement('div')
    reasons.className = 'text-xs text-gray-500'
    reasons.textContent = review.reasons.join(' · ')
    reasons.title = review.reasons.join('\n')
    card.append(reasons)

    if (review.suggestedTopics && review.suggestedTopics.length > 0) {
      const suggested = document.createElement('div')
      suggested.className = 'text-xs text-blue-700'
      suggested.textContent = `saran topik: ${review.suggestedTopics.join(', ')}`
      card.append(suggested)
    }
  }

  return card
}

function renderState(state: PopupState): void {
  const statusEl = $('status')
  if (state.llmReady) {
    statusEl.textContent = '✅ siap'
    statusEl.className = 'font-medium text-green-700'
  } else {
    statusEl.textContent = '⚠ API key belum diisi'
    statusEl.className = 'font-medium text-amber-600'
  }

  $('publication').textContent = state.settings.publication || '—'
  $('pending').textContent = `${state.submissions.length} submissions`

  $('last-checked').textContent = state.lastCheckedAt
    ? `Terakhir dicek: ${new Date(state.lastCheckedAt).toLocaleString('id-ID')}`
    : 'Belum pernah dicek'

  const errorEl = $('error')
  errorEl.classList.toggle('hidden', !state.lastError)
  errorEl.textContent = state.lastError ?? ''

  const list = $('list')
  list.replaceChildren()
  if (state.submissions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'text-center text-gray-400 py-3'
    empty.textContent = 'Tidak ada submission pending'
    list.append(empty)
  } else {
    for (const submission of state.submissions) list.append(renderSubmission(submission))
  }

  const settingsInputs = readSettingsForm()
  if (!settingsDirty(settingsInputs, state.settings)) fillSettingsForm(state.settings)

  $('foot-autoexec').textContent = `Auto-execute: ${state.settings.autoExecute ? 'ON' : 'OFF'}`
  $('foot-interval').textContent = `Interval: ${state.settings.checkIntervalMinutes} menit`
}

// ---------------------------------------------------------------------------
// Settings form
// ---------------------------------------------------------------------------

function fillSettingsForm(settings: Settings): void {
  $<HTMLInputElement>('set-publication').value = settings.publication
  $<HTMLInputElement>('set-interval').value = String(settings.checkIntervalMinutes)
  $<HTMLInputElement>('set-llm-url').value = settings.llmBaseUrl
  $<HTMLInputElement>('set-llm-key').value = settings.llmApiKey
  $<HTMLInputElement>('set-llm-model').value = settings.llmModel
  $<HTMLInputElement>('set-minwords').value = String(settings.minWords)
  $<HTMLInputElement>('set-genres').value = settings.genreTopics.join(', ')
  $<HTMLInputElement>('set-requirephoto').checked = settings.requirePhoto
  $<HTMLTextAreaElement>('set-prompt').value = settings.llmPrompt
  $<HTMLInputElement>('set-autoexec').checked = settings.autoExecute
}

function readSettingsForm(): Settings {
  return {
    publication: $<HTMLInputElement>('set-publication').value.trim(),
    checkIntervalMinutes: Math.max(1, Number($<HTMLInputElement>('set-interval').value) || 15),
    llmBaseUrl: $<HTMLInputElement>('set-llm-url').value.trim().replace(/\/+$/, ''),
    llmApiKey: $<HTMLInputElement>('set-llm-key').value.trim(),
    llmModel: $<HTMLInputElement>('set-llm-model').value.trim(),
    minWords: Math.max(0, Number($<HTMLInputElement>('set-minwords').value) || 0),
    genreTopics: $<HTMLInputElement>('set-genres')
      .value.split(/[,\n]/)
      .map((t) => t.trim())
      .filter(Boolean),
    requirePhoto: $<HTMLInputElement>('set-requirephoto').checked,
    llmPrompt: $<HTMLTextAreaElement>('set-prompt').value.trim(),
    autoExecute: $<HTMLInputElement>('set-autoexec').checked,
  }
}

function settingsDirty(form: Settings, saved: Settings): boolean {
  const settingsOpen = !$('settings').classList.contains('hidden')
  return settingsOpen && JSON.stringify(form) !== JSON.stringify(saved)
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

$('toggle-settings').addEventListener('click', () => {
  $('settings').classList.toggle('hidden')
})

$('check-now').addEventListener('click', () => {
  const btn = $<HTMLButtonElement>('check-now')
  btn.disabled = true
  btn.textContent = '⏳ Checking…'
  send<PopupState>({ type: 'CHECK_NOW' })
    .then(renderState)
    .catch(showError)
    .finally(() => {
      btn.disabled = false
      btn.textContent = '🔄 Check Now'
    })
})

$('test-llm').addEventListener('click', () => {
  const btn = $<HTMLButtonElement>('test-llm')
  const result = $('llm-test-result')
  btn.disabled = true
  result.className = 'text-xs flex-1 text-gray-500'
  result.textContent = 'menghubungi LLM…'
  // Pakai isian form terkini, tidak perlu disimpan dulu
  send<{ ok: boolean; message: string }>({ type: 'TEST_LLM', settings: readSettingsForm() })
    .then((res) => {
      result.className = `text-xs flex-1 ${res.ok ? 'text-green-700' : 'text-red-600'}`
      result.textContent = res.message
    })
    .catch((err) => {
      result.className = 'text-xs flex-1 text-red-600'
      result.textContent = String(err)
    })
    .finally(() => {
      btn.disabled = false
    })
})

$('save-settings').addEventListener('click', () => {
  send<PopupState>({ type: 'SAVE_SETTINGS', settings: readSettingsForm() })
    .then((state) => {
      renderState(state)
      $('settings').classList.add('hidden')
    })
    .catch(showError)
})

// Load awal
send<PopupState>({ type: 'GET_STATE' })
  .then((state) => {
    fillSettingsForm(state.settings)
    renderState(state)
  })
  .catch(showError)
