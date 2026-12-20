import express from 'express';
import multer from 'multer';
import { SERVER_CONFIG } from '../config.ts';
import { SUPPORTED_LANGUAGES } from '../../src/shared/languages.ts';
import type {
  ProviderId,
  ProviderStatus,
  TranslationRequest,
} from '../../src/shared/types.ts';
import {
  normalizeAudioMimeType,
  sanitizeUserText,
  validateAudioFile,
  validateDocumentFile,
  validateImageFile,
} from '../../src/utils/text.ts';
import {
  clearGeminiCooldown,
  detectLanguageWithGemini,
  geminiProvider,
  generateSpeechAudio,
  isGeminiInCooldown,
  lookupContextualDictionary,
  markGeminiCooldown,
  transcribeAndTranslateAudio,
  translateImageWithGemini,
} from '../providers/geminiProvider.ts';
import { deeplProvider } from '../providers/deeplProvider.ts';
import { processDocumentTranslation } from '../documentProcessor.ts';
import { rateLimitMiddleware, type RequestWithId } from '../middleware/security.ts';

export const apiRouter = express.Router();

// Memory-only multer upload (uploaded documents/audio/images are never persisted permanently to disk)
const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SERVER_CONFIG.maxDocumentBytes },
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SERVER_CONFIG.maxImageBytes },
});

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SERVER_CONFIG.maxAudioBytes },
});

function extractSafeGeminiMessage(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    const match = raw.match(/"message"\s*:\s*"([^"]+)"/);
    if (match?.[1]) return match[1];
  }
  return null;
}

function mapErrorToStatusAndMessage(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('GEMINI_API_KEY') || raw.includes('API_KEY_INVALID')) {
    return {
      status: 400,
      code: 'AI_CONFIG_INVALID',
      message:
        'AI translation service configuration is invalid or missing. Verify GEMINI_API_KEY in server environment variables (Settings > Secrets or Vercel Environment Variables) and redeploy.',
    };
  }
  if (raw.includes('INVALID_ARGUMENT') || raw.includes('"code":400') || raw.includes('status 400')) {
    return {
      status: 400,
      code: 'INVALID_ARGUMENT',
      message: extractSafeGeminiMessage(raw) || raw,
    };
  }
  if (raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Permission denied by upstream Google/AI service.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    const detail = extractSafeGeminiMessage(raw);
    return {
      status: 429,
      code: 'QUOTA_EXCEEDED',
      message: detail
        ? `AI service rate limit or quota reached (${detail}). Please try again shortly.`
        : 'AI service rate limit reached. Please try again in a few seconds.',
    };
  }
  if (raw.includes('UNAVAILABLE') || raw.includes('"code":503') || raw.includes('503')) {
    return {
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'AI service is temporarily busy due to high demand. Please try again in a few seconds.',
    };
  }
  const errName = err instanceof Error ? err.name : '';
  if (
    errName === 'TimeoutError' ||
    errName === 'AbortError' ||
    raw.includes('TimeoutError') ||
    raw.includes('AbortError') ||
    raw.toLowerCase().includes('aborted') ||
    raw.toLowerCase().includes('timed out') ||
    raw.includes('DEADLINE_EXCEEDED')
  ) {
    return {
      status: 504,
      code: 'UPSTREAM_TIMEOUT',
      message: 'Upstream AI translation service timed out. Please try again in a moment.',
    };
  }
  if (raw.includes('DeepL API key is not configured')) {
    return { status: 503, code: 'PROVIDER_NOT_CONFIGURED', message: raw };
  }
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: raw || 'Unexpected server error.',
  };
}

function sendError(
  req: RequestWithId,
  res: express.Response,
  status: number,
  code: string,
  message: string,
) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.status(status).json({
    error: message,
    code,
    requestId: req.requestId,
  });
}

function getProvider(providerId?: ProviderId) {
  if (providerId === 'deepl') return deeplProvider;
  return geminiProvider;
}

// Health check & metadata endpoints (public for Cloud Run readiness probes & client bootstrap)
apiRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    version: SERVER_CONFIG.apiVersion,
    environment: SERVER_CONFIG.nodeEnv,
    timestamp: new Date().toISOString(),
    geminiConfigured: geminiProvider.isConfigured(),
    deeplConfigured: deeplProvider.isConfigured(),
    storageMode: 'local',
    model: SERVER_CONFIG.geminiModel,
    limits: {
      maxTextLength: SERVER_CONFIG.maxTextLength,
      maxDocumentBytes: SERVER_CONFIG.maxDocumentBytes,
      maxImageBytes: SERVER_CONFIG.maxImageBytes,
      maxAudioBytes: SERVER_CONFIG.maxAudioBytes,
      requestTimeoutMs: SERVER_CONFIG.requestTimeoutMs,
      rateLimitPerMinute: SERVER_CONFIG.rateLimitMax,
    },
  });
});

apiRouter.use(rateLimitMiddleware);

apiRouter.get('/languages', (_req, res) => {
  res.json({ languages: SUPPORTED_LANGUAGES });
});

apiRouter.get('/providers', (_req, res) => {
  const providers: ProviderStatus[] = [
    {
      id: 'gemini',
      name: 'Gemini AI Translator',
      available: geminiProvider.isConfigured(),
      model: SERVER_CONFIG.geminiModel,
      note: geminiProvider.isConfigured()
        ? `Active server-side Gemini engine (${SERVER_CONFIG.geminiModel})`
        : 'GEMINI_API_KEY is not configured in server secrets.',
    },
    {
      id: 'deepl',
      name: 'DeepL Official API',
      available: deeplProvider.isConfigured(),
      model: deeplProvider.getModelName(),
      note: deeplProvider.isConfigured()
        ? 'DEEPL_API_KEY is configured and ready.'
        : 'Optional provider. Set DEEPL_API_KEY in server secrets to enable official DeepL API.',
    },
  ];
  res.json({ providers });
});

// Standalone Language Detection
apiRouter.post('/detect', async (req: RequestWithId, res) => {
  try {
    const body = req.body as { text?: string };
    const text = sanitizeUserText(String(body.text || ''), 10000);
    if (!text.trim()) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Text is required for language detection.');
      return;
    }
    if (!geminiProvider.isConfigured()) {
      sendError(
        req,
        res,
        503,
        'PROVIDER_NOT_CONFIGURED',
        'Gemini AI Translator is not configured on the server. Add GEMINI_API_KEY to your server Environment Variables (e.g. Vercel Project Settings -> Environment Variables) and redeploy.',
      );
      return;
    }
    const result = await detectLanguageWithGemini(text);
    res.json(result);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Text Translation (with tone, formality, style profile, glossary support, and automatic DeepL failover)
apiRouter.post('/translate', async (req: RequestWithId, res) => {
  try {
    const body = req.body as Partial<TranslationRequest>;
    const rawText = typeof body.text === 'string' ? body.text : String(body.text ?? '');
    if (rawText.length > SERVER_CONFIG.maxTextLength) {
      sendError(
        req,
        res,
        400,
        'TEXT_TOO_LONG',
        `Source text exceeds the maximum limit of ${SERVER_CONFIG.maxTextLength.toLocaleString()} characters.`,
      );
      return;
    }
    const text = sanitizeUserText(rawText, SERVER_CONFIG.maxTextLength);
    if (!text.trim()) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Source text is required.');
      return;
    }
    if (!body.targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Target language is required.');
      return;
    }

    const requestPayload: TranslationRequest = {
      text,
      sourceLang: body.sourceLang || 'auto',
      targetLang: body.targetLang,
      tone: body.tone || 'natural',
      formality: body.formality || 'default',
      context: body.context ? sanitizeUserText(body.context, 500) : undefined,
      customToneDescription: body.customToneDescription
        ? sanitizeUserText(body.customToneDescription, 500)
        : undefined,
      styleProfile: body.styleProfile,
      glossaryTerms: Array.isArray(body.glossaryTerms) ? body.glossaryTerms.slice(0, 100) : [],
      provider: body.provider,
    };

    const provider = getProvider(body.provider);
    if (!provider.isConfigured()) {
      if (provider.id === 'gemini' && deeplProvider.isConfigured()) {
        const fallbackResult = await deeplProvider.translate(requestPayload);
        res.json({
          ...fallbackResult,
          uncertaintyNotice:
            'Translated via DeepL Official API because GEMINI_API_KEY is not configured.',
        });
        return;
      }
      sendError(
        req,
        res,
        503,
        'PROVIDER_NOT_CONFIGURED',
        `${provider.name} is not configured on the server. Add GEMINI_API_KEY (or DEEPL_API_KEY) to your server Environment Variables (e.g. Vercel Project Settings -> Environment Variables) and redeploy.`,
      );
      return;
    }

    const hasDeeplFallback = provider.id === 'gemini' && deeplProvider.isConfigured();

    if (hasDeeplFallback && isGeminiInCooldown()) {
      const fallbackResult = await deeplProvider.translate(requestPayload);
      if (!res.headersSent) {
        res.json({
          ...fallbackResult,
          uncertaintyNotice:
            'Translated quickly via DeepL Official API while Gemini AI recovers from timeout or rate limit.',
        });
      }
      return;
    }

    try {
      const result =
        provider.id === 'gemini'
          ? await geminiProvider.translate(requestPayload, {
              timeoutMs: hasDeeplFallback ? 18_000 : 25_000,
              fallbackTimeoutMs: 18_000,
              maxRetries: hasDeeplFallback ? 0 : 1,
            })
          : await provider.translate(requestPayload);
      if (provider.id === 'gemini') {
        clearGeminiCooldown();
      }
      if (!res.headersSent) {
        res.json(result);
      }
      return;
    } catch (primaryErr) {
      if (hasDeeplFallback) {
        const reasonMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        console.warn('[api/translate] Gemini fallback triggered:', reasonMsg);
        markGeminiCooldown(15_000);
        try {
          const fallbackResult = await deeplProvider.translate(requestPayload);
          const glossaryNote =
            requestPayload.glossaryTerms && requestPayload.glossaryTerms.length > 0
              ? ' Custom glossary terms are only enforced on Gemini AI.'
              : '';
          if (!res.headersSent) {
            res.json({
              ...fallbackResult,
              uncertaintyNotice:
                `Translated via DeepL Official API fallback because Gemini AI was temporarily unavailable or timed out.${glossaryNote}`,
            });
          }
          return;
        } catch {
          throw primaryErr;
        }
      }
      throw primaryErr;
    }
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Alternative Translations
apiRouter.post('/translate/alternatives', async (req: RequestWithId, res) => {
  try {
    const body = req.body as Partial<TranslationRequest>;
    const text = sanitizeUserText(body.text || '', 4000);
    if (!text.trim() || !body.targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Source text and target language are required.');
      return;
    }

    const requestedProvider = getProvider(body.provider);
    const provider =
      requestedProvider.id === 'deepl' && geminiProvider.isConfigured()
        ? geminiProvider
        : requestedProvider;
    if (!provider.isConfigured()) {
      sendError(
        req,
        res,
        503,
        'PROVIDER_NOT_CONFIGURED',
        `${provider.name} is not configured on the server.`,
      );
      return;
    }

    const result = await provider.getAlternatives({
      text,
      sourceLang: body.sourceLang || 'auto',
      targetLang: body.targetLang,
      tone: body.tone || 'natural',
      context: body.context ? sanitizeUserText(body.context, 500) : undefined,
      provider: provider.id,
    });
    res.json(result);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Contextual Dictionary
apiRouter.post('/dictionary', async (req: RequestWithId, res) => {
  try {
    const body = req.body as {
      word?: string;
      sentenceContext?: string;
      sourceLang?: string;
      targetLang?: string;
    };
    const word = sanitizeUserText(body.word || '', 200).trim();
    if (!word || !body.targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Word and target language are required.');
      return;
    }

    const entry = await lookupContextualDictionary({
      word,
      sentenceContext: body.sentenceContext ? sanitizeUserText(body.sentenceContext, 1000) : undefined,
      sourceLang: body.sourceLang || 'auto',
      targetLang: body.targetLang,
    });

    res.json(entry);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Document Translation (Multipart upload)
apiRouter.post('/translate/document', docUpload.single('file'), async (req: RequestWithId, res) => {
  try {
    const file = req.file;
    if (!file) {
      sendError(req, res, 400, 'FILE_REQUIRED', 'No document file uploaded.');
      return;
    }

    const validation = validateDocumentFile(
      file.originalname,
      file.size,
      SERVER_CONFIG.maxDocumentBytes,
    );
    if (!validation.valid) {
      sendError(req, res, 400, 'INVALID_FILE', validation.error || 'Invalid document file.');
      return;
    }

    const targetLang = String(req.body.targetLang || '').trim();
    if (!targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Target language is required.');
      return;
    }

    let glossaryTerms = [];
    if (req.body.glossaryTerms) {
      try {
        glossaryTerms = JSON.parse(String(req.body.glossaryTerms));
      } catch {
        glossaryTerms = [];
      }
    }

    const result = await processDocumentTranslation({
      buffer: file.buffer,
      filename: file.originalname,
      ext: validation.ext,
      sourceLang: String(req.body.sourceLang || 'auto'),
      targetLang,
      tone: (req.body.tone || 'natural') as TranslationRequest['tone'],
      context: req.body.context ? sanitizeUserText(String(req.body.context), 500) : undefined,
      glossaryTerms: Array.isArray(glossaryTerms) ? glossaryTerms : [],
    });

    res.json(result);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Image Translation & OCR (Multipart upload)
apiRouter.post('/translate/image', imageUpload.single('file'), async (req: RequestWithId, res) => {
  try {
    const file = req.file;
    if (!file) {
      sendError(req, res, 400, 'FILE_REQUIRED', 'No image file uploaded.');
      return;
    }

    const validation = validateImageFile(
      file.originalname,
      file.size,
      SERVER_CONFIG.maxImageBytes,
    );
    if (!validation.valid) {
      sendError(req, res, 400, 'INVALID_FILE', validation.error || 'Invalid image file.');
      return;
    }

    const targetLang = String(req.body.targetLang || '').trim();
    if (!targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Target language is required.');
      return;
    }

    const mimeMap: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
    };

    const result = await translateImageWithGemini({
      base64Data: file.buffer.toString('base64'),
      mimeType: mimeMap[validation.ext] || file.mimetype || 'image/png',
      sourceLang: String(req.body.sourceLang || 'auto'),
      targetLang,
    });

    res.json(result);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Voice Transcription & Translation (Multipart audio upload)
apiRouter.post('/translate/voice', audioUpload.single('file'), async (req: RequestWithId, res) => {
  try {
    const file = req.file;
    if (!file) {
      sendError(req, res, 400, 'FILE_REQUIRED', 'No audio recording uploaded.');
      return;
    }

    const audioValidation = validateAudioFile(
      file.originalname || 'recording.webm',
      file.size,
      SERVER_CONFIG.maxAudioBytes,
    );
    if (!audioValidation.valid) {
      sendError(req, res, 400, 'INVALID_FILE', audioValidation.error || 'Invalid audio file.');
      return;
    }

    const targetLang = String(req.body.targetLang || '').trim();
    if (!targetLang) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Target language is required.');
      return;
    }

    const ext = audioValidation.ext;
    const resolvedMime = normalizeAudioMimeType(file.mimetype, ext);

    const result = await transcribeAndTranslateAudio({
      base64Audio: file.buffer.toString('base64'),
      mimeType: resolvedMime,
      sourceLang: String(req.body.sourceLang || 'auto'),
      targetLang,
      fallbackTranslate: deeplProvider.isConfigured()
        ? (txt, src, tgt) =>
            deeplProvider.translate({
              text: txt,
              sourceLang: src,
              targetLang: tgt,
              tone: 'natural',
              context: 'Spoken conversation transcript',
              provider: 'deepl',
            })
        : undefined,
    });

    res.json(result);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});

// Text-to-Speech Synthesis
apiRouter.post('/tts', async (req: RequestWithId, res) => {
  try {
    const body = req.body as {
      text?: string;
      voiceName?: 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
      styleHint?: string;
    };
    const text = sanitizeUserText(body.text || '', 2500).trim();
    if (!text) {
      sendError(req, res, 400, 'INVALID_INPUT', 'Text for speech synthesis is required.');
      return;
    }

    const audio = await generateSpeechAudio({
      text,
      voiceName: body.voiceName || 'Kore',
      styleHint: body.styleHint,
    });

    res.json(audio);
  } catch (err) {
    const mapped = mapErrorToStatusAndMessage(err);
    sendError(req, res, mapped.status, mapped.code, mapped.message);
  }
});
