import { describe, expect, test } from 'bun:test';
import {
  ClaudeSubscriptionAuth,
  buildCredentialChildEnv,
  type ClaudeCredentialStore,
  type ClaudeCredentials,
} from '../src/claude-subscription-auth.js';

const NOW = 1_800_000_000_000;

function credentials(overrides: Partial<ClaudeCredentials['claudeAiOauth']> = {}): ClaudeCredentials {
  return {
    extraRootField: 'preserved',
    claudeAiOauth: {
      accessToken: 'access-old',
      refreshToken: 'refresh-old',
      expiresAt: NOW + 60 * 60_000,
      scopes: ['user:inference'],
      ...overrides,
    },
  };
}

class MemoryStore implements ClaudeCredentialStore {
  reads = 0;
  constructor(public value: ClaudeCredentials) {}
  async read(): Promise<ClaudeCredentials> {
    this.reads++;
    return structuredClone(this.value);
  }
}

describe('ClaudeSubscriptionAuth', () => {
  test('credential reader child receives only an allowlisted non-secret environment', () => {
    const env = buildCredentialChildEnv('tester');
    expect(Object.keys(env).sort()).toEqual([
      'HOME',
      'LANG',
      'LOGNAME',
      'PATH',
      'TMPDIR',
      'USER',
    ]);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.DISCORD_TOKEN).toBeUndefined();
  });

  test('returns a fresh token without mutating the shared Claude Code store', async () => {
    const store = new MemoryStore(credentials());
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });

    expect(await auth.getAccessToken()).toBe('access-old');
    expect(store.reads).toBe(1);
    expect('write' in store).toBe(false);
  });

  test('coalesces concurrent credential reads', async () => {
    const store = new MemoryStore(credentials());
    store.read = async () => {
      store.reads++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return structuredClone(store.value);
    };
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });

    expect(await Promise.all([
      auth.getAccessToken(),
      auth.getAccessToken(),
      auth.getAccessToken(),
    ])).toEqual(['access-old', 'access-old', 'access-old']);
    expect(store.reads).toBe(1);
  });

  test('fails early with a login instruction when the shared token is expiring', async () => {
    const store = new MemoryStore(credentials({ expiresAt: NOW + 30_000 }));
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });

    await expect(auth.getAccessToken()).rejects.toThrow('run `/login` in Claude Code');
  });

  test('401 reload bypasses an overlapping ordinary credential read', async () => {
    let markFirstReadStarted!: () => void;
    let releaseFirstRead!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => { markFirstReadStarted = resolve; });
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    const store = new MemoryStore(credentials());
    store.read = async () => {
      store.reads++;
      const snapshot = structuredClone(store.value);
      if (store.reads === 1) {
        markFirstReadStarted();
        await firstReadGate;
      }
      return snapshot;
    };
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });

    const ordinary = auth.getAccessToken();
    await firstReadStarted;
    store.value = credentials({
      accessToken: 'access-after-login',
      expiresAt: NOW + 2 * 60 * 60_000,
    });
    const reloaded = auth.reloadAccessToken('access-old');

    expect(await reloaded).toBe('access-after-login');
    expect(store.reads).toBe(2);
    releaseFirstRead();
    expect(await ordinary).toBe('access-old');
  });

  test('a 401 reload adopts a token changed by Claude Code login', async () => {
    const store = new MemoryStore(credentials());
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });
    expect(await auth.getAccessToken()).toBe('access-old');

    store.value = credentials({
      accessToken: 'access-after-login',
      refreshToken: 'refresh-after-login',
      expiresAt: NOW + 2 * 60 * 60_000,
    });

    expect(await auth.reloadAccessToken('access-old')).toBe('access-after-login');
    expect(store.reads).toBe(2);
  });

  test('a 401 does not retry with the same rejected token', async () => {
    const store = new MemoryStore(credentials());
    const auth = new ClaudeSubscriptionAuth({ store, now: () => NOW });
    expect(await auth.getAccessToken()).toBe('access-old');

    await expect(auth.reloadAccessToken('access-old')).rejects.toThrow(
      'credential was rejected and has not changed',
    );
    expect(store.reads).toBe(2);
  });
});
