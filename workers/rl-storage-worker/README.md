# dr Gigi AI — Cloudflare Workers + R2 Reinforcement Learning Storage

Worker ringan (Rp0 Free Tier) untuk menyimpan foto pemeriksaan gigi hasil deteksi AI, label YOLO `.txt`, pasangan preferensi RLHF `.json`, dan hosting file model `.onnx` untuk **ONNX Runtime Web** tanpa biaya egress.

## Bucket Layout (Cloudflare R2)
- `models/dental-yolo.onnx` — Model YOLO ONNX untuk dijalankan lokal di browser via `onnxruntime-web` (CORS + immutable cache, Rp0 egress).
- `images/{train|val|holdout}/{detection_id}.{jpg|png|webp}` — Foto gigi yang telah disetujui pengguna untuk Reinforcement Learning.
- `labels/raw/{train|val|holdout}/{detection_id}.txt` — Auto-label YOLO awal hasil inferensi AI.
- `labels/{train|val|holdout}/{detection_id}.txt` — Label YOLO terverifikasi/terkoreksi dokter gigi (siap langsung dilatih Ultralytics YOLO).
- `rlhf/{train|val|holdout}/{detection_id}.json` — Data preferensi & skor reward (`+1.0` s/d `-1.0`) untuk RLHF / Active Learning.
- `exports/{batch_id}/manifest.jsonl` & `data.yaml` — Paket ekspor training batch.

## Setup Singkat
```bash
cd workers/rl-storage-worker
npm install
npx wrangler r2 bucket create dr-gigi-dental-rl
npx wrangler secret put WORKER_API_TOKEN
npm run deploy
```

Lalu unggah model YOLO `.onnx` Anda ke R2:
```bash
npx wrangler r2 object put dr-gigi-dental-rl/models/dental-yolo.onnx --file ./dental-yolo.onnx
```
