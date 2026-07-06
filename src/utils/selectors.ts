/**
 * Selector untuk halaman-halaman Medium yang dipakai extension.
 *
 * Semua selector di file ini sudah diverifikasi dari HTML asli (capture Jul 2026):
 *   - inbox.html        → /médium-bercerita/manage/inbox (tab Submissions)
 *   - submission.html   → /p/<postId>/edit (detail submission, editor klasik)
 *   - decline.html      → /p/<postId>/decline (halaman konfirmasi decline)
 *   - change-topic.html → popover "Change topics" di editor
 *
 * Catatan: class hasil generate Medium (mis. "kz la lb") sengaja TIDAK dipakai
 * karena berubah tiap deploy. Halaman editor memakai markup klasik dengan
 * data-action yang jauh lebih stabil.
 */
export const MEDIUM_SELECTORS = {
  // Halaman inbox publikasi: /<publication>/manage/inbox (tab "Submissions").
  // Hanya untuk MEMBACA daftar (+ topik dari window.__APOLLO_STATE__) —
  // aksi accept/decline dilakukan di halaman editor & halaman /decline.
  submissions: {
    // Tabel daftar submission (kolom: Latest | Editor | Status | aksi)
    container: 'table tbody',

    // Satu baris = satu submission (berisi layout mobile + desktop sekaligus)
    item: 'tr',

    // Judul artikel di dalam baris
    title: 'h2',

    // Nama author: <p> di dalam anchor profil /@username
    author: 'a[href^="/@"] p',

    // Anchor profil author (untuk authorUrl); match pertama = avatar, href sama
    authorLink: 'a[href^="/@"]',

    // Link detail/editor: https://medium.com/p/<postId>/edit?source=editor_inbox...
    draftLink: 'a[href*="/p/"][href*="/edit"]',
  },

  // Halaman detail submission = editor klasik: /p/<postId>/edit
  editor: {
    // Tombol "Approve and publish" di metabar — klik langsung menerima &
    // mem-publish submission TANPA dialog konfirmasi
    acceptButton: 'button[data-action="republish"]',

    // Tombol Decline di metabar — hanya navigasi ke /p/<postId>/decline
    // (alur decline extension langsung membuka URL itu, tombol ini referensi)
    declineButton: 'button[data-action="show-post-decline"]',

    // Tombol ⋯ pembuka popover aksi (berisi item "Change topics")
    actionsPopoverButton: 'button[data-action="show-post-actions-popover"]',

    // Item "Change topics" di dalam popover aksi
    changeTopicsButton: 'button[data-action="show-tags-popover"]',

    // Popover editor topik
    tagsPopover: '.popover--editTagsControl',

    // Token topik terpasang; nama topik ada di attribute data-value
    tagToken: '.js-tagToken',

    // Tombol × penghapus token
    tagTokenRemove: 'button[data-action="remove-token"]',

    // Input topik baru (contenteditable, tokenize dengan Enter)
    tagInput: '.js-tagInput',

    // Simpan / batal
    tagsSave: 'button[data-action="save-tags"]',
    tagsCancel: 'button[data-action="cancel-tags"]',

    // Konten artikel di editor (untuk GET_CONTENT: teks, jumlah kata, gambar)
    articleContent: '.postArticle-content',

    // Judul artikel di dalam konten
    articleTitle: '[data-testid="editorTitleParagraph"]',
  },

  // Halaman konfirmasi decline: /p/<postId>/decline
  // Berisi "Decline submission?" + tombol Cancel (type=button) & Confirm
  // (type=submit). TIDAK ada kolom alasan decline di UI Medium.
  declinePage: {
    confirmButton: 'form button[type="submit"]',
    cancelButton: 'form button[type="button"]',
  },

  // Halaman draft preview
  draft: {
    // ⚠️ TODO: verifikasi dari halaman draft asli (belum dipakai)
    content: 'article',
    title: 'h1',
    meta: '[data-testid="storyMeta"]',
  },
} as const
