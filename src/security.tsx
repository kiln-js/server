// CSRF and CORS, applied to the whole app by createAppHandler.
//
// CSRF uses the double-submit pattern. The token is stored in an HttpOnly cookie
// and must also appear in the request, either as the _csrf form field or as the
// x-csrf-token header. Requests with a foreign Origin are refused.

const CSRF_COOKIE = "kiln_csrf";
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface CorsOptions {
    origins?: "*" | string[] | ((origin: string) => boolean);
    methods?: string[];
    headers?: string[];
    credentials?: boolean;
    maxAge?: number;
    // Path prefixes CORS applies to. Default: ["/api/"].
    paths?: string[];
}

export interface CsrfOptions {
    // Path prefixes that skip the check, for webhooks that POST from other services.
    exempt?: string[];
}

export interface SecurityOptions {
    cors?: CorsOptions | false | any;
    csrf?: CsrfOptions | boolean;
}

// Tokens generated for a request. Read through csrfToken(request), so pages can
// render them into forms, and withSecurity can set the cookie on the response.
const issued = new WeakMap<Request, string>();

function readCookie(request: Request, name: string): string | null {
    for (const part of (request.headers.get("cookie") ?? "").split(";")) {
        const [key, ...rest] = part.trim().split("=");
        if (key === name) return rest.join("=");
    }
    return null;
}

function randomToken(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Returns the token for this request. Use it in a loader and render it in the form:
//   return { csrf: csrfToken(request) };
//   <input type="hidden" name="_csrf" value={data.csrf} />
export function csrfToken(request: Request): string {
    const existing = issued.get(request) ?? readCookie(request, CSRF_COOKIE);
    if (existing) {
        issued.set(request, existing);
        return existing;
    }
    const fresh = randomToken();
    issued.set(request, fresh);
    return fresh;
}

function safeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

async function csrfValid(request: Request, url: URL): Promise<boolean> {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return false;

    const cookie = readCookie(request, CSRF_COOKIE);
    if (!cookie) return false;

    let sent = request.headers.get("x-csrf-token");
    if (!sent && /form/.test(request.headers.get("content-type") ?? "")) {
        // Clone, so the handler can still read the body.
        const form = await request.clone().formData().catch(() => null);
        sent = (form?.get("_csrf") as string | null) ?? null;
    }
    return !!sent && safeEqual(sent, cookie);
}

interface NormalizedCors {
    origins: "*" | string[] | ((origin: string) => boolean);
    methods: string[];
    headers?: string[];
    credentials: boolean;
    maxAge: number;
    paths: string[];
}

function normalizeCors(opts: CorsOptions): NormalizedCors {
    return {
        origins: opts.origins ?? "*",
        methods: opts.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        headers: opts.headers,
        credentials: opts.credentials ?? false,
        maxAge: opts.maxAge ?? 600,
        paths: opts.paths ?? ["/api/"],
    };
}

function originAllowed(origin: string, cors: NormalizedCors): boolean {
    const o = cors.origins;
    if (o === "*") return true;
    if (typeof o === "function") return o(origin);
    return o.includes(origin);
}

// CORS headers for a request. Empty when the origin is absent or not allowed.
function corsHeaders(request: Request, cors: NormalizedCors): Record<string, string> {
    const origin = request.headers.get("origin");
    if (!origin || !originAllowed(origin, cors)) return {};

    // A wildcard can't be combined with credentials, so the origin is echoed back instead.
    const allowOrigin = cors.origins === "*" && !cors.credentials ? "*" : origin;
    const headers: Record<string, string> = {
        "access-control-allow-origin": allowOrigin,
        vary: "Origin",
    };
    if (cors.credentials) headers["access-control-allow-credentials"] = "true";
    return headers;
}

function preflight(request: Request, cors: NormalizedCors): Response {
    const headers = corsHeaders(request, cors);
    if (!("access-control-allow-origin" in headers)) return new Response(null, { status: 403 });

    return new Response(null, {
        status: 204,
        headers: {
            ...headers,
            "access-control-allow-methods": cors.methods.join(", "),
            "access-control-allow-headers":
                cors.headers?.join(", ") ?? request.headers.get("access-control-request-headers") ?? "content-type",
            "access-control-max-age": String(cors.maxAge),
        },
    });
}

// Copies a response so headers can be changed. The body stream is kept, so streaming still works.
function withHeaders(response: Response, change: (headers: Headers) => void): Response {
    const headers = new Headers(response.headers);
    change(headers);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function withSecurity(
    handler: (request: Request) => Promise<Response>,
    options: SecurityOptions
): (request: Request) => Promise<Response> {
    const cors = options.cors ? normalizeCors(options.cors === true ? {} : options.cors) : null;
    const csrf = options.csrf ? { exempt: (options.csrf === true ? {} : options.csrf).exempt ?? [] } : null;

    // Nothing configured: hand the handler back untouched so requests skip a
    // wrapper and its per-request URL parse.
    if (!cors && !csrf) return handler;

    return async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        const corsPath = cors !== null && cors.paths.some((p) => url.pathname.startsWith(p));

        if (cors && corsPath && request.method === "OPTIONS" && request.headers.has("access-control-request-method")) {
            return preflight(request, cors);
        }

        if (csrf && UNSAFE.has(request.method) && !csrf.exempt.some((p) => url.pathname.startsWith(p))) {
            if (!(await csrfValid(request, url))) {
                return new Response("Forbidden: missing or invalid CSRF token", { status: 403 });
            }
        }

        let response = await handler(request);

        // First visit: set the cookie that matches the token the page rendered.
        if (csrf && issued.has(request) && !readCookie(request, CSRF_COOKIE)) {
            const token = issued.get(request)!;
            const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
            response = withHeaders(response, (h) =>
                h.append("set-cookie", `${CSRF_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${secure}`)
            );
        }

        if (cors && corsPath) {
            const headers = corsHeaders(request, cors);
            if (Object.keys(headers).length > 0) {
                response = withHeaders(response, (h) => {
                    for (const [key, value] of Object.entries(headers)) {
                        if (key === "vary") h.append(key, value);
                        else h.set(key, value);
                    }
                    if (cors.credentials) h.set("access-control-allow-credentials", "true");
                });
            }
        }

        return response;
    };
}

// A hidden input for forms that POST to actions or API routes.
export function CsrfField({ token }: { token: string }) {
    return <input type="hidden" name="_csrf" value={token} />;
}