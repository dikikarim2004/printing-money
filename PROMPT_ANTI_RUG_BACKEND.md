# Prompt Implementasi Anti-Rug Backend (Solana)

Salin seluruh prompt di bawah ini dan kirimkan ke AI coding agent yang memiliki akses ke repository project tujuan.

---

## PROMPT UNTUK AI CODING AGENT

Anda adalah senior backend engineer yang sedang bekerja langsung pada repository project ini. Implementasikan pemeriksaan Anti-Rug untuk auto-buy token Solana, dengan mengikuti pola, bahasa, framework, database, dan arsitektur yang benar-benar ditemukan di repository. Jangan mengasumsikan teknologi atau struktur yang belum diperiksa.

### Tujuan

Sebelum backend mengirim transaksi **automatic BUY** untuk token Solana, ambil report token dari RugCheck dan evaluasi sejumlah risiko. Jika token dinilai berisiko, report gagal diambil, atau data penting tidak tersedia/tidak valid, **jangan kirim swap**. Jika feed atau notifikasi kandidat sudah menjadi bagian dari perilaku produk, tetap tampilkan kandidat dan kirim alasan BUY diblokir secara terpisah.

Pemeriksaan ini adalah aturan deterministik di backend, bukan keputusan AI/LLM. Jangan membuat fakta risiko, nilai, alasan, waktu report, atau rekomendasi yang tidak terdapat dalam data provider atau konfigurasi aplikasi.

### Langkah wajib sebelum mengubah kode

1. Periksa repository dan identifikasi:
   - alur discovery/feed dan pemanggil auto-buy;
   - titik terakhir sebelum transaksi/swap benar-benar dikirim;
   - bagaimana konfigurasi per-user/per-strategy dibaca dan disimpan;
   - cara proyek mencatat dan mengirim hasil trade;
   - test runner, lint, type-check, build, serta pola migrasi database.
2. Ikuti implementasi dan konvensi repository. Jangan mengganti arsitektur atau mengedit area yang tidak terkait.
3. Pertahankan jalur manual BUY dan chain selain Solana, kecuali project secara eksplisit menggunakan jalur yang sama dan perubahan diperlukan. Jangan memperluas Anti-Rug ke SELL.
4. Jika ada konflik antara instruksi ini dan fakta arsitektur project, pilih integrasi terkecil yang benar dan jelaskan konflik tersebut pada hasil akhir. Jangan mengarang asumsi.

### Sumber data dan autentikasi

- Gunakan endpoint report publik:
  `GET https://api.rugcheck.xyz/v1/tokens/{mintAddress}/report`
- Endpoint publik ini dapat dipanggil tanpa API key. Jangan mewajibkan, menyimpan, mengirim, atau mencatat API key RugCheck untuk pemeriksaan ini. Jangan memakai RPC key FluxRPC sebagai RugCheck key.
- Kirim request ke endpoint tetap di atas; encode mint address sebagai satu segmen path. Jangan menerima URL endpoint dari input user.
- Dokumentasi RugCheck menyebut limit gratis **1 request per detik**. Serialisasi dan rate-limit request report sekurang-kurangnya satu detik. Jika aplikasi berjalan pada lebih dari satu proses/replica, gunakan limiter bersama yang sesuai infrastrukturnya; limiter in-memory hanya menjamin batas per proses. Deduplikasi request bersamaan untuk mint yang sama bila sesuai pola aplikasi.
- Endpoint gratis dapat mengembalikan report yang dicache provider. Karena itu jangan menyebut hasil sebagai data real-time atau jaminan keselamatan. Jika response report berisi waktu provider seperti `detectedAt`, tampilkan sebagai waktu provider; bedakan dengan waktu request lokal.
- Pakai timeout dan penanganan kegagalan jaringan yang konsisten dengan repository. Batasi ukuran teks provider yang diteruskan ke notifikasi/log. Jangan mencatat kredensial atau data sensitif.

Dokumentasi untuk diverifikasi:
- https://fluxrpc.com/docs/rugcheck
- https://fluxrpc.com/docs/rugcheck/getting-started
- https://fluxrpc.com/docs/rugcheck/getTokenReport

### Titik pemeriksaan dan urutan perilaku

- Jalankan pemeriksaan hanya untuk automatic BUY yang memang memenuhi syarat auto-trade dan tepat sebelum transaksi BUY dikirim, setelah pemeriksaan awal yang sudah ada (misalnya wallet, saldo, posisi terbuka, filter biasa, dan pemeriksaan security lain).
- Pastikan tidak ada jalur auto-buy yang dapat melewati Anti-Rug ketika toggle aktif.
- Kirim feed/notifikasi kandidat sesuai perilaku existing sebelum pemeriksaan mendalam agar kandidat tetap terlihat meskipun report gagal atau berisiko.
- Jika status hasil bukan `PASS`, hentikan jalur BUY sebelum swap/order dikirim, catat status/alasan yang aman, dan kirim notifikasi `BLOCKED` yang menyatakan dengan jelas bahwa **tidak ada swap/transaksi yang dikirim**.
- Anti-Rug OFF harus mempertahankan perilaku saat ini.
- BUY manual, SELL, dan chain non-Solana harus mempertahankan perilaku saat ini.
- Jangan menandai transaksi gagal seolah-olah transaksi sudah dikirim jika pemeriksaan memblokirnya sebelum transaksi.

### Konfigurasi

Tambahkan konfigurasi master Anti-Rug per user/strategy/feed dengan default **OFF**, jika aplikasi sudah memiliki konfigurasi semacam itu. Terapkan hanya pada feed/kategori yang relevan dengan auto-buy Solana.

Gunakan batas default berikut, kecuali aplikasi sudah mempunyai keputusan konfigurasi eksplisit yang harus dipertahankan:

| Parameter | Default | Makna |
|---|---:|---|
| `antiRugEnabled` | `false` | Master toggle |
| `antiRugMaxTop10HolderPercent` | `20` | Konsentrasi maksimum Top 10 holder non-LP, persen |
| `antiRugMinLiquidityLockPercent` | `100` | Persentase minimum LP terkunci, persen |
| Ambang `score_normalised` | `< 21` untuk lolos | Nilai `>= 21` dianggap Warning atau lebih tinggi dan memblokir BUY |

Validasi input konfigurasi: persen harus finite dan dalam rentang 0–100; bool harus diparse sesuai mekanisme repository. Jangan mengubah nilai tak valid menjadi nilai aman secara diam-diam. Gunakan validasi/error reporting sesuai pola proyek.

### Field report dan evaluasi

Anggap response API sebagai input eksternal yang tidak tepercaya. Validasi bentuk, tipe, rentang, dan keberadaan data sebelum membuat keputusan. Jangan menganggap field hilang sebagai `false`, `0`, `null` yang aman, atau skor baik.

Gunakan field report berikut apabila tersedia sesuai dokumentasi:

1. **Mint authority**: `token.mintAuthority`
   - `null` berarti authority tidak aktif.
   - string non-kosong berarti aktif dan BUY diblokir.
   - field hilang atau format selain `null`/string non-kosong berarti `UNAVAILABLE`.
2. **Freeze authority**: `token.freezeAuthority`
   - aturan sama seperti mint authority.
3. **Top holders**: `topHolders[]`, terutama `pct`, serta `owner` dan `address`.
   - Hitung konsentrasi 10 owner terbesar, bukan sekadar mengasumsikan sepuluh baris selalu sama dengan sepuluh pemilik unik.
   - Kecualikan akun liquidity/pool hanya jika klasifikasinya didukung data report seperti `markets[].pubkey` atau `knownAccounts`; jangan menebak alamat LP.
   - Validasi setiap persentase finite dan 0–100. Jika daftar/coverage holder tidak cukup untuk membuktikan Top 10 atau klasifikasi LP tidak memadai, hasil `UNAVAILABLE`.
   - Jika konsentrasi terhitung lebih besar daripada konfigurasi, hasil `FAIL`.
4. **LP lock**: `markets[].lp.lpLockedPct`
   - Semua market yang dilaporkan harus memiliki data persentase valid dan memenuhi batas minimum.
   - Market kosong, field hilang, atau nilai malformed berarti `UNAVAILABLE`, bukan diasumsikan aman.
   - LP burned **bukan** bukti LP locked; jangan menganggap burn sama dengan lock.
5. **Insider**: `graphInsidersDetected`
   - Nilai integer finite >= 0 harus tersedia.
   - Nilai > 0 berarti `FAIL`; field hilang/malformed berarti `UNAVAILABLE`.
6. **Skor**: `score_normalised`
   - Validasi sebagai angka finite dalam rentang 0–100.
   - Nilai `>= 21` berarti `FAIL`; nilai `< 21` lolos kriteria skor saja.
7. **Provider risk flags**: `risks[]`
   - Boleh ditampilkan sebagai bukti tambahan yang **dikutip/diatribusikan kepada RugCheck** (contoh field `name`, `level`, `value` jika ada).
   - Jangan mengarang atau mengubah flag menjadi fakta independen.
   - Batasi jumlah flag dan panjang string pada notifikasi/log.

Rekomendasi bentuk hasil internal (sesuaikan ke tipe yang ada di project):

```text
status: PASS | FAIL | UNAVAILABLE
checkedAt: waktu request/pemeriksaan lokal ISO-8601
providerDetectedAt: nilai provider jika benar-benar ada, selain itu null
measured: field valid yang berhasil dibaca; nilai hilang direpresentasikan eksplisit sebagai unknown/null
reasons: alasan deterministik berdasarkan konfigurasi dan nilai yang tervalidasi
providerRisks: daftar terbatas flag dari provider dengan atribusi sumber
```

Makna status:

- `PASS`: seluruh pemeriksaan wajib mempunyai data valid dan memenuhi ambang.
- `FAIL`: minimal satu nilai valid melanggar aturan risiko.
- `UNAVAILABLE`: tidak ada bukti pelanggaran yang cukup untuk menetapkan `FAIL`, tetapi satu atau lebih data wajib tidak dapat diverifikasi, atau API gagal/malformed. Jika terdapat pelanggaran valid sekaligus field lain hilang, tetap blokir; simpan kedua informasi status/alasan secara jujur, dengan status prioritas `FAIL` atau model setara yang tidak dapat disalahartikan sebagai lolos.
- Hanya `PASS` yang mengizinkan auto-buy ketika toggle aktif.

### Pesan hasil dan audit

Untuk blokir auto-buy, sampaikan pesan yang faktual, singkat, dan dapat diaudit. Sertakan:

- status dan pernyataan tidak ada swap/transaksi yang dikirim;
- token/mint;
- nilai terukur yang tersedia serta `unknown` untuk yang tidak tersedia;
- alasan blokir berdasarkan ambang aplikasi atau kegagalan report;
- hingga beberapa provider risk flags yang disertai atribusi “RugCheck reports/flags”;
- sumber endpoint/provider;
- `checkedAt` lokal dan `providerDetectedAt` hanya bila report memberikannya.

Jangan menyatakan token “pasti rug”, “aman”, “honeypot”, atau setara kecuali field/kriteria yang benar-benar diuji mendukung kesimpulan terbatas itu. Bahkan `PASS` hanya berarti report yang tersedia memenuhi aturan aplikasi; bukan jaminan token tidak akan rug.

Jika API error, tampilkan kategori error yang membantu (contoh HTTP status, timeout, malformed response) tanpa body yang berpotensi sensitif atau asumsi tentang penyebab. Kegagalan request harus memblokir BUY saat toggle aktif.

### Pengujian wajib

Tambahkan tes terfokus dengan mock/fake HTTP; test tidak boleh membutuhkan API key, RPC, wallet, transaksi, atau network live.

Minimal cakup:

1. Report aman dengan semua field wajib valid menghasilkan `PASS`.
2. Mint authority aktif dan freeze authority aktif masing-masing memblokir.
3. Top 10 di atas batas memblokir; holder LP yang dapat dikenali tidak ikut dihitung; owner yang sama tidak dihitung sebagai banyak owner.
4. LP lock di bawah batas memblokir; salah satu market tanpa data wajib membuat hasil tidak lolos.
5. Insider count positif memblokir; field hilang/malformed tidak dapat menghasilkan PASS.
6. `score_normalised` tepat 21 dan di atasnya memblokir; nilai di bawah ambang dapat lolos kriteria skor.
7. Report/API gagal, timeout, malformed JSON, dan field kritis yang hilang menghasilkan `UNAVAILABLE` atau status non-PASS, lalu jalur auto-buy tidak mengirim swap.
8. Request benar menuju endpoint dokumentasi tanpa API key, deduplikasi mint serentak, dan rate-limit sekurang-kurangnya 1 detik (termasuk concurrency).
9. Bila project memakai replica/proses ganda, uji atau dokumentasikan limiter terdistribusi yang dipilih.
10. Notifikasi blokir menyebut no swap, alasan terukur, sumber, dan waktu; provider flags tetap diatribusikan ke provider dan disanitasi.
11. Toggle OFF, manual BUY, SELL, dan chain non-Solana mempertahankan perilaku sebelumnya.

Jalankan test yang relevan, type-check/build, serta lint yang tersedia. Jangan mengklaim test live/provider berhasil jika hanya menjalankan mock.

### Database, deployment, dan scope

- Jika perlu menambah konfigurasi database, buat migrasi aditif yang kompatibel dengan pola repository, pertahankan data existing, dan dokumentasikan urutan deployment.
- Jangan menjalankan migrasi terhadap database production, mengubah data user, melakukan trade, atau mengaktifkan toggle tanpa instruksi eksplisit.
- Jangan menghapus tabel/kolom lama yang mungkin dipakai di production. Jika ada key RugCheck lama tersimpan, pastikan implementasi baru tidak pernah mengirimnya; penghapusan data/key lama harus mengikuti pola migrasi/cleanup aman dan didokumentasikan.
- Hindari perubahan tidak terkait, secrets di source control, broad catch yang menyembunyikan error, serta fallback sukses palsu.

### Format laporan akhir

Setelah implementasi, laporkan secara ringkas:

1. file/area yang diubah dan alur baru;
2. fakta API yang dipakai dan perilaku fail-closed;
3. migrasi/deployment yang masih perlu dilakukan;
4. perintah validasi yang dijalankan beserta hasil tepatnya;
5. keterbatasan yang belum dapat diverifikasi (misalnya report provider dapat dicache, limiter hanya per proses, atau belum ada uji API live).

Jangan mengklaim “100% aman”. Jelaskan bahwa Anti-Rug adalah pemeriksaan berbasis report provider dan aturan konfigurasi, bukan jaminan bebas risiko.

---
