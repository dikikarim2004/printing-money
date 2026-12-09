# Prompt untuk Claude AI: rekomendasi konfigurasi feed token

Salin seluruh prompt di bawah ini ke Claude. Lampirkan nilai konfigurasi feed yang benar-benar sedang aktif dari bot (misalnya hasil menu **Feed Config** Telegram) dan data screening/log yang aman untuk dibagikan jika tersedia. Jangan lampirkan `.env`, API key, token bot, private key, seed phrase, `DATABASE_URL`, atau rahasia lainnya.

---

## Prompt

Saya mengelola bot Telegram trading token di Solana. Tolong bantu menganalisis dan merekomendasikan konfigurasi **feed token Completed dan Unbounded** yang realistis untuk:

1. Mendapatkan jumlah signal/feed yang cukup agar token tidak terlalu sulit ditemukan.
2. Mengurangi paparan terhadap token rug, honeypot, manipulasi, atau risiko konsentrasi holder.
3. Memilih kandidat yang mungkin memiliki momentum, tanpa menjanjikan profit atau menyatakan bahwa filter dapat memastikan harga akan naik.
4. Menyesuaikan ukuran transaksi dengan saldo wallet. Untuk skenario yang diminta, anggap saldo wallet **0.06 SOL**. Ini adalah saldo skenario untuk analisis, bukan bukti saldo live. Jangan menyarankan memakai seluruh saldo untuk satu posisi: pertimbangkan biaya jaringan, account/rent, biaya swap, likuiditas, slippage, dan dana cadangan.

### Arti istilah feed

- **Completed**: token Solana yang telah mencapai 100% bonding-curve completion dan ditemukan oleh GMGN. Discovery GMGN tidak membatasi hasil ke satu launchpad; cakupan bergantung pada data yang tersedia dari GMGN. Ini berbeda dari token yang baru mendekati completion. Harga setelah completion tetap dapat turun tajam.
- **Unbounded**: nama tahap/feed di aplikasi untuk token Solana yang bonding curve-nya **belum** mencapai completion. Kandidat GMGN dapat baru dibuat (`new_creation`) atau mendekati completion (`near_completion`). StonkFun juga dipindai melalui endpoint publik terpisah; status `new` dan `aboutToGraduate` dari sumber tersebut masuk sebagai kandidat Unbounded. Istilah ini bukan jaminan bahwa token belum pernah turun harga, bukan status keamanan, dan bukan jaminan akan segera lulus bonding curve.
- **Feed chain dan launchpad**: Feed Config memilih chain `SOLANA`, bukan launchpad. Untuk discovery GMGN, aplikasi tidak mengirim pembatas `--launchpad-platform`, sehingga GMGN dapat mengembalikan launchpad Solana yang tersedia pada hasilnya. StonkFun adalah sumber tambahan melalui endpoint terpisah. Filter Completed dan Unbounded per-user tetap berlaku untuk kandidat pada feed masing-masing; jangan menyamakan chain dengan launchpad atau mengklaim sebuah launchpad terdeteksi bila data sumber tidak menyebutkannya.
- **Market cap (mcap)**: nilai market cap USD yang dilaporkan GMGN saat token ditemukan/disaring; ini snapshot, bukan harga eksekusi atau jaminan nilai yang bisa direalisasikan.
- **X mentions**: jumlah mention X/Twitter yang dipakai aplikasi. Jumlah mention yang tinggi dapat menunjukkan perhatian, tetapi juga bisa berupa promosi atau spam.
- **Bundler rate**: proporsi supply/aktivitas yang ditandai GMGN sebagai bundler. Batas maksimum yang lebih rendah lebih ketat; angka konfigurasi berupa rasio 0–1 (contoh 0.20 = 20%).
- **Rug ratio**: indikator risiko GMGN, bukan probabilitas pasti rug pull. Batas maksimum yang lebih rendah lebih ketat; rasio 0–1.
- **Holder count**: jumlah holder yang dilaporkan GMGN. Jumlah besar tidak otomatis berarti distribusi sehat; periksa pula konsentrasi holder/top holders jika datanya tersedia.
- **Volume 24 jam**: volume USD yang dilaporkan GMGN untuk 24 jam terakhir; volume tinggi pun dapat berasal dari wash trading atau aktivitas sesaat.
- **Token age**: umur sejak token dibuat, dalam jam. Untuk Completed, ada juga **bonding age**: waktu sejak bonding curve selesai, dalam jam.
- **Bonding-curve progress**: progres bonding curve Unbounded dalam persen, 0–100. Progres tinggi bukan sinyal profit dengan sendirinya; dapat berarti kesempatan masuk lebih sempit dan risiko perubahan cepat.

### Variabel per-user yang dapat diatur di Feed Config

Angka di kolom “default skema aplikasi” adalah default yang tercantum di kode/schema, **bukan konfirmasi nilai yang sedang aktif untuk user**. Gunakan nilai live yang saya lampirkan jika tersedia. Jangan menganggap default sebagai konfigurasi aktual.

#### Completed

| Nama variabel | Arti / unit | Default skema aplikasi |
|---|---|---:|
| `completedTypes` | Kategori GMGN yang dipantau; default `completed` | `completed` |
| `completedLimit` | Batas jumlah kandidat untuk discovery, bukan jumlah token yang pasti lolos filter | `80` |
| `completedMaxBundlerRate` | Maksimum bundler rate, rasio 0–1 | `0.2` |
| `completedMaxBondingAgeHours` | Maksimum jam sejak bonding curve selesai | `24` |
| `completedMinTokenAgeHours` | Minimum umur token sejak dibuat, jam | `0` |
| `completedMaxTokenAgeHours` | Maksimum umur token sejak dibuat, jam | `1` |
| `completedMinXMentions` | Minimum X mentions | `1` |
| `completedMaxXMentions` | Maksimum X mentions; batas inklusif | `2147483647` |
| `completedMinMarketCap` | Minimum mcap USD; `0` menonaktifkan minimum | `0` |
| `completedMaxMarketCap` | Maksimum mcap USD; `0` menonaktifkan maksimum | `0` |
| `completedMinVolume24h` | Minimum volume trading 24 jam dalam USD; `0` menonaktifkan minimum | `0` |
| `completedMinHolderCount` | Minimum holder count dari GMGN; nilai positif menolak kandidat bila data holder tidak tersedia | `0` |

#### Anti-Rug (berlaku untuk Completed dan Unbounded)

| Nama variabel | Arti / unit | Default skema aplikasi |
|---|---|---:|
| `antiRugEnabled` | Master toggle; saat `false`, semua pemeriksaan Anti-Rug tidak aktif | `false` |
| `antiRugMaxTop10HolderPercent` | Konsentrasi maksimum Top 10 wallet pemegang non-LP, persen inklusif | `20` |
| `antiRugMinLiquidityLockPercent` | LP lock minimum dari `markets[].lp.lpLockedPct`; nilai LP burned tidak dianggap terbukti | `100` |

Pemeriksaan hanya dijalankan saat auto-buy akan dieksekusi. Saat aktif, authority mint dan freeze harus nonaktif, konsentrasi Top 10 dan lock LP harus memenuhi batas user, `graphInsidersDetected` harus nol, serta `score_normalised` harus <21 (Good menurut dokumentasi). Pemeriksaan memakai endpoint report publik RugCheck tanpa API key; semua request dijarakkan minimal satu detik secara global dalam proses. Kandidat berisiko atau report tidak tersedia/tidak lengkap tetap muncul pada feed, tetapi auto-buy diblokir. Pesan Telegram mencantumkan sumber RugCheck, waktu pemeriksaan, nilai yang diukur, dan hingga tiga flag risiko yang dilaporkan provider; bot tidak membuat diagnosis tekstual sendiri. API key RugCheck lama yang tersimpan diabaikan dan dapat dihapus dari menu Anti-Rug. Pembelian manual tidak memakai pemeriksaan ini. Dokumentasi: https://fluxrpc.com/docs/rugcheck/getTokenReport dan https://fluxrpc.com/docs/rugcheck/getting-started. Report gratis dapat disajikan dari cache; status lolos bukan jaminan keamanan.

#### Unbounded

| Nama variabel | Arti / unit | Default skema aplikasi |
|---|---|---:|
| `unboundedTypes` | Kategori GMGN; biasanya `new_creation,near_completion` | `new_creation,near_completion` |
| `unboundedLimit` | Batas jumlah kandidat untuk discovery, bukan jumlah token yang pasti lolos filter | `80` |
| `unboundedMaxBundlerRate` | Maksimum bundler rate, rasio 0–1 | `0.2` |
| `unboundedMaxRugRatio` | Maksimum rug ratio GMGN, rasio 0–1 | `0.3` |
| `unboundedMinVolume24h` | Minimum volume 24 jam dalam USD | `50000` |
| `unboundedMinTokenAgeHours` | Minimum umur token sejak dibuat, jam | `0` |
| `unboundedMaxTokenAgeHours` | Maksimum umur token sejak dibuat, jam | `1` |
| `unboundedMinXMentions` | Minimum X mentions | `1` |
| `unboundedMaxXMentions` | Maksimum X mentions; batas inklusif | `2147483647` |
| `unboundedMinMarketCap` | Minimum mcap USD; `0` menonaktifkan minimum | `0` |
| `unboundedMaxMarketCap` | Maksimum mcap USD; `0` menonaktifkan maksimum | `0` |
| `unboundedMinBondingCurveProgressPercent` | Minimum bonding-curve progress, persen 0–100 | `0` |
| `unboundedMinHolderCount` | Minimum holder count dari GMGN; nilai positif menolak kandidat bila data holder tidak tersedia | `0` |

Batas minimum dan maksimum X mentions serta market cap bersifat inklusif. Jika minimum aktif dan maksimum aktif, minimum harus tidak lebih besar dari maksimum. Maksimum market cap `0` berarti tidak ada batas maksimum. Nilai-nilai tersebut adalah filter kandidat, bukan perintah transaksi.

### Konteks keselamatan dan batas sistem

- Bot berjalan di production. Jangan menjalankan perintah, migrasi, deploy, restart, mengubah database, atau mengubah konfigurasi live. Tugas Anda hanya menganalisis dan menyajikan rekomendasi untuk saya tinjau.
- Jangan meminta secret atau menyarankan menyalin `.env` ke percakapan. Jangan menampilkan, menyimpan, atau menebak credential.
- Screening GMGN dibatasi oleh antrean per credential; implementasi aplikasi saat ini menerapkan jarak minimal **10 detik per request GMGN** (meski variabel lingkungan dapat meminta nilai lebih kecil). Jangan merekomendasikan polling yang melanggar rate limit atau menambah request GMGN per token tanpa memperhitungkan batas tersebut.
- Pemeriksaan keamanan kontrak membantu menyaring beberapa risiko, tetapi hasil “lolos” bukan bukti token aman atau akan profit. Beri bobot pada data yang benar-benar terukur; tandai informasi yang tidak tersedia.
- Jangan mengklaim bahwa GMGN menyediakan filter “harga tidak pernah turun” kecuali ada bukti dokumentasi/data yang membuktikan riwayat harga lengkap sejak token dibuat. Candlestick atau perubahan harga dalam periode tertentu tidak sama dengan “tidak pernah turun”.
- Jangan membuat angka seolah-olah berasal dari kondisi wallet/config/log live jika saya tidak memberikannya.
- Saldo skenario 0.06 SOL dapat berubah. Buat rekomendasi ukuran posisi yang mempertahankan cadangan dan jelaskan bahwa trade dapat gagal/terlambat atau mengalami kerugian lebih besar dari target karena volatilitas, likuiditas, biaya, dan eksekusi.

### Cara menganalisis dan format jawaban yang saya minta

1. Jika nilai feed aktif, trade config, ukuran posisi, atau data historis belum saya lampirkan, sebutkan data spesifik yang belum ada dan berikan rekomendasi awal yang jelas diberi label **sementara**, bukan menyajikan asumsi sebagai fakta.
2. Berikan **dua profil konfigurasi** dalam tabel:
   - **Lebih banyak signal (tetap memakai batas risiko yang wajar)**.
   - **Lebih selektif (prioritas mengurangi paparan risiko)**.
   
   Untuk setiap profil, tuliskan nilai usulan untuk semua variabel Completed dan Unbounded di atas, unitnya, alasan perubahan dari nilai live/default yang diketahui, serta konsekuensi yang mungkin terhadap jumlah kandidat dan risiko. Jangan menyatakan salah satu profil pasti menghasilkan profit.
3. Berikan rekomendasi ukuran SOL per posisi dan jumlah posisi maksimum yang masuk akal untuk skenario saldo 0.06 SOL. Pisahkan **saldo total**, **cadangan biaya**, dan **modal trading**; jelaskan bahwa angka biaya pasti perlu diverifikasi terhadap wallet, transaksi, dan jaringan live. Jangan menggunakan balance sebagai alasan untuk menghabiskan seluruh SOL.
4. Jelaskan mana filter yang hanya memilih feed dan mana pengaturan auto-trade yang terpisah. Jangan menyuruh mengaktifkan auto-trade tanpa persetujuan saya. Jika informasi trade config tidak tersedia, minta nilainya alih-alih mengarang.
5. Untuk menilai apakah setting bekerja, sarankan cara evaluasi yang tidak menyentuh production: kumpulkan sampel historis yang tersedia, ukur jumlah kandidat yang lolos, rug/risiko yang teramati, perubahan harga pada horizon yang dinyatakan, slippage/likuiditas, dan hasil setelah biaya. Pisahkan korelasi dari sebab-akibat dan gunakan jumlah sampel/periode yang disebutkan.
6. Akhiri dengan satu tabel ringkas berisi **nilai akhir yang siap saya input** untuk kedua jenis feed, diikuti catatan validasi dan risiko. Jangan mengubah sistem; tunggu persetujuan saya sebelum tindakan apa pun.

Jika dokumentasi resmi GMGN diperlukan untuk memastikan arti field atau batas API, gunakan dokumentasi resmi dan tautkan sumbernya. Jika tidak ada bukti resmi, katakan **tidak diketahui**.

---
