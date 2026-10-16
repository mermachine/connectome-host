// Read-only Claude Code subscription credential loading.
//
// Claude Code is the sole owner of the shared OAuth profile. Connectome reads
// its current access token but never refreshes or persists credentials, avoiding
// cross-process refresh-token rotation races. When the token expires or is
// rejected, the operator refreshes it with Claude Code's `/login` command.

import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, platform, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

const DEFAULT_CLAUDE_DIR = join(homedir(), '.claude');
const DEFAULT_KEYCHAIN_SERVICE = 'Claude Code-credentials';
const DEFAULT_EXPIRY_BUFFER_MS = 5 * 60_000;

export interface ClaudeOauthCredentials extends Record<string, unknown> {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshTokenExpiresAt?: number;
}

export interface ClaudeCredentials extends Record<string, unknown> {
  claudeAiOauth: ClaudeOauthCredentials;
}

export interface ClaudeCredentialStore {
  read(): Promise<ClaudeCredentials | null>;
}

export interface ClaudeAuthProvider {
  getAccessToken(): Promise<string>;
  /** Reload after a 401 and require a token different from that failed request. */
  reloadAccessToken(rejectedToken: string): Promise<string>;
}

export interface ClaudeSubscriptionAuthConfig {
  store?: ClaudeCredentialStore;
  now?: () => number;
  expiryBufferMs?: number;
  claudeConfigDir?: string;
}

function asCredentials(value: unknown): ClaudeCredentials | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const root = value as Record<string, unknown>;
  const oauth = root.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) return null;
  const record = oauth as Record<string, unknown>;
  if (typeof record.accessToken !== 'string' || record.accessToken.length === 0) return null;
  if (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) return null;
  return value as ClaudeCredentials;
}

function parseStoredCredentials(raw: string): ClaudeCredentials | null {
  const trimmed = raw.trim();
  for (const text of [trimmed, Buffer.from(trimmed, 'hex').toString('utf8')]) {
    try {
      const credentials = asCredentials(JSON.parse(text));
      if (credentials) return credentials;
    } catch {
      // Try the other storage representation.
    }
  }
  return null;
}

function keychainServiceFor(configDir: string): string {
  if (resolve(configDir) === resolve(DEFAULT_CLAUDE_DIR)) return DEFAULT_KEYCHAIN_SERVICE;
  const suffix = createHash('sha256').update(resolve(configDir)).digest('hex').slice(0, 8);
  return `${DEFAULT_KEYCHAIN_SERVICE}-${suffix}`;
}

/** Minimal environment for trusted credential-reader subprocesses. */
export function buildCredentialChildEnv(account: string): NodeJS.ProcessEnv {
  return {
    HOME: homedir(),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    USER: account,
    LOGNAME: account,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
  };
}

export function createClaudeCredentialStore(
  claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || DEFAULT_CLAUDE_DIR,
): ClaudeCredentialStore {
  const configDir = resolve(claudeConfigDir);
  return platform() === 'darwin'
    ? createMacosCredentialStore(keychainServiceFor(configDir))
    : createFileCredentialStore(join(configDir, '.credentials.json'));
}

function createMacosCredentialStore(service: string): ClaudeCredentialStore {
  const account = userInfo().username;
  return {
    async read() {
      try {
        const { stdout } = await execFile('/usr/bin/security', [
          'find-generic-password', '-s', service, '-a', account, '-w',
        ], {
          timeout: 5_000,
          env: buildCredentialChildEnv(account),
        });
        const credentials = parseStoredCredentials(stdout);
        if (!credentials) throw new Error('credential value is not Claude OAuth JSON');
        return credentials;
      } catch (error) {
        throw new Error(`Unable to read Claude Code credentials from macOS Keychain (${service})`, {
          cause: error,
        });
      }
    },
  };
}

function createFileCredentialStore(path: string): ClaudeCredentialStore {
  return {
    async read() {
      try {
        const credentials = asCredentials(JSON.parse(await readFile(path, 'utf8')));
        if (!credentials) throw new Error('credential file is not Claude OAuth JSON');
        return credentials;
      } catch (error) {
        throw new Error(`Unable to read Claude Code credentials from ${path}`, { cause: error });
      }
    },
  };
}

export class ClaudeSubscriptionAuth implements ClaudeAuthProvider {
  private readonly store: ClaudeCredentialStore;
  private readonly now: () => number;
  private readonly expiryBufferMs: number;
  private readPromise: Promise<string> | null = null;

  constructor(config: ClaudeSubscriptionAuthConfig = {}) {
    this.store = config.store ?? createClaudeCredentialStore(config.claudeConfigDir);
    this.now = config.now ?? Date.now;
    this.expiryBufferMs = config.expiryBufferMs ?? DEFAULT_EXPIRY_BUFFER_MS;
  }

  async getAccessToken(): Promise<string> {
    return this.readCurrentToken();
  }

  async reloadAccessToken(rejectedToken: string): Promise<string> {
    // A 401 recovery must not join an ordinary in-flight read: it needs a new
    // store observation made after the failed request, scoped to that request's
    // exact bearer token.
    const token = await this.loadToken();
    if (token === rejectedToken) {
      throw new Error(
        'Claude Code OAuth credential was rejected and has not changed; run `/login` in Claude Code',
      );
    }
    return token;
  }

  private async loadToken(): Promise<string> {
    const credentials = await this.store.read();
    if (!credentials) throw new Error('Claude Code credentials were not found');
    const oauth = credentials.claudeAiOauth;
    if (oauth.expiresAt - this.now() <= this.expiryBufferMs) {
      throw new Error('Claude Code OAuth credential is expired or expiring; run `/login` in Claude Code');
    }
    return oauth.accessToken;
  }

  private async readCurrentToken(): Promise<string> {
    if (this.readPromise) return this.readPromise;
    const current = this.loadToken();
    this.readPromise = current;
    try {
      return await current;
    } finally {
      if (this.readPromise === current) this.readPromise = null;
    }
  }
}
