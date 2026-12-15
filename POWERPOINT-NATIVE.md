# PowerPoint native (cara EasyWorship)

Integrasi ini membuat PowerPoint bisa dipakai "native" seperti EasyWorship, bukan sekadar
meng-capture window editor PowerPoint.

## Alur

```
FreeShow (Electron main)
  ÔööÔöÇ spawn: powershell -Sta powerpoint-host.ps1        ÔåÉ proses terpisah, 1x saja
       ÔööÔöÇ New-Object -ComObject PowerPoint.Application   (CLSID 91493441-ÔÇª)
       ÔööÔöÇ Presentations.Open(path, ReadOnly, Untitled=0, WithWindow=0)
            ÔööÔöÇ window editor tidak pernah tampil
       ÔööÔöÇ SlideShowSettings.ShowType = 1 (speaker / full screen)
       ÔööÔöÇ SlideShowSettings.Run()
       ÔööÔöÇ cari window class "screenClass" milik PID PowerPoint
       ÔööÔöÇ SetWindowLong / SetWindowPos ÔåÆ pindah ke display output, borderless
       ÔööÔöÇ poll CurrentShowPosition / State ÔåÆ kirim event JSON ke FreeShow
```

Perintah dikirim sebagai satu objek JSON per baris lewat stdin; event dibaca dari stdout.

| Perintah (stdin)                         | Efek                                    |
| ---------------------------------------- | --------------------------------------- |
| `open`                                   | buka presentasi tanpa window editor     |
| `start`                                  | mulai slide show dari slide tertentu    |
| `place`                                  | pindahkan window show ke display output |
| `next` / `prev` / `goto`                 | navigasi                                |
| `pause` / `resume` / `black` / `unblack` | kontrol tampilan                        |
| `close` / `quit`                         | hentikan show / matikan host            |

## Presenter View

Presenter View adalah jendela native PowerPoint (class `PodiumParent`) yang dibuka
PowerPoint sendiri berdampingan dengan jendela slide show (`screenClass`) saat
`SlideShowSettings.ShowPresenterView = -1` diset sebelum `Run()`.

- Aktifkan dari panel PowerPoint FreeShow (checkbox "Presenter View") saat mode **Native**.
- FreeShow mengirim `{"cmd":"start","slide":1,"presenterView":true}` ke host.
- Jendela slide show tetap dipindah ke display penonton; jendela Presenter View dibiarkan
  di monitor operator (tidak di-`place`).
- Kontrol dari FreeShow (`next`, `prev`, `goto`) memakai `SlideShowWindow.View`:
  `Next()`, `Previous()`, `GotoSlide(n)` — Presenter View ikut tersinkron karena
  mengendalikan slide yang sama.
- Butuh minimal 2 monitor agar Presenter View tampil; jika hanya 1 monitor PowerPoint
  tetap menjalankannya (biasanya tidak menampilkan jendela terpisah).

| Event (stdout)        | Arti                                          |
| --------------------- | --------------------------------------------- |
| `listening`           | host siap menerima perintah                   |
| `ready`               | PowerPoint COM aktif (`version`)              |
| `opened`              | presentasi terbuka (`slides`)                 |
| `started`             | slide show berjalan (`position`)              |
| `slide` / `state`     | perubahan slide / status                      |
| `placed` / `geometry` | window show sudah ditempatkan (posisi aktual) |
| `closed` / `error`    | show selesai / kesalahan                      |

## File

| File                                                        | Peran                                            |
| ----------------------------------------------------------- | ------------------------------------------------ |
| `src/electron/output/ppt/powerpoint-host.ps1`               | host COM + penempatan window                     |
| `src/electron/output/ppt/nativePowerPoint.ts`               | manajer proses, protokol, state, bounds output   |
| `src/electron/output/ppt/presentation.ts`                   | routing: native vs mode capture lama             |
| `src/types/IPC/Main.ts`                                     | `PPT_NATIVE_AVAILABLE`, `START_SLIDESHOW.native` |
| `src/electron/IPC/responsesMain.ts`                         | registrasi channel                               |
| `src/frontend/components/show/ppt/PowerPointPreview.svelte` | pilihan mode Native / Window capture             |
| `src/electron/utils/close.ts`                               | matikan host saat app keluar                     |
| `config/building/electron-builder.yaml`                     | ikutkan `.ps1` ke `resources/ppt/`               |

## Mode

- **Native** (default di Windows): PowerPoint tersembunyi, slide show langsung tampil di
  display output, dikontrol lewat COM. Animasi, video, dan transisi asli ikut berjalan.
- **Window capture**: perilaku lama (paket `slideshow`), PowerPoint tampil sebagai window
  lalu di-capture ke output.

Pilihan disimpan di `special.presentationMode` (`native` / `capture`).

## Menjalankan

```powershell
npm install
npm start
```

> **Penting:** path proyek tidak boleh mengandung spasi. Build native `libltc-wrapper`
> memotong path PGO di spasi sehingga `gyp` gagal (`cannot open source file ...node.profdata`).
> Contoh aman: `C:\Users\<nama>\freeshow\FreeShowAthan`.

Uji host tanpa Electron (tidak memunculkan apa pun, hanya membaca jumlah slide):

```powershell
node test-host.js "C:\path\deck.pptx"
```

## Batasan

- Hanya Windows (COM + Win32 window API).
- Window show ditempatkan _di atas_ output (positioning), bukan di-_reparent_ ke dalam
  window Electron. Reparenting (`SetParent`) adalah langkah lanjutan EasyWorship.
- Untuk NDI/RTMP, capture window tetap dipakai karena stream tidak membaca layar fisik.
- Jika PowerPoint tidak terpasang, mulai native akan gagal dengan pesan; pilih mode
  Window capture atau pasang PowerPoint.
