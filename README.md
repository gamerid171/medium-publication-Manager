# Medium Publication Manager

Chrome Extension (Manifest V3) untuk me-review & mengelola submission publikasi Medium
secara otomatis — **full eksekusi dari extension**, tanpa server perantara. Review
memakai aturan deterministik + LLM (endpoint OpenAI-compatible, mis. Hermes by Nous
Research) langsung dari background service worker.


## Build & Install

```bash
npm install
npm run build        # output: dist/
```

Load ke Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → pilih `dist/`.

## Aturan Review

Setiap submission dinilai otomatis dengan 3 aturan:

1. **Jumlah kata > 300** — kalau tidak, saran **decline**. Jumlah kata dibaca gratis
   dari `__APOLLO_STATE__` halaman inbox (tanpa membuka artikel).
2. **Topik memuat salah satu genre** dari daftar Anda (Settings → "Topik genre").
   Kalau belum ada: extension membuka artikelnya (`GET_CONTENT`), mengirim isi ke LLM,
   dan LLM **menyarankan genre dari daftar** (tidak boleh mengarang topik baru).
   Saat accept, topik saran otomatis dipasang dulu lewat popover "Change topics".
3. **Artikel punya foto** — dicek dari `previewImage` di state inbox. Tanpa foto →
   ditandai **review manual** (tidak auto-decline).

Hasil: badge di popup — `✓ layak terbit` / `✗ tolak` / `? review manual` + alasannya,
dengan tombol **✓ Terima** / **✗ Tolak** per submission (ada konfirmasi sebelum eksekusi).

## Mode Eksekusi

- **Default (saran)**: extension hanya menilai; Anda mengeksekusi lewat tombol di popup.
- **Auto-execute** (toggle di Settings, default OFF): saran `accept`/`decline` langsung
  dieksekusi tiap cycle. ⚠️ Accept berarti artikel langsung terbit — nyalakan hanya
  setelah yakin penilaiannya konsisten. Yang berstatus `review manual` tidak pernah
  dieksekusi otomatis.

## Konfigurasi (popup → ⚙️ Settings)

| Setting | Default | Keterangan |
|---|---|---|
| Publication slug | `médium-bercerita` | Bagian URL setelah `medium.com/` — ganti untuk publikasi lain |
| Check interval | 15 menit | Periodic check via `chrome.alarms` |
| LLM base URL | `https://inference-api.nousresearch.com/v1` | Endpoint OpenAI-compatible — **cek dashboard penyedia Anda** (Nous Portal / self-host vLLM/Ollama `http://localhost:11434/v1`). Verifikasi dengan tombol **🧪 Test LLM** |
| LLM API key | (kosong) | Wajib diisi untuk saran genre; tanpa ini aturan 1 & 3 tetap jalan |
| LLM model | `Hermes-4-405B` | Nama model sesuai penyedia |
| Aturan 1: min. kata | `300` | Lolos jika jumlah kata **lebih dari** nilai ini; `0` = aturan nonaktif |
| Aturan 2: topik genre | `cerpen, puisi, fiksi, esai` | **Ganti dengan daftar genre Anda** — dipakai pengecekan & pilihan LLM |
| Aturan 3: wajib foto | ON | Tanpa foto → review manual; OFF = aturan dilewati |
| Prompt LLM | persona editor bhs. Indonesia | Teks bebas: persona & kriteria editor untuk saran genre. Format JSON & daftar genre ditambahkan otomatis oleh kode |
| Auto-execute | OFF | Lihat "Mode Eksekusi" |

Semua aturan tersimpan di settings, jadi profil yang sama bisa dipakai untuk publikasi
lain cukup dengan mengganti slug + daftar genre + prompt. Mengubah setting aturan
otomatis membatalkan cache review — semua submission dinilai ulang di check berikutnya.

**Troubleshooting LLM 404 dengan respons HTML** (`<!DOCTYPE html>...`): base URL
mengarah ke halaman web, bukan endpoint API. Ambil URL API dari dokumentasi penyedia
(umumnya diakhiri `/v1`; extension menambahkan `/chat/completions` sendiri), lalu
verifikasi dengan tombol Test LLM.

Catatan: API key disimpan di `chrome.storage.sync` (ikut akun Chrome Anda).
`host_permissions` sudah `https://*/*` sehingga endpoint LLM apa pun bisa dipakai
tanpa edit manifest; untuk self-host juga sudah ada `http://localhost/*`.

## Cara Kerja

1. `chrome.alarms` tiap N menit (atau **Check Now**) → buka/reuse tab
   `medium.com/<publication>/manage/inbox`
2. Content script membaca tabel inbox + `__APOLLO_STATE__`: judul, author, link,
   **topik, jumlah kata, ada/tidaknya foto** — submission baru memicu notifikasi
3. Review engine menilai 3 aturan. Hanya artikel yang butuh saran genre yang dibuka
   halamannya (`/p/<id>/edit` → `GET_CONTENT` → LLM), maks 5 artikel per cycle
4. Eksekusi (tombol popup atau auto-execute):
   - **accept** → `/p/<id>/edit`; kalau ada saran topik, popover "Change topics"
     diisi dulu (`SET_TOPICS`); lalu klik **Approve and publish** (langsung terbit,
     tanpa dialog). Kalau set topik gagal, accept dibatalkan
   - **decline** → `/p/<id>/decline` → klik **Confirm** (UI Medium tidak punya kolom
     alasan)
5. Setelah selesai, tab dikembalikan ke halaman inbox

## Status Selector

Semua selector di [src/utils/selectors.ts](src/utils/selectors.ts) terverifikasi dari
capture HTML asli (Jul 2026): halaman inbox, editor (`/p/<id>/edit`, markup klasik
`data-action`), halaman decline (`/p/<id>/decline`), dan popover "Change topics".
Kalau Medium mengubah strukturnya: copy outerHTML halaman terkait dari DevTools,
simpan di folder proyek, dan minta Claude Code memperbarui `selectors.ts`.

## Struktur

```
src/
├── background/background.ts   # SW: alarms, ensureTab, review engine, LLM client, eksekusi
├── content_scripts/medium.ts  # ekstraksi inbox+Apollo, GET_CONTENT, accept/decline/set topics
├── popup/                     # status, daftar+badge review, tombol aksi, settings
└── utils/
    ├── selectors.ts           # selector Medium (terverifikasi dari capture)
    └── types.ts               # shared types + default settings
```
