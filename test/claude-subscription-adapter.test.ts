import { describe, expect, test } from 'bun:test';
import {
  MembraneError,
  type ProviderRequest,
  type ProviderResponse,
} from '@animalabs/membrane';
import { ClaudeSubscriptionAdapter } from '../src/claude-subscription-adapter.js';
import type { ClaudeAuthProvider } from '../src/claude-subscription-auth.js';
import type { LoggingAnthropicAdapter } from '../src/logging-adapter.js';

const request: ProviderRequest = {
  model: 'claude-opus-4-6',
  messages: [],
  maxTokens: 128,
};

const success: ProviderResponse = {
  content: [{ type: 'text', text: 'ok' }],
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
  model: 'claude-opus-4-6',
  rawRequest: {},
  raw: {},
};

describe('ClaudeSubscriptionAdapter', () => {
  test('reuses the delegate while the access token is unchanged', async () => {
    const auth: ClaudeAuthProvider = {
      getAccessToken: async () => 'token-a',
      reloadAccessToken: async () => 'token-a',
    };
    const created: string[] = [];
    const adapter = new ClaudeSubscriptionAdapter({
      authProvider: auth,
      logPath: '/dev/null',
      createAdapter: (token) => {
        created.push(token);
        return {
          complete: async () => success,
          stream: async () => success,
        } as unknown as LoggingAnthropicAdapter;
      },
    });

    expect(await adapter.complete(request)).toBe(success);
    expect(await adapter.complete(request)).toBe(success);
    expect(created).toEqual(['token-a']);
  });

  test('reloads once and reconstructs the delegate after 401', async () => {
    const rejectedTokens: string[] = [];
    const auth: ClaudeAuthProvider = {
      getAccessToken: async () => 'token-old',
      reloadAccessToken: async (rejectedToken) => {
        rejectedTokens.push(rejectedToken);
        return 'token-new';
      },
    };
    const created: string[] = [];
    const adapter = new ClaudeSubscriptionAdapter({
      authProvider: auth,
      logPath: '/dev/null',
      createAdapter: (token) => {
        created.push(token);
        return {
          complete: async () => {
            if (token === 'token-old') {
              throw new MembraneError({
                type: 'auth',
                message: '401 authentication_error',
                retryable: false,
                httpStatus: 401,
                rawError: null,
              });
            }
            return success;
          },
          stream: async () => success,
        } as unknown as LoggingAnthropicAdapter;
      },
    });

    expect(await adapter.complete(request)).toBe(success);
    expect(rejectedTokens).toEqual(['token-old']);
    expect(created).toEqual(['token-old', 'token-new']);
  });

  test('a failed request retries its own token after a concurrent request observes login', async () => {
    let currentToken = 'token-old';
    const rejectedTokens: string[] = [];
    const auth: ClaudeAuthProvider = {
      getAccessToken: async () => currentToken,
      reloadAccessToken: async (rejectedToken) => {
        rejectedTokens.push(rejectedToken);
        if (currentToken === rejectedToken) throw new Error('token unchanged');
        return currentToken;
      },
    };
    let markOldRequestStarted!: () => void;
    let releaseOldRequest!: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => { markOldRequestStarted = resolve; });
    const oldRequestGate = new Promise<void>((resolve) => { releaseOldRequest = resolve; });
    const requestA = { ...request, maxTokens: 127 };
    const requestB = { ...request, maxTokens: 126 };
    const created: string[] = [];
    const adapter = new ClaudeSubscriptionAdapter({
      authProvider: auth,
      logPath: '/dev/null',
      createAdapter: (token) => {
        created.push(token);
        return {
          complete: async (seenRequest: ProviderRequest) => {
            if (seenRequest === requestA && token === 'token-old') {
              markOldRequestStarted();
              await oldRequestGate;
              throw new MembraneError({
                type: 'auth',
                message: '401 authentication_error',
                retryable: false,
                httpStatus: 401,
                rawError: null,
              });
            }
            return success;
          },
          stream: async () => success,
        } as unknown as LoggingAnthropicAdapter;
      },
    });

    const a = adapter.complete(requestA);
    await oldRequestStarted;
    currentToken = 'token-new';
    expect(await adapter.complete(requestB)).toBe(success);
    releaseOldRequest();
    expect(await a).toBe(success);
    expect(rejectedTokens).toEqual(['token-old']);
    expect(created).toEqual(['token-old', 'token-new']);
  });

  test('does not reload credentials for non-auth failures', async () => {
    let authCalls = 0;
    const auth: ClaudeAuthProvider = {
      getAccessToken: async () => {
        authCalls++;
        return 'token-a';
      },
      reloadAccessToken: async () => {
        throw new Error('must not reload for a non-auth failure');
      },
    };
    const failure = new MembraneError({
      type: 'context_length',
      message: 'too long',
      retryable: false,
      httpStatus: 400,
      rawError: null,
    });
    const adapter = new ClaudeSubscriptionAdapter({
      authProvider: auth,
      logPath: '/dev/null',
      createAdapter: () => ({
        complete: async () => { throw failure; },
        stream: async () => { throw failure; },
      }) as unknown as LoggingAnthropicAdapter,
    });

    await expect(adapter.complete(request)).rejects.toBe(failure);
    expect(authCalls).toBe(1);
  });
});
