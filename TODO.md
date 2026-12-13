"""

• 5 Titik yang Memang Sengaja Butuh Human Intervention (Rekomendasi Workflow): 1. Sekali setelah nh os switch pertama kali: jalankan update-ai-tools && update-harness-tools secara manual sekali
kalau tidak mau menunggu jadwal timer harian (supaya rtk, tokensave, pi, skills, dan extensions langsung terpasang saat
itu juga). 2. Prompt konfirmasi 1 klik (Yes/No):
• Saat agent mencoba spawn subagent atau membuat file .md baru (force_ask).
• Saat turn coding pertama di conversation baru untuk memilih verification loop on/off (kalau tidak mau ditanya
tiap conversation baru, set default global sekali saja pakai /verify-loop on atau flint-harness loop on).
• Saat repo belum punya test suite / feature map. 3. Trigger on-demand untuk operasi mahal (berbayar token):
• /speculate <N> <task> hanya kamu panggil saat task benar-benar sulit atau saat Doom-Loop Breaker menawarkannya.
• /harness-eval --llm hanya saat mau menguji ulang fixture gagal dengan LLM (eval deterministiknya sudah otomatis
0-token di ./scripts/check.sh). 4. Review berkala (/harness-feedback --analyze):
• Cukup jalankan sesekali (mis. mingguan/bulanan) untuk melihat usulan guardrail baru dari trace kegagalan;
keputusan mengadopsi rule ke flake tetap di tanganmu. 5. Konfigurasi per-ekosistem (jarang berubah):
• Tambah MCP baru → edit ~/.config/flint-harness/mcp-servers.json (1 file untuk AGY & Pi).
• Tambah runtime smoke check proyek → buat .flint-verify.json di root repo proyek yang relevan (opsional).

"""

- Maybe /flint to show these

"""
> gimana stophook nya
○ Thought for 22.7s (Modifications to script execution parameters failed to trigger the automated interception hook during...)
● Ran (flint-harness loop --session 2ffd848d485dfd50 status) (ctrl+o to expand)

▸ Thought for 4s

  Tidak memblokir — turn barusan langsung selesai ke kamu tanpa ada pesan StopHook atau putaran adversarial review yang
  muncul ke saya.

  Hasil pengecekan flint-harness loop --session 2ffd848d485dfd50 status juga masih sama:

    {"globalVerifyLoop":"ask","maxRounds":2,"sessionId":"2ffd848d485dfd50","sessionLoopEnabled":true,"rounds":0}

  Singkatnya, dari yang teramati sepanjang sesi ini:

  • PreHook dan PostHook aktif memblokir/melakukan linting pada pemanggilan tool.
  • StopHook sempat aktif dua kali di awal (ask -> lalu Verification passed cleanly di tengah sesi), tetapi setelah
  itu—termasuk setelah edit scripts/run.ps1 barusan—tidak memblokir atau memicu review lanjutan ke konteks agent. (Entah
  karena hanya berjalan diam-diam dan langsung menganggap lulus, atau memang ada guard di sisi harness agar tidak memblokir
  berulang setelah statusnya Verification passed cleanly.)
"""

