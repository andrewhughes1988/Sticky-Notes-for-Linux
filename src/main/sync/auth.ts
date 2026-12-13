/**
 * Microsoft sign-in for sync: Authorization Code + PKCE through the system browser and a loopback
 * redirect. MSAL Node builds the URL, redeems the code and keeps the token cache; the loopback
 * listener is ours so it binds 127.0.0.1 only, answers one request, and always shuts down (MSAL's
 * own listener waits forever if the user closes the tab). The token cache is sealed with the OS
 * keyring; without a keyring it is kept in memory only, so the user signs in again each launch.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  type AccountInfo,
  CryptoProvider,
  type ICachePlugin,
  InteractionRequiredAuthError,
  LogLevel,
  PublicClientApplication,
  type TokenCacheContext,
} from '@azure/msal-node';
import type { KeyringAdapter } from '../crypto';
import type { SyncAccount } from '../../shared/types';

/** "Sticky Notes for Linux" public client registration (personal + work/school accounts). */
export const DEFAULT_CLIENT_ID = 'ab8e92ee-aa5d-46e6-a313-2bf650fdbfc0';
const AUTHORITY = 'https://login.microsoftonline.com/common';
/**
 * Fully qualified, as Microsoft returns them; MSAL matches cached access tokens by scope string,
 * so mixing bare and prefixed scopes can miss a cached token and cost an extra refresh.
 */
export const SYNC_SCOPES = [
  'https://graph.microsoft.com/ShortNotes.ReadWrite',
  'https://graph.microsoft.com/User.Read',
];
const CACHE_FILE = 'msal-cache.bin';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUCCESS_PAGE =
  '<!DOCTYPE html><meta charset="utf-8"><title>Sticky Notes</title><p style="font:16px sans-serif">Signed in to Sticky Notes. You can close this tab.</p>';
const ERROR_PAGE =
  '<!DOCTYPE html><meta charset="utf-8"><title>Sticky Notes</title><p style="font:16px sans-serif">Sign-in did not complete. Return to Sticky Notes and try again.</p>';

export class SignInCancelledError extends Error {
  constructor() {
    super('Sign-in was cancelled.');
    this.name = 'SignInCancelledError';
  }
}

export class AuthRequiredError extends Error {
  constructor(cause?: unknown) {
    const reason =
      cause && typeof cause === 'object' && 'errorCode' in cause
        ? ` (${String((cause as { errorCode: unknown }).errorCode).slice(0, 100)})`
        : '';
    super(`Microsoft sign-in is required${reason}.`, { cause });
    this.name = 'AuthRequiredError';
  }
}

export interface AuthCodeResult {
  code: string;
  clientInfo: string;
}

export interface LoopbackListener {
  redirectUri: string;
  /**
   * Resolves with the authorization code and client_info (passed on to MSAL, as its own
   * interactive flow does); rejects on error, state mismatch or timeout.
   */
  code: Promise<AuthCodeResult>;
  close(): void;
}

/**
 * Listens on 127.0.0.1 (random port) for the single redirect that carries the authorization code.
 * The redirect URI names 127.0.0.1 rather than "localhost", which many systems resolve to ::1
 * first. Requests for other paths get 404; the first redirect to "/" settles the result and closes.
 */
export async function listenForAuthCode(
  expectedState: string,
  timeoutMs = SIGN_IN_TIMEOUT_MS
): Promise<LoopbackListener> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not start the sign-in listener.');
  }
  let timer: NodeJS.Timeout | undefined;
  const close = () => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  };
  const code = new Promise<AuthCodeResult>((resolve, reject) => {
    timer = setTimeout(() => {
      close();
      reject(new SignInCancelledError());
    }, timeoutMs);
    const onRequest: http.RequestListener = (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method !== 'GET' || url.pathname !== '/') {
        res.writeHead(404).end();
        return;
      }
      const returnedCode = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      const ok = !error && Boolean(returnedCode) && url.searchParams.get('state') === expectedState;
      res
        .writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
        })
        .end(ok ? SUCCESS_PAGE : ERROR_PAGE, close);
      if (ok) {
        resolve({ code: returnedCode!, clientInfo: url.searchParams.get('client_info') ?? '' });
      } else
        reject(
          error === 'access_denied' || !error
            ? new SignInCancelledError()
            : new Error(`Sign-in failed: ${error.slice(0, 100)}`)
        );
    };
    server.on('request', onRequest);
  });
  // The caller may stop awaiting (for example on app quit); never leave an unhandled rejection.
  code.catch(() => {});
  return { redirectUri: `http://127.0.0.1:${address.port}`, code, close };
}

export function resolveClientId(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.STICKY_NOTES_MS_CLIENT_ID?.trim();
  return override && GUID.test(override) ? override : DEFAULT_CLIENT_ID;
}

/** Persists the MSAL cache sealed by the OS keyring, or nowhere when no keyring is available. */
export function createSealedCachePlugin(
  cachePath: string,
  keyring: KeyringAdapter,
  onError: (error: unknown) => void
): ICachePlugin {
  // MSAL clears its in-memory cache before every silent lookup and reloads it through this plugin,
  // so without a keyring the plugin must hold the (unsealed) cache in memory itself; it is never
  // written to disk and is lost when the app quits.
  let memoryOnly: string | null = null;
  return {
    async beforeCacheAccess(context: TokenCacheContext) {
      if (!keyring.isAvailable()) {
        if (memoryOnly !== null) context.tokenCache.deserialize(memoryOnly);
        return;
      }
      try {
        const sealed = await fs.promises.readFile(cachePath, 'utf8');
        context.tokenCache.deserialize(keyring.unseal(sealed));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error);
      }
    },
    async afterCacheAccess(context: TokenCacheContext) {
      if (!context.cacheHasChanged) return;
      if (!keyring.isAvailable()) {
        memoryOnly = context.tokenCache.serialize();
        return;
      }
      const sealed = keyring.seal(context.tokenCache.serialize());
      const temp = `${cachePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(temp, sealed, { mode: 0o600 });
      await fs.promises.rename(temp, cachePath);
    },
  };
}

export interface SignedInAccount extends SyncAccount {
  homeAccountId: string;
  tenantId: string;
}

export interface AuthProvider {
  readonly sessionOnly: boolean;
  currentAccount(): Promise<SignedInAccount | null>;
  signIn(): Promise<SignedInAccount>;
  getAccessToken(forceRefresh: boolean): Promise<string>;
  signOut(): Promise<void>;
}

function toSignedIn(account: AccountInfo): SignedInAccount {
  return {
    homeAccountId: account.homeAccountId,
    tenantId: account.tenantId,
    name: (account.name || account.username || 'Microsoft account').slice(0, 200),
    username: (account.username || '').slice(0, 320),
  };
}

export class MsalAuthProvider implements AuthProvider {
  private readonly app: PublicClientApplication;
  private readonly cachePath: string;
  private pendingSignIn: Promise<SignedInAccount> | null = null;
  readonly sessionOnly: boolean;

  constructor(
    dataDir: string,
    keyring: KeyringAdapter,
    private readonly openBrowser: (url: string) => Promise<void>,
    onError: (error: unknown) => void,
    clientId = resolveClientId(),
    /** Set (STICKY_NOTES_DEBUG_AUTH=1) to log MSAL's own trace; personal data stays off. */
    private readonly debugLog: ((message: string) => void) | null = null
  ) {
    this.cachePath = path.join(dataDir, CACHE_FILE);
    this.sessionOnly = !keyring.isAvailable();
    this.app = new PublicClientApplication({
      auth: { clientId, authority: AUTHORITY },
      cache: { cachePlugin: createSealedCachePlugin(this.cachePath, keyring, onError) },
      system: debugLog
        ? {
            loggerOptions: {
              piiLoggingEnabled: false,
              logLevel: LogLevel.Verbose,
              loggerCallback: (_level, message) => debugLog(`MSAL ${message}`),
            },
          }
        : undefined,
    });
  }

  /** Debug only: how many entries of each kind the cache holds. Never logs keys or secrets. */
  private logCacheShape(when: string): void {
    if (!this.debugLog) return;
    const parsed = JSON.parse(this.app.getTokenCache().serialize()) as Record<string, object>;
    const shape = Object.fromEntries(
      Object.entries(parsed).map(([kind, entries]) => [kind, Object.keys(entries ?? {}).length])
    );
    this.debugLog(`Token cache ${when}: ${JSON.stringify(shape)}`);
  }

  private async account(): Promise<AccountInfo | null> {
    const accounts = await this.app.getTokenCache().getAllAccounts();
    return accounts[0] ?? null;
  }

  async currentAccount(): Promise<SignedInAccount | null> {
    const account = await this.account();
    return account ? toSignedIn(account) : null;
  }

  /** One interactive sign-in at a time; a second request joins the first. */
  signIn(): Promise<SignedInAccount> {
    this.pendingSignIn ??= this.interactiveSignIn().finally(() => {
      this.pendingSignIn = null;
    });
    return this.pendingSignIn;
  }

  private async interactiveSignIn(): Promise<SignedInAccount> {
    const { verifier, challenge } = await new CryptoProvider().generatePkceCodes();
    const state = crypto.randomUUID();
    const listener = await listenForAuthCode(state);
    try {
      const url = await this.app.getAuthCodeUrl({
        scopes: SYNC_SCOPES,
        redirectUri: listener.redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        state,
        prompt: 'select_account',
      });
      await this.openBrowser(url);
      const { code, clientInfo } = await listener.code;
      const result = await this.app.acquireTokenByCode({
        code,
        // Passed through as MSAL's own interactive flow does (it routes the token request).
        clientInfo,
        scopes: SYNC_SCOPES,
        redirectUri: listener.redirectUri,
        codeVerifier: verifier,
      });
      if (!result?.account) throw new Error('Sign-in returned no account.');
      const account = result.account;
      this.logCacheShape('after code redemption');
      // Prove the tokens are usable from the cache before dropping anything else.
      await this.app.acquireTokenSilent({ account, scopes: SYNC_SCOPES });
      // Keep exactly one account: drop any other cached account.
      const cache = this.app.getTokenCache();
      for (const other of await cache.getAllAccounts()) {
        if (other.homeAccountId !== account.homeAccountId) await cache.removeAccount(other);
      }
      return toSignedIn(account);
    } finally {
      listener.close();
    }
  }

  async getAccessToken(forceRefresh: boolean): Promise<string> {
    const account = await this.account();
    if (!account) throw new AuthRequiredError();
    try {
      const result = await this.app.acquireTokenSilent({
        account,
        scopes: SYNC_SCOPES,
        forceRefresh,
      });
      if (!result?.accessToken) throw new AuthRequiredError();
      return result.accessToken;
    } catch (error) {
      if (error instanceof InteractionRequiredAuthError) throw new AuthRequiredError(error);
      throw error;
    }
  }

  async signOut(): Promise<void> {
    const cache = this.app.getTokenCache();
    for (const account of await cache.getAllAccounts()) {
      await cache.removeAccount(account);
    }
    await fs.promises.rm(this.cachePath, { force: true });
  }
}
