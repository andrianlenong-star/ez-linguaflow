import dotenv from 'dotenv';

dotenv.config();

const DEPRECATED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

export function resolveGeminiModel(): string {
  const configured = (process.env.GEMINI_MODEL || '').trim();
  if (!configured || DEPRECATED_MODELS.has(configured)) {
    return 'gemini-3.5-flash-lite';
  }
  return configured;
}

function parseAllowedOrigins(): string[] {
  const raw = (process.env.ALLOWED_ORIGINS || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export const SERVER_CONFIG = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  apiVersion: '1.1.0',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: resolveGeminiModel(),
  deeplApiKey: process.env.DEEPL_API_KEY || '',
  maxTextLength: 50000,
  maxDocumentBytes: 15 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxAudioBytes: 15 * 1024 * 1024,
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 90000),
  rateLimitWindowMs: 60_000,
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX || 90),
  allowedOrigins: parseAllowedOrigins(),
  logLevel: process.env.LOG_LEVEL || 'info',
};
