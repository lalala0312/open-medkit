import { existsSync } from 'node:fs';
import path from 'node:path';

import { createMiddleware } from 'hono/factory';

export type AiProvider = 'openai-compatible' | 'openai-codex';

export type AiEnv = {
  Variables: {
    aiProvider: AiProvider;
    aiApiKey: string;
    aiBaseUrl: string;
    aiModel: string;
  };
};

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com';
const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_CODEX_MODEL = 'gpt-5.4';

function getCodexAuthPath() {
  const explicit = process.env.HERMES_AUTH_PATH?.trim();
  if (explicit) return explicit;

  const hermesHome = process.env.HERMES_HOME?.trim();
  if (hermesHome) return path.join(hermesHome, 'auth.json');

  const homeDir = process.env.HOME?.trim() || '/root';
  return path.join(homeDir, '.hermes', 'auth.json');
}

function hasLocalCodexAuth() {
  try {
    return existsSync(getCodexAuthPath());
  } catch {
    return false;
  }
}

export function normalizeAiProvider(provider?: string | null): AiProvider | null {
  if (!provider) return null;

  const normalized = provider.trim().toLowerCase();

  if (!normalized) return null;
  if (normalized === 'openai-codex' || normalized === 'codex') return 'openai-codex';
  return 'openai-compatible';
}

export function inferAiProvider(baseUrl: string, provider?: string | null): AiProvider {
  const explicit = normalizeAiProvider(provider);
  if (explicit) return explicit;

  const normalizedBaseUrl = baseUrl.trim().toLowerCase().replace(/\/+$/, '');
  if (normalizedBaseUrl.includes('chatgpt.com/backend-api/codex')) {
    return 'openai-codex';
  }

  return 'openai-compatible';
}

export const apiKeyMiddleware = createMiddleware<AiEnv>(async (c, next) => {
  const headerProvider = c.req.header('X-AI-Provider');
  const envProvider = process.env.AI_PROVIDER;
  const headerBaseUrl = c.req.header('X-AI-Base-Url');
  const envBaseUrl = process.env.AI_BASE_URL;
  const headerModel = c.req.header('X-AI-Model');
  const envModel = process.env.AI_MODEL;
  const headerApiKey = c.req.header('X-AI-Api-Key');
  const envApiKey = process.env.AI_API_KEY;

  const envLooksLikeDefaultOpenAi =
    (!envProvider?.trim() || normalizeAiProvider(envProvider) === 'openai-compatible') &&
    (!envBaseUrl?.trim() || envBaseUrl.trim() === DEFAULT_OPENAI_BASE_URL) &&
    (!envApiKey?.trim());

  const shouldDefaultToCodex =
    !headerProvider?.trim() &&
    !headerBaseUrl?.trim() &&
    !headerApiKey?.trim() &&
    envLooksLikeDefaultOpenAi &&
    hasLocalCodexAuth();

  const requestedBaseUrl =
    headerBaseUrl ||
    (shouldDefaultToCodex ? DEFAULT_CODEX_BASE_URL : envBaseUrl || DEFAULT_OPENAI_BASE_URL);
  const aiProvider = shouldDefaultToCodex
    ? 'openai-codex'
    : inferAiProvider(requestedBaseUrl, headerProvider || envProvider);
  const aiBaseUrl = aiProvider === 'openai-codex' ? requestedBaseUrl || DEFAULT_CODEX_BASE_URL : requestedBaseUrl;
  const aiApiKey = headerApiKey || envApiKey || '';

  if (!aiApiKey && aiProvider !== 'openai-codex') {
    return c.json({ error: 'No API key configured' }, 400);
  }

  const aiModel =
    headerModel ||
    (shouldDefaultToCodex && (!envModel?.trim() || envModel.trim() === DEFAULT_OPENAI_MODEL)
      ? DEFAULT_CODEX_MODEL
      : envModel) ||
    (aiProvider === 'openai-codex' ? DEFAULT_CODEX_MODEL : DEFAULT_OPENAI_MODEL);

  c.set('aiProvider', aiProvider);
  c.set('aiApiKey', aiApiKey);
  c.set('aiBaseUrl', aiBaseUrl);
  c.set('aiModel', aiModel);

  await next();
});
