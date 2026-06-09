import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Context } from 'hono';

import type { AiEnv } from '../middleware/apiKey';
import { isRecord, parseAiJsonResponse, tryParseJson } from './json-utils';
import type { ChatCompletionResponse, ChatMessage, StreamChunkResponse } from './types';

const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS = 120;

type CodexAuthFile = {
  providers?: {
    'openai-codex'?: {
      tokens?: {
        access_token?: string;
        refresh_token?: string;
        last_refresh?: string;
      };
    };
  };
  credential_pool?: {
    'openai-codex'?: Array<{
      api_key?: string;
      access_token?: string;
      token?: string;
    }>;
  };
};

type CodexRefreshResponse = {
  access_token?: string;
  refresh_token?: string;
  error?: string | { message?: string; type?: string; code?: string };
  error_description?: string;
  message?: string;
};

type ResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string };

type ResponsesInputMessage = {
  role: 'user';
  content: ResponsesContentPart[];
};

export function buildChatCompletionsUrl(baseUrl: string) {
  const normalized = baseUrl.replace(/\/+$/, '');

  if (normalized.endsWith('/chat/completions')) {
    return normalized;
  }

  if (normalized.endsWith('/v1')) {
    return `${normalized}/chat/completions`;
  }

  return `${normalized}/v1/chat/completions`;
}

export function buildResponsesUrl(baseUrl: string) {
  const normalized = baseUrl.replace(/\/+$/, '');

  if (normalized.endsWith('/responses')) {
    return normalized;
  }

  return `${normalized}/responses`;
}

export function getContentText(payload: ChatCompletionResponse) {
  const content = payload.choices?.[0]?.message?.content;

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .filter((item) => item.type === 'text' && item.text)
      .map((item) => item.text)
      .join('');
  }

  return '';
}

function getTextFragment(value: unknown) {
  if (typeof value === 'string') {
    return value;
  }

  if (!isRecord(value)) {
    return '';
  }

  if (typeof value.text === 'string') {
    return value.text;
  }

  if (isRecord(value.text) && typeof value.text.value === 'string') {
    return value.text.value;
  }

  if (typeof value.value === 'string') {
    return value.value;
  }

  return '';
}

export function getStreamChunkText(payload: string) {
  const chunk = tryParseJson<StreamChunkResponse & { type?: string; delta?: string }>(payload);
  const content = chunk?.choices?.[0]?.delta?.content;

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map(getTextFragment).join('');
  }

  if (chunk?.type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
    return chunk.delta;
  }

  return '';
}

export async function readAiErrorDetail(response: Response) {
  const fallback = `AI request failed with status ${response.status}`;

  try {
    const errText = await response.text();
    const errJson = tryParseJson<{
      detail?: string;
      error?: string | { message?: string };
      message?: string;
    }>(errText);

    if (typeof errJson?.detail === 'string' && errJson.detail.trim()) {
      return errJson.detail.trim();
    }

    if (typeof errJson?.message === 'string' && errJson.message.trim()) {
      return errJson.message.trim();
    }

    if (typeof errJson?.error === 'string' && errJson.error.trim()) {
      return errJson.error.trim();
    }

    if (isRecord(errJson?.error) && typeof errJson.error.message === 'string') {
      return errJson.error.message;
    }

    return errText.trim() || fallback;
  } catch {
    return fallback;
  }
}

function buildOpenAiRequestBody(
  model: string,
  messages: ChatMessage[],
  options?: { jsonMode?: boolean; stream?: boolean },
) {
  const body: Record<string, unknown> = { model, messages };

  if (options?.jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  if (options?.stream) {
    body.stream = true;
  }

  return body;
}

function mapMessageContentToResponsesParts(message: ChatMessage): ResponsesContentPart[] {
  if (typeof message.content === 'string') {
    return message.content.trim() ? [{ type: 'input_text', text: message.content }] : [];
  }

  return message.content.flatMap((part) => {
    if (part.type === 'text') {
      return part.text.trim() ? [{ type: 'input_text', text: part.text }] : [];
    }

    if (part.type === 'image_url') {
      return part.image_url?.url ? [{ type: 'input_image', image_url: part.image_url.url }] : [];
    }

    return [];
  });
}

function buildResponsesRequestBody(
  model: string,
  messages: ChatMessage[],
  options?: { stream?: boolean },
) {
  const instructions = messages
    .filter((message) => message.role === 'system')
    .flatMap((message) => mapMessageContentToResponsesParts(message))
    .filter((part): part is { type: 'input_text'; text: string } => part.type === 'input_text')
    .map((part) => part.text)
    .join('\n\n')
    .trim();

  const input = messages
    .filter((message) => message.role === 'user')
    .map<ResponsesInputMessage | null>((message) => {
      const content = mapMessageContentToResponsesParts(message);
      return content.length > 0 ? { role: 'user', content } : null;
    })
    .filter((message): message is ResponsesInputMessage => Boolean(message));

  const body: Record<string, unknown> = {
    model,
    input,
    store: false,
    stream: options?.stream ?? true,
  };

  if (instructions) {
    body.instructions = instructions;
  }

  return body;
}

function buildHeaders(apiKey: string, stream = false) {
  return {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
}

function extractCodexAccountId(accessToken: string) {
  if (!accessToken.trim()) return '';

  try {
    const segments = accessToken.split('.');
    if (segments.length < 2) return '';

    const base64 = segments[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = `${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`;
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as {
      'https://api.openai.com/auth'?: { chatgpt_account_id?: string };
    };

    return payload['https://api.openai.com/auth']?.chatgpt_account_id?.trim() || '';
  } catch {
    return '';
  }
}

function buildCodexHeaders(apiKey: string, stream = false) {
  const headers: Record<string, string> = {
    ...buildHeaders(apiKey, stream),
    'User-Agent': 'codex_cli_rs/0.0.0 (Open MedKit)',
    originator: 'codex_cli_rs',
  };

  const accountId = extractCodexAccountId(apiKey);
  if (accountId) {
    headers['ChatGPT-Account-ID'] = accountId;
  }

  return headers;
}

function getCodexAuthPath() {
  const explicit = process.env.HERMES_AUTH_PATH?.trim();
  if (explicit) return explicit;

  const homeDir = process.env.HOME?.trim() || '/root';
  return path.join(homeDir, '.hermes', 'auth.json');
}

function decodeJwtPayload(token: string) {
  const segments = token.split('.');
  if (segments.length < 2) return null;

  try {
    const base64 = segments[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = `${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`;
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: number };
  } catch {
    return null;
  }
}

function isAccessTokenExpiring(token: string, skewSeconds = CODEX_ACCESS_TOKEN_REFRESH_SKEW_SECONDS) {
  if (!token.trim()) return true;

  const payload = decodeJwtPayload(token);
  if (!payload?.exp) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  return payload.exp <= nowSeconds + skewSeconds;
}

async function readCodexAuthFile(): Promise<{ path: string; data: CodexAuthFile }> {
  const authPath = getCodexAuthPath();
  const raw = await readFile(authPath, 'utf8').catch((error) => {
    throw new Error(
      `Hermes Codex auth file not found at ${authPath}. Please mount your ~/.hermes/auth.json into the container or set HERMES_AUTH_PATH.`,
      { cause: error },
    );
  });

  const data = tryParseJson<CodexAuthFile>(raw);
  if (!data) {
    throw new Error(`Hermes Codex auth file at ${authPath} is not valid JSON.`);
  }

  return { path: authPath, data };
}

async function saveCodexTokens(authPath: string, data: CodexAuthFile, accessToken: string, refreshToken: string) {
  const nextData: CodexAuthFile = {
    ...data,
    providers: {
      ...data.providers,
      'openai-codex': {
        ...(data.providers?.['openai-codex'] || {}),
        tokens: {
          ...(data.providers?.['openai-codex']?.tokens || {}),
          access_token: accessToken,
          refresh_token: refreshToken,
          last_refresh: new Date().toISOString(),
        },
      },
    },
  };

  await writeFile(authPath, JSON.stringify(nextData, null, 2));
}

async function refreshCodexAccessToken(refreshToken: string) {
  const response = await fetch(CODEX_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CODEX_OAUTH_CLIENT_ID,
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as CodexRefreshResponse;

  if (!response.ok) {
    const nestedError = isRecord(payload.error) ? payload.error : null;
    const detail =
      (typeof payload.error === 'string' && payload.error) ||
      nestedError?.message ||
      payload.error_description ||
      payload.message ||
      `Codex token refresh failed with status ${response.status}`;

    throw new Error(detail);
  }

  if (!payload.access_token?.trim()) {
    throw new Error('Codex token refresh response did not include access_token.');
  }

  return {
    accessToken: payload.access_token.trim(),
    refreshToken: payload.refresh_token?.trim() || refreshToken,
  };
}

async function resolveCodexApiKey(explicitApiKey: string) {
  if (explicitApiKey.trim()) {
    return explicitApiKey.trim();
  }

  const { path: authPath, data } = await readCodexAuthFile();
  const tokens = data.providers?.['openai-codex']?.tokens;
  const accessToken = tokens?.access_token?.trim() || '';
  const refreshToken = tokens?.refresh_token?.trim() || '';

  if (accessToken && !isAccessTokenExpiring(accessToken)) {
    return accessToken;
  }

  if (refreshToken) {
    const refreshed = await refreshCodexAccessToken(refreshToken);
    await saveCodexTokens(authPath, data, refreshed.accessToken, refreshed.refreshToken);
    return refreshed.accessToken;
  }

  const poolToken = data.credential_pool?.['openai-codex']
    ?.map((entry) => entry.api_key || entry.access_token || entry.token || '')
    .find((value) => value.trim());

  if (poolToken?.trim()) {
    return poolToken.trim();
  }

  throw new Error(
    `Hermes Codex credentials were not found in ${authPath}. Run hermes auth or provide X-AI-Api-Key explicitly.`,
  );
}

async function resolveRuntimeConfig(c: Context<AiEnv>) {
  const aiProvider = c.get('aiProvider');
  const aiBaseUrl = c.get('aiBaseUrl');
  const aiModel = c.get('aiModel');
  const explicitApiKey = c.get('aiApiKey');
  const aiApiKey =
    aiProvider === 'openai-codex'
      ? await resolveCodexApiKey(explicitApiKey)
      : explicitApiKey;

  return { aiProvider, aiApiKey, aiBaseUrl, aiModel };
}

const JSON_MODE_RETRY_STATUSES = [400, 404, 415, 422];
const JSON_MODE_RETRY_PATTERN =
  /(response_format|json_object|unsupported|not support|invalid parameter|extra inputs)/i;

function shouldRetryWithoutJsonMode(status: number, errorDetail: string) {
  return JSON_MODE_RETRY_STATUSES.includes(status) && JSON_MODE_RETRY_PATTERN.test(errorDetail);
}

async function consumeSseText(response: Response) {
  if (!response.body) {
    throw new Error('AI service returned no response body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(trimmed.indexOf(':') + 1).trim();
      if (payload === '[DONE]') continue;
      accumulated += getStreamChunkText(payload);
    }
  }

  if (buffer.trim().startsWith('data:')) {
    const payload = buffer.trim().slice(buffer.trim().indexOf(':') + 1).trim();
    if (payload !== '[DONE]') {
      accumulated += getStreamChunkText(payload);
    }
  }

  return accumulated;
}

/**
 * Fetch a streaming response from the AI provider. If `jsonMode` is true and
 * the provider rejects it, automatically retries without json_object.
 * Returns the raw Response for the caller to consume the stream.
 */
export async function fetchStream(
  c: Context<AiEnv>,
  messages: ChatMessage[],
  jsonMode = true,
): Promise<Response> {
  const { aiProvider, aiApiKey, aiBaseUrl, aiModel } = await resolveRuntimeConfig(c);

  if (aiProvider === 'openai-codex') {
    return fetch(buildResponsesUrl(aiBaseUrl || DEFAULT_CODEX_BASE_URL), {
      method: 'POST',
      headers: buildCodexHeaders(aiApiKey, true),
      body: JSON.stringify(buildResponsesRequestBody(aiModel, messages, { stream: true })),
    });
  }

  const url = buildChatCompletionsUrl(aiBaseUrl);
  const headers = buildHeaders(aiApiKey, true);

  let response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildOpenAiRequestBody(aiModel, messages, { jsonMode, stream: true })),
  });

  if (!response.ok && jsonMode) {
    const errorDetail = await readAiErrorDetail(response);

    if (shouldRetryWithoutJsonMode(response.status, errorDetail)) {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiRequestBody(aiModel, messages, { stream: true })),
      });
    }
  }

  return response;
}

/**
 * Make a non-streaming AI call expecting JSON output. Retries without
 * json_object if the provider doesn't support it.
 */
export async function callAiJson<T>(
  c: Context<AiEnv>,
  messages: ChatMessage[],
) {
  const { aiProvider, aiApiKey, aiBaseUrl, aiModel } = await resolveRuntimeConfig(c);

  if (aiProvider === 'openai-codex') {
    const response = await fetch(buildResponsesUrl(aiBaseUrl || DEFAULT_CODEX_BASE_URL), {
      method: 'POST',
      headers: buildCodexHeaders(aiApiKey, true),
      body: JSON.stringify(buildResponsesRequestBody(aiModel, messages, { stream: true })),
    });

    if (!response.ok) {
      throw new Error(await readAiErrorDetail(response));
    }

    const raw = await consumeSseText(response);
    return { parsed: parseAiJsonResponse<T>(raw), raw };
  }

  const url = buildChatCompletionsUrl(aiBaseUrl);
  const headers = buildHeaders(aiApiKey);

  let response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildOpenAiRequestBody(aiModel, messages, { jsonMode: true })),
  });

  if (!response.ok) {
    const errorDetail = await readAiErrorDetail(response);

    if (shouldRetryWithoutJsonMode(response.status, errorDetail)) {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenAiRequestBody(aiModel, messages)),
      });
    }

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as ChatCompletionResponse;
      throw new Error(
        payload.error?.message || `AI request failed with status ${response.status}`,
      );
    }
  }

  const payload = (await response.json()) as ChatCompletionResponse;
  const raw = getContentText(payload);
  return { parsed: parseAiJsonResponse<T>(raw), raw };
}

/**
 * Make a non-streaming AI call returning raw text (no json_object mode).
 */
export async function callAiText(
  c: Context<AiEnv>,
  messages: ChatMessage[],
) {
  const { aiProvider, aiApiKey, aiBaseUrl, aiModel } = await resolveRuntimeConfig(c);

  if (aiProvider === 'openai-codex') {
    const response = await fetch(buildResponsesUrl(aiBaseUrl || DEFAULT_CODEX_BASE_URL), {
      method: 'POST',
      headers: buildCodexHeaders(aiApiKey, true),
      body: JSON.stringify(buildResponsesRequestBody(aiModel, messages, { stream: true })),
    });

    if (!response.ok) {
      throw new Error(await readAiErrorDetail(response));
    }

    return consumeSseText(response);
  }

  const response = await fetch(buildChatCompletionsUrl(aiBaseUrl), {
    method: 'POST',
    headers: buildHeaders(aiApiKey),
    body: JSON.stringify(buildOpenAiRequestBody(aiModel, messages)),
  });

  const payload = (await response.json()) as ChatCompletionResponse;

  if (!response.ok) {
    throw new Error(payload.error?.message || `AI request failed with status ${response.status}`);
  }

  return getContentText(payload);
}
