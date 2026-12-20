# EduZone LinguaFlow Backend API Documentation

Centralized Node.js + TypeScript API powering **EduZone LinguaFlow** with no login or user account required and zero client-side AI secrets.

User history, glossaries, style profiles, and preferences are stored locally in the browser using **IndexedDB** and **localStorage**.

See also the machine-readable OpenAPI 3.1 schema in [`openapi.yaml`](./openapi.yaml).

---

## 1. Base URLs

- **Local Development**: `http://localhost:3000`
- **Production Vercel Deployment**: `https://ez-linguaflow-sus9.vercel.app`

---

## 2. Security & Runtime Architecture

### Secret Isolation
- `GEMINI_API_KEY` and `DEEPL_API_KEY` are stored **only** in server environment secrets.
- The browser client never receives or embeds AI provider keys.

### Rate Limiting, Timeouts & Upload Limits
- **Rate Limit**: `90` requests / minute per client IP. Headers returned: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`.
- **Request Timeout**: `90000 ms` (90 seconds), configurable via `REQUEST_TIMEOUT_MS`.
- **File Upload Limits** (memory-only `multer`, never written to disk):
  - Documents (`POST /api/translate/document`): max **15 MB** (`.pdf`, `.docx`, `.pptx`, `.txt`, `.html`, `.htm`)
  - Images (`POST /api/translate/image`): max **10 MB** (`.jpg`, `.jpeg`, `.png`, `.webp`)
  - Voice Audio (`POST /api/translate/voice`): max **15 MB** (`.wav`, `.mp3`, `.webm`, `.ogg`, `.m4a`, `.aac`)
- **Correlation & Logging**: Every response includes `X-Request-Id`. Server logs emit privacy-safe structured JSON (`requestId`, `method`, `path`, `status`, `durationMs`) without logging user text or API keys.

---

## 3. Error Codes & Standard Error Format

All errors return JSON:

```json
{
  "error": "Human-readable error description.",
  "code": "INVALID_INPUT",
  "requestId": "c1f9c9b2-8c7b-4f10-a91e-1d0f2b9a5c00"
}
```

| HTTP Status | `code` | Meaning |
|---|---|---|
| `400` | `INVALID_INPUT`, `TEXT_TOO_LONG`, `FILE_REQUIRED`, `INVALID_FILE`, `AI_CONFIG_INVALID` | Missing/invalid payload or unsupported file type |
| `403` | `PERMISSION_DENIED`, `CORS_FORBIDDEN` | Blocked by upstream service or CORS policy |
| `404` | `NOT_FOUND` | Unknown `/api/*` endpoint |
| `413` | `FILE_TOO_LARGE` | Uploaded multipart file exceeds 10 MB / 15 MB limit |
| `429` | `RATE_LIMIT_EXCEEDED`, `QUOTA_EXCEEDED` | Rate limit or upstream Gemini/DeepL quota exceeded |
| `503` | `SERVICE_UNAVAILABLE`, `PROVIDER_NOT_CONFIGURED` | Upstream AI service busy or provider key not configured |
| `504` | `REQUEST_TIMEOUT`, `UPSTREAM_TIMEOUT` | Processing exceeded timeout |

---

## 4. Public AI Endpoints

### `GET /api/health`
Readiness & liveness check returning `ok`, `geminiConfigured`, `deeplConfigured`, `storageMode: "local"`, `model`, and upload limits.

### `GET /api/languages`
Returns the built-in 20+ supported languages (`code`, `name`, `nativeName`, `bcp47`, `rtl`, `supportsFormality`).

### `GET /api/providers`
Returns configured translation providers (`gemini`, `deepl`) and availability status.

### `POST /api/detect`
Standalone language detection endpoint (`{ "text": "..." }`).

### `POST /api/translate`
Translates text preserving paragraphs/formatting while applying tone, formality, context, style profile, and mandatory glossary constraints.

### `POST /api/translate/alternatives`
Generates 3–4 nuanced alternative translations with `nuanceDifference`, `usageContext`, `formalityLevel`, and `isMostNatural`.

### `POST /api/dictionary`
Contextual word/phrase lookup (`word`, `sentenceContext`, `sourceLang`, `targetLang`).

### `POST /api/translate/document`
`multipart/form-data` with fields: `file` (PDF/DOCX/PPTX/TXT/HTML, max 15 MB), `sourceLang`, `targetLang`, `tone`, optional `context`, optional `glossaryTerms` (JSON string).

### `POST /api/translate/image`
`multipart/form-data` with fields: `file` (JPG/JPEG/PNG/WEBP, max 10 MB), `sourceLang`, `targetLang`.

### `POST /api/translate/voice`
`multipart/form-data` with fields: `file` (WAV/MP3/WEBM/OGG/M4A/AAC, max 15 MB), `sourceLang`, `targetLang`.

### `POST /api/tts`
JSON `{ "text": "Halo dunia", "voiceName": "Kore", "styleHint": "Clear natural pronunciation" }` -> `{ "base64Wav": "...", "mimeType": "audio/wav" }`.
