// The package ships no types. Only what this service uses.
declare module 'oidc-provider' {
  import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';

  export interface CookieOptions {
    path?: string;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'lax' | 'strict' | 'none';
    maxAge?: number;
  }
  /** Koa's context, with `oidc` on the provider's own routes. */
  export interface Context {
    req: IncomingMessage;
    res: ServerResponse;
    method: string;
    path: string;
    url: string;
    status: number;
    type: string;
    body: unknown;
    ip: string;
    get(name: string): string;
    set(name: string, value: string): void;
    redirect(url: string): void;
    cookies: {
      get(name: string): string | undefined;
      set(name: string, value: string | null, options: CookieOptions): void;
    };
    oidc: {
      route: string;
      client?: Client;
      session?: Session;
      params?: Record<string, string | undefined>;
      entities: { AuthorizationCode?: { authTime: number; amr?: string[] } };
    };
  }
  export type Middleware = (ctx: Context, next: () => Promise<void>) => Promise<void>;

  export interface Payload {
    [key: string]: unknown;
    exp?: number;
    uid?: string;
    grantId?: string;
  }
  export interface Adapter {
    upsert(id: string, payload: Payload, expiresIn?: number): Promise<void>;
    find(id: string): Promise<Payload | undefined>;
    findByUid(uid: string): Promise<Payload | undefined>;
    findByUserCode(code: string): Promise<Payload | undefined>;
    consume(id: string): Promise<void>;
    destroy(id: string): Promise<void>;
    revokeByGrantId(grantId: string): Promise<void>;
  }
  interface Client {
    clientId: string;
    clientName?: string;
  }
  export interface Session {
    id: string;
    uid: string;
    accountId?: string;
    loginTs?: number;
    amr?: string[];
    loginAccount(details: { accountId: string; amr: string[] }): void;
    grantIdFor(clientId: string): string | undefined;
    save(ttl: number): Promise<string>;
    destroy(): Promise<void>;
  }
  interface Grant {
    addOIDCScope(scope: string): void;
    save(): Promise<string>;
  }
  interface Interaction {
    uid: string;
    params: { client_id: string };
  }

  export class Provider {
    constructor(issuer: string, configuration: Record<string, unknown>);
    proxy: boolean;
    maxIpsCount: number;
    Session: {
      new (): Session;
      get(ctx: Context): Promise<Session>;
      findByUid(uid: string): Promise<Session | undefined>;
    };
    Grant: {
      new (owner: { accountId: string; clientId: string }): Grant;
      find(id: string): Promise<Grant | undefined>;
    };
    cookieName(type: 'session' | 'interaction' | 'resume'): string;
    interactionDetails(req: IncomingMessage, res: ServerResponse): Promise<Interaction>;
    /** Stores the result and returns the address that continues the login. */
    interactionResult(
      req: IncomingMessage,
      res: ServerResponse,
      result: { login: { accountId: string; amr: string[] } },
      options: { mergeWithLastSubmission: boolean },
    ): Promise<string>;
    use(middleware: Middleware): this;
    callback(): RequestListener;
    on(event: 'server_error', listener: (ctx: Context, error: Error) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
  }
  export const errors: Record<'InvalidGrant' | 'SessionNotFound', new (message?: string) => Error>;
  export const interactionPolicy: { base(): unknown[] & { remove(prompt: string): void } };
}
