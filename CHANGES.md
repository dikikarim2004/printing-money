# Patch percepatan screening

Salin ke proyek (timpa): `src/config.ts`, `src/gmgn.ts`, `src/index.ts`. Tambah: `tests/scan-cache.test.ts`.
Lalu jalankan `npx tsc --noEmit` dan `npm test`.

## Perubahan (default = perilaku aman, tanpa risiko ban baru)

1. **Cache verdict security untuk scan** (`checkTokenSecurityForScan` di gmgn.ts)
   - Verdict aman dipakai ulang 10 menit; ditolak = backoff eksponensial 60s, 120s, ... maks 10 menit.
   - Lookup gagal/cooldown tidak pernah di-cache lama. Auto-buy dan alur manual tetap memakai `checkTokenSecurity` (tidak berubah).
   - Env: `GMGN_SCAN_SAFE_CACHE_TTL_MS`, `GMGN_SCAN_REJECT_CACHE_BASE_TTL_MS`, `GMGN_SCAN_REJECT_CACHE_MAX_TTL_MS`.
2. **ATH dikeluarkan dari jalur kritis** (index.ts)
   - Notifikasi tidak lagi menunggu ATH; ATH di-refresh setelah scan selesai, token baru lebih dulu,
     maks 3 per siklus (`SCREENING_MAX_ATH_PER_SCAN`), maks sekali per 10 menit per token (`SCREENING_ATH_REFRESH_MS`).
   - Konsekuensi: pesan notifikasi token baru berisi `athMarketCap: null`. Set `SCREENING_NOTIFY_WAIT_FOR_ATH=true` untuk perilaku lama.
3. **Cache cek DexScreener `/orders/v1`** (gmgn.ts)
   - Paid: 24 jam; unpaid: 90 detik; cek yang gagal tidak di-cache. Cache hit tanpa request dan tanpa jeda 1,1 detik.
   - Env: `GMGN_DEXSCREENER_PAID_CACHE_TTL_MS`, `GMGN_DEXSCREENER_UNPAID_CACHE_TTL_MS`.
4. **Jeda antar panggilan GMGN bisa dikonfigurasi** (gmgn.ts)
   - Jeda efektif = max(`GMGN_REQUEST_DELAY_FLOOR_MS`, `GMGN_REQUEST_DELAY_MS`); default tetap 10000 (test lama tetap lulus).
   - Untuk mempercepat, turunkan KEDUANYA bertahap (mis. 5000, 3000, 1500) sambil memantau log 429/cooldown.
     Batas resmi GMGN untuk endpoint security/info belum diverifikasi; cek dokumentasi sebelum turun jauh.
5. **Prefilter sebelum security** (opsional, `SCREENING_PREFILTER=true`, default `false`)
   - Filter user dijalankan lebih dulu; token yang tidak bisa diterima user mana pun tidak memakai panggilan GMGN security.
   - Konsekuensi: token itu tidak disimpan, jadi tidak muncul di /latest, /all, /unbounded. Di laporan status tercatat
     sebagai "passed-screening" dengan hasil filter per user (security belum dicek).

## Belum dikerjakan
- Satu key bersama untuk data publik (butuh keputusan soal key pribadi per user).
- Token bucket berbobot sesuai limiter GMGN (bobot security/info belum diverifikasi).

## Verifikasi
- Type-check lolos untuk config/gmgn/security/types dan index.ts (dengan stub untuk modul lain, bukan proyek penuh).
- 4 test baru lolos di sandbox. Test proyek lain (`npm test` penuh) belum dijalankan.
