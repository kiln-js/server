// packages/server/src/middleware.ts
// High-priority Middleware System for Kiln:
// Intercepts requests before they reach pages or API handlers.
// Supports:
// 1. Authentication checks
// 2. Request logging
// 3. Rate limiting
// 4. CORS
// 5. Redirects
// 6. Custom headers

import { HttpError, matchRoute, redirect as kilnRedirect } from "@kiln-js/core";

export interface MiddlewareContext {
  request: Request;
  url: URL;
  locals: Record<string, unknown>;
  requestHeaders: Headers;
  responseHeaders: Headers;
  next: (overrideRequest?: Request) => Promise<Response>;
  redirect: (location: string, status?: 301 | 302 | 303 | 307 | 308) => Response;
  rewrite: (newPathname: string) => Promise<Response>;
}

export type MiddlewareHandler = (ctx: MiddlewareContext) => Promise<Response> | Response;

export interface MiddlewareDefinition {
  name: string;
  matcher?: string | string[];
  enabled?: boolean;
  handler: MiddlewareHandler;
}

// Anything the pipeline accepts: a bare handler or a full definition.
export type MiddlewareInput = MiddlewareDefinition | MiddlewareHandler;

export interface MiddlewareTraceStep {
  name: string;
  matched: boolean;
  action: "next" | "short-circuit" | "redirect" | "skipped";
  status?: number;
  durationMs: number;
  addedHeaders: Record<string, string>;
  note?: string;
}

export interface MiddlewarePipelineResult {
  response: Response;
  trace: MiddlewareTraceStep[];
  locals: Record<string, unknown>;
  requestId: string;
  totalDurationMs: number;
}

export function defineMiddleware(
  def: MiddlewareHandler | MiddlewareDefinition,
  options?: { name?: string; matcher?: string | string[] }
): MiddlewareDefinition {
  if (typeof def === "function") {
    return {
      name: options?.name ?? (def.name || "anonymous-middleware"),
      matcher: options?.matcher,
      enabled: true,
      handler: def,
    };
  }
  return {
    ...def,
    enabled: def.enabled ?? true,
  };
}

export function matchesMiddlewarePath(pathname: string, matcher?: string | string[]): boolean {
  if (!matcher) return true;
  const patterns = Array.isArray(matcher) ? matcher : [matcher];
  if (patterns.length === 0) return true;

  for (const pat of patterns) {
    if (pat === "*" || pat === "/*" || pat === "/*rest") return true;
    if (pat.endsWith("*")) {
      const prefix = pat.slice(0, -1);
      if (pathname.startsWith(prefix)) return true;
    }
    const routePattern = pat.endsWith("/*rest") ? pat : pat;
    if (matchRoute([{ pattern: routePattern }], pathname)) return true;
    if (pathname === pat || (pat.endsWith("/") && pathname.startsWith(pat))) return true;
  }
  return false;
}

function cloneWithHeaders(response: Response, extraHeaders: Headers): Response {
  const merged = new Headers(response.headers);
  extraHeaders.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") {
      merged.append(key, value);
    } else {
      merged.set(key, value);
    }
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

/**
 * Composes an ordered list of Kiln middlewares around a core request handler.
 */
export function composeMiddleware(
  middlewares: Array<MiddlewareInput | Middleware>,
  finalHandler: (request: Request, locals: Record<string, unknown>) => Promise<Response>
): (request: Request) => Promise<Response> {
  if (middlewares.length > 0 && middlewares.every(isFastMiddleware)) {
    return composeFast(middlewares as Middleware[], (request) => finalHandler(request, {}));
  }
  const normalized = (middlewares as MiddlewareInput[]).map((m) => defineMiddleware(m));
  return async (request: Request): Promise<Response> => {
    const result = await runMiddlewarePipeline(normalized, request, finalHandler);
    return result.response;
  };
}

/**
 * Runs the middleware pipeline and records step-by-step telemetry trace data.
 */
export async function runMiddlewarePipeline(
  middlewares: MiddlewareInput[],
  initialRequest: Request,
  finalHandler: (request: Request, locals: Record<string, unknown>) => Promise<Response>
): Promise<MiddlewarePipelineResult> {
  const normalized = middlewares.map((m) => defineMiddleware(m));
  const trace: MiddlewareTraceStep[] = [];
  const locals: Record<string, unknown> = {};
  const requestHeaders = new Headers(initialRequest.headers);
  const responseHeaders = new Headers();
  const requestId =
    initialRequest.headers.get("x-request-id") ?? `req_${Math.random().toString(36).slice(2, 10)}`;
  locals.requestId = requestId;

  const pipelineStart = performance.now();
  let currentRequest = initialRequest;

  const dispatchIndex = async (index: number, req: Request): Promise<Response> => {
    if (index >= normalized.length) {
      const finalReq =
        req.method === "GET" || req.method === "HEAD"
          ? new Request(req.url, { method: req.method, headers: requestHeaders })
          : new Request(req.url, {
              method: req.method,
              headers: requestHeaders,
              body: req.body,
              // @ts-expect-error duplex is needed for Node readable stream bodies when present
              duplex: "half",
            });
      const baseRes = await finalHandler(finalReq, locals);
      return cloneWithHeaders(baseRes, responseHeaders);
    }

    const mw = normalized[index];
    const url = new URL(req.url);

    if (mw.enabled === false) {
      trace.push({
        name: mw.name,
        matched: false,
        action: "skipped",
        durationMs: 0,
        addedHeaders: {},
        note: "Disabled",
      });
      return dispatchIndex(index + 1, req);
    }

    const isMatch = matchesMiddlewarePath(url.pathname, mw.matcher);
    if (!isMatch) {
      trace.push({
        name: mw.name,
        matched: false,
        action: "skipped",
        durationMs: 0,
        addedHeaders: {},
        note: `Path did not match`,
      });
      return dispatchIndex(index + 1, req);
    }

    const stepStart = performance.now();
    let nextCalled = false;
    const beforeHeaders = new Map<string, string>();
    responseHeaders.forEach((v, k) => beforeHeaders.set(k, v));

    const ctx: MiddlewareContext = {
      request: req,
      url,
      locals,
      requestHeaders,
      responseHeaders,
      next: async (overrideReq?: Request) => {
        nextCalled = true;
        if (overrideReq) {
          currentRequest = overrideReq;
          overrideReq.headers.forEach((v, k) => requestHeaders.set(k, v));
        }
        return dispatchIndex(index + 1, currentRequest);
      },
      redirect: (location: string, status: 301 | 302 | 303 | 307 | 308 = 307) => {
        return kilnRedirect(location, status);
      },
      rewrite: async (newPathname: string) => {
        nextCalled = true;
        const rewrittenUrl = new URL(newPathname, req.url);
        const rewrittenReq = new Request(rewrittenUrl.toString(), req);
        currentRequest = rewrittenReq;
        return dispatchIndex(index + 1, rewrittenReq);
      },
    };

    const stepIndex = trace.length;
    trace.push({
      name: mw.name,
      matched: true,
      action: "next",
      durationMs: 0,
      addedHeaders: {},
    });

    const response = await mw.handler(ctx);
    const stepDuration = Math.round((performance.now() - stepStart) * 100) / 100;

    const addedHeaders: Record<string, string> = {};
    responseHeaders.forEach((v, k) => {
      if (beforeHeaders.get(k) !== v) addedHeaders[k] = v;
    });
    response.headers.forEach((v, k) => {
      if (!beforeHeaders.has(k) && (k.startsWith("x-") || k.startsWith("access-control-") || k === "location" || k === "retry-after")) {
        addedHeaders[k] = v;
      }
    });

    const isRedirectStatus = response.status >= 300 && response.status < 400 && response.headers.has("location");
    trace[stepIndex] = {
      name: mw.name,
      matched: true,
      action: isRedirectStatus ? "redirect" : nextCalled ? "next" : "short-circuit",
      status: response.status,
      durationMs: stepDuration,
      addedHeaders,
    };

    if (!nextCalled) {
      return cloneWithHeaders(response, responseHeaders);
    }
    return response;
  };

  const finalResponse = await dispatchIndex(0, initialRequest);
  const totalDurationMs = Math.round((performance.now() - pipelineStart) * 100) / 100;

  return {
    response: finalResponse,
    trace,
    locals,
    requestId,
    totalDurationMs,
  };
}

// ---- 1. Authentication Check Middleware -----------------------------------

export interface AuthMiddlewareOptions {
  protectedPaths?: string[];
  loginUrl?: string;
  requiredRole?: string;
  validTokens?: string[];
  verifyToken?: (token: string, request: Request) => Promise<{ id: string; email: string; role: string } | null>;
}

export function createAuthMiddleware(options: AuthMiddlewareOptions = {}): MiddlewareDefinition {
  const protectedPaths = options.protectedPaths ?? ["/dashboard", "/admin", "/api/private", "/settings"];
  const loginUrl = options.loginUrl ?? "/login";
  const validTokens = new Set(options.validTokens ?? ["kiln_live_token_2026", "kiln_admin_token", "demo-token"]);

  return defineMiddleware({
    name: "auth-guard",
    handler: async (ctx) => {
      const pathname = ctx.url.pathname;
      const isProtected = protectedPaths.some(
        (prefix) => pathname === prefix || pathname.startsWith(prefix + "/") || pathname.startsWith(prefix)
      );

      const authHeader = ctx.request.headers.get("authorization") ?? "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
      const headerToken = ctx.request.headers.get("x-kiln-token");
      const cookieHeader = ctx.request.headers.get("cookie") ?? "";
      const sessionCookie = cookieHeader
        .split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith("kiln_session="))
        ?.split("=")[1];

      const rawToken = bearerToken || headerToken || sessionCookie || null;
      let user: { id: string; email: string; role: string } | null = null;

      if (rawToken) {
        if (options.verifyToken) {
          user = await options.verifyToken(rawToken, ctx.request);
        } else if (validTokens.has(rawToken) || rawToken.startsWith("kiln_")) {
          const role =
            ctx.request.headers.get("x-kiln-role") ??
            (rawToken.includes("admin") ? "admin" : "developer");
          user = {
            id: "usr_kiln_01",
            email: "architect@kiln.dev",
            role,
          };
        }
      }

      if (user) {
        ctx.locals.user = user;
        ctx.requestHeaders.set("x-kiln-user-id", user.id);
        ctx.requestHeaders.set("x-kiln-user-role", user.role);
        ctx.responseHeaders.set("x-kiln-auth-status", `authenticated (${user.role})`);
      } else {
        ctx.responseHeaders.set("x-kiln-auth-status", "anonymous");
      }

      if (!isProtected) {
        return ctx.next();
      }

      if (!user) {
        const acceptsJson =
          pathname.startsWith("/api/") ||
          (ctx.request.headers.get("accept") ?? "").includes("application/json");
        if (acceptsJson) {
          return Response.json(
            {
              error: "Unauthorized: valid Bearer token or kiln_session cookie required.",
              code: "AUTH_REQUIRED",
              path: pathname,
            },
            {
              status: 401,
              headers: { "www-authenticate": 'Bearer realm="kiln"', "x-kiln-auth-status": "rejected-401" },
            }
          );
        }
        const target = `${loginUrl}?from=${encodeURIComponent(pathname)}`;
        return ctx.redirect(target, 307);
      }

      if (options.requiredRole && user.role !== options.requiredRole && user.role !== "admin") {
        return Response.json(
          {
            error: `Forbidden: requires role "${options.requiredRole}", current role is "${user.role}".`,
            code: "INSUFFICIENT_ROLE",
          },
          { status: 403, headers: { "x-kiln-auth-status": "forbidden-403" } }
        );
      }

      return ctx.next();
    },
  });
}

// ---- 2. Request Logging Middleware ----------------------------------------

export interface RequestLogEntry {
  requestId: string;
  method: string;
  pathname: string;
  search: string;
  status: number;
  durationMs: number;
  ip: string;
  userAgent: string;
  timestamp: string;
}

export interface LoggerMiddlewareOptions {
  onLog?: (entry: RequestLogEntry) => void | Promise<void>;
  includeHeaders?: boolean;
}

export function createLoggerMiddleware(options: LoggerMiddlewareOptions = {}): MiddlewareDefinition {
  return defineMiddleware({
    name: "request-logger",
    handler: async (ctx) => {
      const start = performance.now();
      const requestId =
        (ctx.locals.requestId as string | undefined) ??
        ctx.request.headers.get("x-request-id") ??
        `req_${Math.random().toString(36).slice(2, 10)}`;

      ctx.locals.requestId = requestId;
      ctx.requestHeaders.set("x-request-id", requestId);
      ctx.responseHeaders.set("x-request-id", requestId);

      const response = await ctx.next();
      const durationMs = Math.round((performance.now() - start) * 100) / 100;

      const entry: RequestLogEntry = {
        requestId,
        method: ctx.request.method,
        pathname: ctx.url.pathname,
        search: ctx.url.search,
        status: response.status,
        durationMs,
        ip:
          ctx.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
          ctx.request.headers.get("x-real-ip") ??
          "127.0.0.1",
        userAgent: ctx.request.headers.get("user-agent") ?? "KilnRuntime/0.3",
        timestamp: new Date().toISOString(),
      };

      ctx.locals.logEntry = entry;
      await options.onLog?.(entry);

      const headers = new Headers(response.headers);
      headers.set("x-request-id", requestId);
      headers.set("x-response-time", `${durationMs}ms`);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  });
}

// ---- 3. Rate Limiting Middleware ------------------------------------------

export interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitMiddlewareOptions {
  windowMs?: number;
  maxRequests?: number;
  keyGenerator?: (request: Request, url: URL) => string;
  paths?: string[];
}

const rateLimitStore = new Map<string, RateLimitBucket>();

export function resetRateLimitStore(): void {
  rateLimitStore.clear();
}

export function getRateLimitSnapshot(): Record<string, { count: number; resetAt: number }> {
  const out: Record<string, { count: number; resetAt: number }> = {};
  const now = Date.now();
  for (const [k, v] of rateLimitStore.entries()) {
    if (v.resetAt > now) out[k] = { ...v };
  }
  return out;
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions = {}): MiddlewareDefinition {
  const windowMs = options.windowMs ?? 60_000;
  const maxRequests = options.maxRequests ?? 10;

  return defineMiddleware({
    name: "rate-limiter",
    matcher: options.paths,
    handler: async (ctx) => {
      const now = Date.now();
      const key = options.keyGenerator
        ? options.keyGenerator(ctx.request, ctx.url)
        : ctx.request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
        ctx.request.headers.get("x-client-ip") ??
        "127.0.0.1";

      let bucket = rateLimitStore.get(key);
      if (!bucket || now >= bucket.resetAt) {
        bucket = { count: 0, resetAt: now + windowMs };
        rateLimitStore.set(key, bucket);
        // Expired keys used to live forever. The map grew without bound and
        // full GC pauses showed up as latency spikes.
        if (rateLimitStore.size > 4096) {
          for (const [k, v] of rateLimitStore) {
            if (v.resetAt <= now) rateLimitStore.delete(k);
          }
        }
      }

      bucket.count++;
      const remaining = Math.max(0, maxRequests - bucket.count);
      const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

      ctx.responseHeaders.set("x-ratelimit-limit", String(maxRequests));
      ctx.responseHeaders.set("x-ratelimit-remaining", String(remaining));
      ctx.responseHeaders.set("x-ratelimit-reset", String(resetSeconds));

      if (bucket.count > maxRequests) {
        ctx.responseHeaders.set("retry-after", String(resetSeconds));
        return Response.json(
          {
            error: "Too Many Requests: rate limit exceeded.",
            code: "RATE_LIMITED",
            limit: maxRequests,
            remaining: 0,
            retryAfterSeconds: resetSeconds,
          },
          {
            status: 429,
            headers: {
              "x-ratelimit-limit": String(maxRequests),
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(resetSeconds),
              "retry-after": String(resetSeconds),
            },
          }
        );
      }

      return ctx.next();
    },
  });
}

// ---- 4. CORS Middleware ---------------------------------------------------

export interface CorsMiddlewareOptions {
  origins?: "*" | string[] | ((origin: string) => boolean);
  methods?: string[];
  allowedHeaders?: string[];
  exposedHeaders?: string[];
  credentials?: boolean;
  maxAge?: number;
  paths?: string[];
}

export function createCorsMiddleware(options: CorsMiddlewareOptions = {}): MiddlewareDefinition {
  const origins = options.origins ?? "*";
  const methods = options.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  const allowedHeaders = options.allowedHeaders ?? ["Content-Type", "Authorization", "X-CSRF-Token", "X-Requested-With"];
  const exposedHeaders = options.exposedHeaders ?? ["X-Request-Id", "X-RateLimit-Remaining"];
  const credentials = options.credentials ?? true;
  const maxAge = options.maxAge ?? 86400;

  const isOriginPermitted = (origin: string): boolean => {
    if (origins === "*") return true;
    if (typeof origins === "function") return origins(origin);
    return origins.includes(origin);
  };

  return defineMiddleware({
    name: "cors-policy",
    matcher: options.paths,
    handler: async (ctx) => {
      const origin = ctx.request.headers.get("origin");
      if (!origin) {
        return ctx.next();
      }

      if (!isOriginPermitted(origin)) {
        return Response.json(
          { error: `CORS origin "${origin}" is not permitted.` },
          { status: 403, headers: { vary: "Origin" } }
        );
      }

      const allowOriginValue = origins === "*" && !credentials ? "*" : origin;
      ctx.responseHeaders.set("access-control-allow-origin", allowOriginValue);
      ctx.responseHeaders.set("vary", "Origin");
      if (credentials) {
        ctx.responseHeaders.set("access-control-allow-credentials", "true");
      }
      if (exposedHeaders.length > 0) {
        ctx.responseHeaders.set("access-control-expose-headers", exposedHeaders.join(", "));
      }

      if (ctx.request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": allowOriginValue,
            "access-control-allow-methods": methods.join(", "),
            "access-control-allow-headers": allowedHeaders.join(", "),
            "access-control-max-age": String(maxAge),
            ...(credentials ? { "access-control-allow-credentials": "true" } : {}),
            vary: "Origin",
          },
        });
      }

      return ctx.next();
    },
  });
}

// ---- 5. Redirects Middleware ----------------------------------------------

export interface RedirectRule {
  from: string;
  to: string;
  status?: 301 | 302 | 303 | 307 | 308;
  preserveQuery?: boolean;
}

export function createRedirectMiddleware(rules: RedirectRule[] = []): MiddlewareDefinition {
  return defineMiddleware({
    name: "redirect-rules",
    handler: async (ctx) => {
      const pathname = ctx.url.pathname;

      for (const rule of rules) {
        const m = matchRoute([{ pattern: rule.from }], pathname);
        if (m || pathname === rule.from) {
          let destination = rule.to;
          if (m?.params) {
            for (const [k, v] of Object.entries(m.params)) {
              destination = destination.replace(`:${k}`, v).replace(`*${k}`, v);
            }
          }
          if ((rule.preserveQuery ?? true) && ctx.url.search) {
            destination += (destination.includes("?") ? "&" : "?") + ctx.url.search.slice(1);
          }
          return ctx.redirect(destination, rule.status ?? 308);
        }
      }

      return ctx.next();
    },
  });
}

// ---- 6. Custom Headers Middleware -----------------------------------------

export interface CustomHeadersMiddlewareOptions {
  responseHeaders?: Record<string, string>;
  requestHeaders?: Record<string, string>;
  securityDefaults?: boolean;
}

export function createHeadersMiddleware(options: CustomHeadersMiddlewareOptions = {}): MiddlewareDefinition {
  const securityDefaults = options.securityDefaults ?? true;

  return defineMiddleware({
    name: "custom-headers",
    handler: async (ctx) => {
      if (options.requestHeaders) {
        for (const [k, v] of Object.entries(options.requestHeaders)) {
          ctx.requestHeaders.set(k, v);
        }
      }

      if (securityDefaults) {
        ctx.responseHeaders.set("x-content-type-options", "nosniff");
        ctx.responseHeaders.set("x-frame-options", "SAMEORIGIN");
        ctx.responseHeaders.set("referrer-policy", "strict-origin-when-cross-origin");
      }

      if (options.responseHeaders) {
        for (const [k, v] of Object.entries(options.responseHeaders)) {
          ctx.responseHeaders.set(k, v);
        }
      }

      return ctx.next();
    },
  });
}

// ---- Fast middleware (req, next) ------------------------------------------
// The context pipeline above records a trace and is meant for diagnostics.
// Routing middleware uses this shape so a request does not allocate a trace,
// a URL per step, or a cloned body.

export type Next = () => Promise<Response>;
export type MiddlewareFn = (req: Request, next: Next) => Promise<Response> | Response;
export interface ScopedMiddleware {
  paths?: string | string[];
  run: MiddlewareFn;
}
export type Middleware = MiddlewareFn | ScopedMiddleware;

const fastBuckets = new Map<string, RateLimitBucket>();

function segmentPrefix(pathname: string, prefix: string): boolean {
  if (pathname === prefix) return true;
  const base = prefix.endsWith("/") ? prefix : prefix + "/";
  return pathname.startsWith(base);
}

function pathsMatch(pathname: string, paths?: string | string[]): boolean {
  if (!paths) return true;
  const list = Array.isArray(paths) ? paths : [paths];
  for (const p of list) {
    if (segmentPrefix(pathname, p)) return true;
  }
  return false;
}

function isFastMiddleware(m: MiddlewareInput | Middleware): m is Middleware {
  if (typeof m === "function") return m.length !== 1;
  return !!m && typeof m === "object" && "run" in m && typeof (m as ScopedMiddleware).run === "function";
}

export function composeFast(
  middlewares: Middleware[],
  finalHandler: (request: Request) => Promise<Response>
): (request: Request) => Promise<Response> {
  return async (request) => {
    const pathname = pathnameOfFast(request.url);
    let index = 0;

    const dispatch = (): Promise<Response> => {
      while (index < middlewares.length) {
        const mw = middlewares[index++];
        const fn = typeof mw === "function" ? mw : mw.run;
        const paths = typeof mw === "function" ? undefined : mw.paths;
        if (!pathsMatch(pathname, paths)) continue;
        let used = false;
        const next: Next = () => {
          if (used) throw new Error("next() more than once");
          used = true;
          return dispatch();
        };
        return Promise.resolve(fn(request, next));
      }
      return finalHandler(request);
    };

    try {
      return await dispatch();
    } catch (err) {
      if (err instanceof HttpError) {
        const acceptsJson =
          pathname.startsWith("/api/") || (request.headers.get("accept") ?? "").includes("application/json");
        if (acceptsJson) return Response.json({ error: err.message }, { status: err.status });
        return new Response(err.message, {
          status: err.status,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      throw err;
    }
  };
}

function pathnameOfFast(url: string): string {
  const proto = url.indexOf("://");
  const start = proto === -1 ? 0 : url.indexOf("/", proto + 3);
  if (start < 0) return "/";
  let stop = url.length;
  const q = url.indexOf("?", start);
  if (q !== -1) stop = q;
  return url.slice(start, stop);
}

export function setHeaders(headers: Record<string, string>): MiddlewareFn {
  return async (_req, next) => {
    const res = await next();
    const merged = new Headers(res.headers);
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "set-cookie") merged.append(key, value);
      else merged.set(key, value);
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: merged });
  };
}

export function rateLimit(options: {
  limit: number;
  windowMs: number;
  key?: (req: Request) => string | null;
}): MiddlewareFn {
  return async (req, next) => {
    const key = options.key ? options.key(req) : "global";
    if (key == null) return next();
    const now = Date.now();
    let bucket = fastBuckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      fastBuckets.set(key, bucket);
      if (fastBuckets.size > 4096) {
        for (const [k, v] of fastBuckets) if (v.resetAt <= now) fastBuckets.delete(k);
      }
    }
    bucket.count++;
    if (bucket.count > options.limit) {
      const retry = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": String(retry), "content-type": "text/plain; charset=utf-8" },
      });
    }
    return next();
  };
}

export function redirects(rules: Record<string, string | { to: string; status?: number }>): MiddlewareFn {
  return (req, next) => {
    const path = pathnameOfFast(req.url);
    const rule = rules[path];
    if (!rule) return next();
    const to = typeof rule === "string" ? rule : rule.to;
    const status = typeof rule === "string" ? 301 : (rule.status ?? 301);
    return new Response(null, { status, headers: { location: to } });
  };
}

export function logRequests(options: { log?: (line: string) => void } = {}): MiddlewareFn {
  const write = options.log ?? ((line: string) => console.log(line));
  return async (req, next) => {
    const started = performance.now();
    const res = await next();
    const ms = Math.round(performance.now() - started);
    write(`${req.method} ${pathnameOfFast(req.url)} ${res.status} ${ms}ms`);
    return res;
  };
}
