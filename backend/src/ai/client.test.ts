import { afterEach, describe, expect, it, vi } from 'vitest';

import { callAiText, getStreamChunkText } from './client';

function createFakeContext(values: Record<string, string>) {
  return {
    get(key: string) {
      return values[key] ?? '';
    },
  } as any;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getStreamChunkText', () => {
  it('extracts text from chat-completions style chunks', () => {
    const payload = JSON.stringify({
      choices: [{ delta: { content: 'hello' } }],
    });

    expect(getStreamChunkText(payload)).toBe('hello');
  });

  it('extracts text from Codex responses chunks', () => {
    const payload = JSON.stringify({
      type: 'response.output_text.delta',
      delta: 'OK',
    });

    expect(getStreamChunkText(payload)).toBe('OK');
  });
});

describe('callAiText', () => {
  it('collects text from Codex responses SSE streams', async () => {
    const streamBody = [
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"你"}\n\n',
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"好"}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(streamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const text = await callAiText(
      createFakeContext({
        aiProvider: 'openai-codex',
        aiApiKey: 'test-token',
        aiBaseUrl: 'https://chatgpt.com/backend-api/codex',
        aiModel: 'gpt-5.4',
      }),
      [{ role: 'user', content: 'test' }],
    );

    expect(text).toBe('你好');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends Codex-specific headers for chatgpt.com backend', async () => {
    const payload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + 3600,
        'https://api.openai.com/auth': {
          chatgpt_account_id: 'acct_test_123',
        },
      }),
    ).toString('base64url');
    const jwt = `aaa.${payload}.bbb`;

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    await callAiText(
      createFakeContext({
        aiProvider: 'openai-codex',
        aiApiKey: jwt,
        aiBaseUrl: 'https://chatgpt.com/backend-api/codex',
        aiModel: 'gpt-5.4',
      }),
      [{ role: 'user', content: 'test' }],
    );

    const [, init] = fetchMock.mock.calls[0] ?? [];
    const headers = (init as RequestInit | undefined)?.headers as Record<string, string>;

    expect(headers.Authorization).toBe(`Bearer ${jwt}`);
    expect(headers.Accept).toBe('text/event-stream');
    expect(headers['User-Agent']).toContain('codex_cli_rs');
    expect(headers.originator).toBe('codex_cli_rs');
    expect(headers['ChatGPT-Account-ID']).toBe('acct_test_123');
  });
});
