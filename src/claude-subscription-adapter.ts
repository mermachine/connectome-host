// Reloading direct-Anthropic adapter for Claude Code subscription accounts.
//
// The underlying Membrane AnthropicAdapter correctly speaks OAuth Messages API
// but captures one bearer token at construction. This wrapper reloads that
// token from Claude Code's credential store and reconstructs the logging
// adapter only when the access token changes.

import {
  MembraneError,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderRequestOptions,
  type ProviderResponse,
  type StreamCallbacks,
} from '@animalabs/membrane';
import {
  LoggingAnthropicAdapter,
  type ProviderCallObserver,
  type ReasoningGetter,
} from './logging-adapter.js';
import {
  ClaudeSubscriptionAuth,
  type ClaudeAuthProvider,
} from './claude-subscription-auth.js';

export interface ClaudeSubscriptionAdapterConfig {
  authProvider?: ClaudeAuthProvider;
  /** Defaults explicitly to Anthropic, bypassing inherited ANTHROPIC_BASE_URL. */
  baseURL?: string;
  anthropicBetas?: string[];
  logPath: string;
  getReasoning?: ReasoningGetter;
  onCall?: ProviderCallObserver;
  /** Test seam; production uses LoggingAnthropicAdapter. */
  createAdapter?: (token: string) => LoggingAnthropicAdapter;
}

export class ClaudeSubscriptionAdapter implements ProviderAdapter {
  readonly name = 'anthropic';
  private readonly auth: ClaudeAuthProvider;
  private readonly createAdapter: (token: string) => LoggingAnthropicAdapter;
  private token: string | null = null;
  private delegate: LoggingAnthropicAdapter | null = null;

  onRefusal?: LoggingAnthropicAdapter['onRefusal'];

  constructor(config: ClaudeSubscriptionAdapterConfig) {
    this.auth = config.authProvider ?? new ClaudeSubscriptionAuth();
    const beta = ['oauth-2025-04-20', ...(config.anthropicBetas ?? [])].join(',');
    this.createAdapter = config.createAdapter ?? ((token) => new LoggingAnthropicAdapter(
      {
        authToken: token,
        apiKey: null,
        // Deliberately explicit: the subscription mode must remain direct even
        // if a service environment still contains ANTHROPIC_BASE_URL=Meridian.
        baseURL: config.baseURL ?? 'https://api.anthropic.com',
        defaultHeaders: { 'anthropic-beta': beta },
      },
      config.logPath,
      config.getReasoning,
      config.onCall,
    ));
  }

  supportsModel(modelId: string): boolean {
    return modelId.startsWith('claude-');
  }

  async complete(
    request: ProviderRequest,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    return this.withAuthRetry((adapter) => adapter.complete(request, options), options?.signal);
  }

  async stream(
    request: ProviderRequest,
    callbacks: StreamCallbacks,
    options?: ProviderRequestOptions,
  ): Promise<ProviderResponse> {
    return this.withAuthRetry((adapter) => adapter.stream(request, callbacks, options), options?.signal);
  }

  private async withAuthRetry<T>(
    call: (adapter: LoggingAnthropicAdapter) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const initial = await this.getDelegate();
    try {
      return await call(initial.adapter);
    } catch (error) {
      if (!this.isAuthError(error) || signal?.aborted) throw error;
      const replacementToken = await this.auth.reloadAccessToken(initial.token);
      return call(this.delegateForToken(replacementToken));
    }
  }

  private async getDelegate(): Promise<{ token: string; adapter: LoggingAnthropicAdapter }> {
    const token = await this.auth.getAccessToken();
    return { token, adapter: this.delegateForToken(token) };
  }

  private delegateForToken(token: string): LoggingAnthropicAdapter {
    if (!this.delegate || token !== this.token) {
      this.token = token;
      this.delegate = this.createAdapter(token);
    }
    // The host wires this callback after construction; keep reconstructed
    // delegates attached to the current callback.
    this.delegate.onRefusal = this.onRefusal;
    return this.delegate;
  }

  private isAuthError(error: unknown): boolean {
    return error instanceof MembraneError
      ? error.type === 'auth' || error.httpStatus === 401
      : error instanceof Error && /(?:\b401\b|authentication_error)/i.test(error.message);
  }
}
