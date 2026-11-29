import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { renderToReadableStream } from "react-dom/server.browser";
import {
  compose,
  HeadProvider,
  HttpError,
  IslandContext,
  matchRoute,
  RouteProvider,
  type HeadSink,
} from "@kiln-js/core";
import { handleApiRoute } from "./api";
import type { ApiRoute, KilnAssets, KilnContext, LayoutModule, PageModule, RouteEntry, SpecialRoute, Specials } from "./types";

const DATA_PATH = "/__kiln/data";
const HTML = "text/html; charset=utf-8";

const serialize = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const wantsJson = (request: Request) => (request.headers.get("accept") ?? "").includes("application/json");
const isDev = () => (globalThis as { __KILN_DEV__?: boolean }).__KILN_DEV__ === true;

// Resolves a loader once per handler. Dev rebuilds the handler after app/
// changes, so this does not freeze routes across reloads. A rejected load
// is forgotten so the next request can retry.
//
// The resolved VALUE is cached too, not just the promise. After the first
// request every lookup returns a plain value, so the hot path runs without
// allocating or awaiting promises for context that never changes.
function once<T>(load: () => T | Promise<T>): () => T | Promise<T> {
  let pending: Promise<T> | undefined;
  let value: T | undefined;
  let settled = false;
  return () => {
    if (settled) return value as T;
    if (!pending) {
      pending = Promise.resolve()
        .then(load)
        .then((v) => {
          value = v;
          settled = true;
          return v;
        })
        .catch((err) => {
          pending = undefined;
          throw err;
        });
    }
    return pending;
  };
}

// Page and layout modules were re-imported on every request. A cached dynamic
// import still walks the module registry on every call, which the CPU profile
// showed as ~15% of handler time. The resolved module is cached after the
// first load, so steady-state requests never touch the loader again.
interface ModuleEntry<T> {
  promise?: Promise<T>;
  mod?: T;
}
const moduleCache = new WeakMap<object, ModuleEntry<unknown>>();

function loadModule<T>(owner: object, load: () => Promise<T>): T | Promise<T> {
  let entry = moduleCache.get(owner) as ModuleEntry<T> | undefined;
  if (!entry) {
    entry = {};
    moduleCache.set(owner, entry);
  }
  if (entry.mod !== undefined) return entry.mod;
  if (!entry.promise) {
    entry.promise = load().then((m) => {
      entry.mod = m;
      entry.promise = undefined;
      return m;
    });
  }
  return entry.promise;
}

function isPromise(v: unknown): v is Promise<unknown> {
  return typeof (v as Promise<unknown> | null)?.then === "function";
}

// ---- Route indexes ----------------------------------------------------------
//
// matchRoute() walked every route and split the pathname on each call. With a
// static-route Map the common case (exact paths like "/" or "/about") is one
// lookup; only patterns holding :params or *splats go through segment matching.
interface RouteIndex<R extends { pattern: string }> {
  static: Map<string, R>;
  dynamic: R[];
}

function buildRouteIndex<R extends { pattern: string }>(routes: R[]): RouteIndex<R> {
  const index: RouteIndex<R> = { static: new Map(), dynamic: [] };
  for (const route of routes) {
    if (route.pattern.includes(":") || route.pattern.includes("*")) {
      index.dynamic.push(route);
      continue;
    }
    if (!index.static.has(route.pattern)) index.static.set(route.pattern, route);
  }
  return index;
}

function matchIndexed<R extends { pattern: string }>(
  index: RouteIndex<R>,
  pathname: string
): { route: R; params: Record<string, string> } | null {
  // Trailing slashes are insignificant on static paths, same as matchRoute().
  const key = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const staticRoute = index.static.get(key);
  if (staticRoute) return { route: staticRoute, params: {} };
  if (index.dynamic.length > 0) return matchRoute(index.dynamic, pathname);
  return null;
}

// ---- Per-handler runtime state ----------------------------------------------

interface RuntimeState {
  routeIndex: RouteIndex<RouteEntry> | null;
  apiIndex: RouteIndex<ApiRoute> | null;
  hasApiRoutes: boolean;
  docParts: DocumentParts | null;
  docAssets: KilnAssets | null;
  fallbackTitle: string;
  specials(): Specials | Promise<Specials>;
  notFound(): string | Promise<string>;
}

interface PageRender {
  route: RouteEntry;
  mod: PageModule;
  params: Record<string, string>;
  data: unknown;
  request: Request;
  pathname: string;
  head: HeadSink;
  islands: Set<string>;
}

// ---- Document assembly ------------------------------------------------------
//
// The template was rebuilt on every request with three String.replace calls
// plus a title regex — roughly 2µs and several allocations per request, about
// 15% of handler CPU. Instead the template is split ONCE around its
// placeholders; rendering a page is then five plain concatenations.
// Templates that don't use the standard placeholders keep the legacy path.

interface DocumentParts {
  head: string; // everything before the <title> tag
  headEnd1: string; // after the title tag, up to the end of assets.head
  headEnd2: string; // after assets.head, up to the app placeholder
  mid: string; // between the app placeholder and the data placeholder
  tail: string; // after the data placeholder
  titleTag: string; // pre-escaped fallback title
  custom: string | null; // whole template when it cannot be split
}

function splitDocument(template: string, assets: KilnAssets, fallbackTitle: string): DocumentParts {
  const withHead = template.replace("<!--kiln-head-->", () => assets.head);
  const titleTag = `<title>${escapeHtml(fallbackTitle)}</title>`;

  const titleMatch = /<title>[\s\S]*?<\/title>/i.exec(withHead);
  const appAt = withHead.indexOf("<!--kiln-app-->");
  const dataAt = withHead.indexOf("<!--kiln-data-->");
  if (!titleMatch || appAt === -1 || dataAt === -1 || dataAt < appAt) {
    return { head: "", headEnd1: "", headEnd2: "", mid: "", tail: "", titleTag, custom: withHead };
  }

  const titleStart = titleMatch.index;
  const titleEnd = titleStart + titleMatch[0].length;

  // Page head tags (<Meta>, <Head>) are injected right after the template's
  // own tags — at the end of the substituted <!--kiln-head--> placeholder —
  // so they land inside <head>, never in the body.
  const headCommentAt = template.indexOf("<!--kiln-head-->");
  const tagAt = headCommentAt === -1 ? titleEnd : headCommentAt + assets.head.length;

  return {
    head: withHead.slice(0, titleStart),
    headEnd1: withHead.slice(titleEnd, tagAt),
    headEnd2: withHead.slice(tagAt, appAt),
    mid: withHead.slice(appAt + "<!--kiln-app-->".length, dataAt),
    tail: withHead.slice(dataAt + "<!--kiln-data-->".length),
    titleTag,
    custom: null,
  };
}

// Pages that set their own title escape it per request; the common case —
// the fallback title — reuses the pre-escaped tag.
function titleTagFor(parts: DocumentParts, title: string | undefined, fallback: string): string {
  if (title === undefined || title === fallback) return parts.titleTag;
  return `<title>${escapeHtml(title)}</title>`;
}

function assemble(parts: DocumentParts, titleTag: string, appHtml: string, tail: string, headTags: string): string {
  return (
    parts.head + titleTag + parts.headEnd1 + headTags + parts.headEnd2 + appHtml + parts.mid + tail + parts.tail
  );
}

// Legacy path for templates without the standard placeholders.
function assembleFallback(
  template: string,
  assets: KilnAssets,
  parts: { appHtml: string; title: string; tail: string; headTags?: string }
): string {
  const withHead = template.replace("<!--kiln-head-->", () => assets.head + (parts.headTags ?? ""));
  const withApp = withHead.replace("<!--kiln-app-->", () => parts.appHtml);
  const withTail = withApp.replace("<!--kiln-data-->", () => parts.tail);
  return setTitle(withTail, parts.title);
}

function setTitle(template: string, title: string): string {
  const tag = `<title>${escapeHtml(title)}</title>`;
  return /<title>[\s\S]*?<\/title>/i.test(template)
    ? template.replace(/<title>[\s\S]*?<\/title>/i, () => tag)
    : template.replace("</head>", () => `${tag}\n</head>`);
}

export function createHandler(ctx: KilnContext) {
  const manifest = once(ctx.manifest);
  const api = ctx.api ? once(ctx.api) : undefined;
  const template = once(ctx.template);
  const assets = once(ctx.assets);
  const notFound = once(ctx.notFound);
  const specials = once(() => (ctx.specials ? ctx.specials() : { errors: [], notFounds: [] }));

  const rt: RuntimeState = {
    routeIndex: null,
    apiIndex: null,
    hasApiRoutes: false,
    docParts: null,
    docAssets: null,
    fallbackTitle: ctx.defaultTitle ?? "Kiln App",
    specials,
    notFound,
  };

  // Warm every context lookup once, on the first request. Steady-state
  // requests then run on plain values: no context promises, no per-request
  // template assembly. Route and layout modules are preloaded here too, so a
  // route's first hit costs the same as every other hit.
  async function warm(): Promise<void> {
    const [routes, tpl, asst, apiRoutes, specialList] = await Promise.all([
      manifest(),
      template(),
      assets(),
      api ? api() : Promise.resolve([]),
      specials(),
    ]);
    rt.routeIndex = buildRouteIndex(routes);
    rt.apiIndex = buildRouteIndex(apiRoutes);
    rt.hasApiRoutes = apiRoutes.length > 0;
    rt.docAssets = asst;
    rt.docParts = splitDocument(tpl, asst, rt.fallbackTitle);

    const loads: Promise<unknown>[] = [];
    for (const route of [...routes, ...apiRoutes, ...specialList.errors, ...specialList.notFounds]) {
      const load = (route as { load?: (() => Promise<unknown>) | null }).load;
      if (load) loads.push(Promise.resolve(loadModule(route as object, load)));
      for (const layout of (route as { layouts?: (() => Promise<unknown>)[] }).layouts ?? []) {
        loads.push(Promise.resolve(loadModule(layout as object, layout)));
      }
    }
    if (loads.length > 0) await Promise.all(loads);
    await Promise.all([notFound(), Promise.resolve()]);
  }

  let warmPromise: Promise<void> | null = null;
  const ensureWarm = (): Promise<void> => (warmPromise ??= warm());

  async function handle(request: Request): Promise<Response> {
    if (!rt.routeIndex) await ensureWarm();
    // One manual scan instead of `new URL(request.url)`, which was parsed in
    // three separate layers per request.
    const pathname = pathnameOf(request.url);
    try {
      return await dispatch(rt, request, pathname);
    } catch (err) {
      if (err instanceof HttpError) return httpErrorResponse(rt, err, request, pathname);
      throw err;
    }
  }

  // Exposed for embedders that want to pay the first-request cost up front.
  (handle as HandleWithWarmup).warm = ensureWarm;
  return handle;
}

export interface HandleWithWarmup {
  (request: Request): Promise<Response>;
  warm?: () => Promise<void>;
}

type PageResult = Response | Promise<Response>;

async function dispatch(rt: RuntimeState, request: Request, pathname: string): Promise<Response> {
  if (pathname === DATA_PATH) return dataResponse(rt, request);

  // API routes scan only their own index, and not at all when the app has no
  // API routes. Every page request used to walk the (usually empty) api list.
  if (rt.hasApiRoutes) {
    const apiMatch = matchIndexed(rt.apiIndex!, pathname);
    if (apiMatch) return handleApiIndexed(request, apiMatch);
  }

  const match = matchIndexed(rt.routeIndex!, pathname);
  if (!match) return notFoundResponse(rt, request, pathname);

  const route = match.route as RouteEntry;
  if (!route.load) return pageAfterModule(rt, request, pathname, route, match.params, null);
  const loaded = loadModule(route, route.load);
  const mod = isPromise(loaded) ? ((await loaded) as PageModule) : (loaded as PageModule);
  return pageAfterModule(rt, request, pathname, route, match.params, mod);
}

function pageAfterModule(
  rt: RuntimeState,
  request: Request,
  pathname: string,
  route: RouteEntry,
  params: Record<string, string>,
  mod: PageModule | null
): PageResult {
  if (request.method === "POST") return actionResponse(request, params, mod);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD, POST" } });
  }
  try {
    return pageResponse(rt, route, params, request, pathname, mod);
  } catch (err) {
    return errorPageOr(rt, err, request, pathname);
  }
}

async function handleApiIndexed(
  request: Request,
  match: { route: ApiRoute; params: Record<string, string> }
): Promise<Response> {
  const mod = await match.route.load();
  return handleApiRoute(request, match, mod);
}

async function dataResponse(rt: RuntimeState, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const target = new URL(url.searchParams.get("path") ?? "/", url.origin);
  const match = matchIndexed(rt.routeIndex!, target.pathname);
  if (!match?.route.load) return Response.json(null);

  const mod = await match.route.load();
  if (!mod.loader) return Response.json(null);

  const targetRequest = new Request(target, { method: "GET", headers: request.headers });
  const data = await mod.loader({ params: match.params, request: targetRequest });

  if (data instanceof Response) {
    const location = data.headers.get("location");
    if (location && data.status >= 300 && data.status < 400) return Response.json({ redirect: location });
    return data;
  }
  return Response.json(data ?? null);
}

async function pageResponse(
  rt: RuntimeState,
  route: RouteEntry,
  params: Record<string, string>,
  request: Request,
  pathname: string,
  mod: PageModule | null
): Promise<Response> {
  const parts = rt.docParts!;
  const data = mod?.loader ? await mod.loader({ params, request }) : null;
  if (data instanceof Response) return data;

  const head: HeadSink = {};
  const islands = new Set<string>();

  // Server pages stream: the shell goes out first, and deferred parts follow.
  if (route.mode === "server" && mod) {
    return streamPage(rt, { route, mod, params, data, request, pathname, head, islands });
  }

  const appHtml =
    route.mode !== "client" && mod
      ? renderToString(await buildTree(route, mod, params, data, pathname, head, islands))
      : "";

  const titleTag = titleTagFor(parts, head.title, rt.fallbackTitle);
  const tail = hydrationTail(route, data, islands.size > 0, rt.docAssets!);
  const headTags = head.tags ? head.tags.join("") : "";
  const page = parts.custom
    ? assembleFallback(parts.custom, rt.docAssets!, { appHtml, title: head.title ?? rt.fallbackTitle, tail, headTags })
    : assemble(parts, titleTag, appHtml, tail, headTags);

  const headers = new Headers({ "content-type": HTML });
  applyCachePolicy(headers, mod, request);
  if (request.method === "HEAD") headers.set("content-length", String(Buffer.byteLength(page)));
  return new Response(request.method === "HEAD" ? null : page, { status: 200, headers });
}

async function buildTree(
  route: RouteEntry,
  mod: PageModule,
  params: Record<string, string>,
  data: unknown,
  pathname: string,
  head: HeadSink,
  islands: Set<string>
) {
  // Layout modules are imported once and reused. Building a fresh
  // Promise.all(import()) chain on every page was more per-request overhead.
  const layouts: ComponentType<any>[] = [];
  for (const load of route.layouts) {
    const m = loadModule(load, load);
    const mod = isPromise(m) ? ((await m) as LayoutModule) : (m as LayoutModule);
    layouts.push(mod.default);
  }
  const Page = mod.default;
  return (
    <IslandContext.Provider value={islands}>
      <HeadProvider value={head}>
        <RouteProvider value={{ pathname, params }}>
          {compose(<Page params={params} data={data} />, layouts as ComponentType<any>[])}
        </RouteProvider>
      </HeadProvider>
    </IslandContext.Provider>
  );
}

async function streamPage(rt: RuntimeState, p: PageRender): Promise<Response> {
  const parts = rt.docParts!;
  const shell = await renderToReadableStream(
    await buildTree(p.route, p.mod, p.params, p.data, p.pathname, p.head, p.islands),
    { onError: (err: unknown) => console.error("[kiln] streaming error", err) }
  );

  // The title comes from the shell, so it is known now.
  const headTags = p.head.tags ? p.head.tags.join("") : "";
  const before =
    parts.head + titleTagFor(parts, p.head.title, rt.fallbackTitle) + parts.headEnd1 + headTags + parts.headEnd2;

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(before));
        const reader = shell.getReader();
        for (; ;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        const tail = hydrationTail(p.route, p.data, p.islands.size > 0, rt.docAssets!);
        controller.enqueue(encoder.encode(parts.mid + tail + parts.tail));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  const headers = new Headers({ "content-type": HTML });
  applyCachePolicy(headers, p.mod, p.request);
  return new Response(body, { status: 200, headers });
}

// Boot data and the client script. Server pages send nothing unless they contain islands.
// Universal pages send their data only for hydration, and only pages with islands skip page hydration.
//
// Pages without loader data and without islands always produce the same tail,
// so it is memoized per route. Every request for such a page used to pay a
// JSON.stringify plus string build.
const staticTailCache = new Map<string, string>();

function hydrationTail(route: RouteEntry, data: unknown, islands: boolean, assets: KilnAssets): string {
  if (route.mode === "server" && !islands) return "";
  const cacheable = data === null && !islands;
  const key = cacheable ? `${route.mode}|${route.pattern}|${assets.entry}` : "";
  if (cacheable) {
    const hit = staticTailCache.get(key);
    if (hit !== undefined) return hit;
  }
  const payload = {
    mode: route.mode,
    pattern: route.pattern,
    data: route.mode === "universal" ? data : null,
    islands,
  };
  const tail = `<script>window.__KILN__ = ${serialize(payload)};</script><script type="module" src="${assets.entry}"></script>`;
  if (cacheable && staticTailCache.size < 512) staticTailCache.set(key, tail);
  return tail;
}

function applyCachePolicy(headers: Headers, mod: PageModule | null, request: Request) {
  if (!mod || typeof mod.revalidate !== "number") return;
  headers.set("vary", "Cookie");
  if (request.headers.has("cookie")) {
    headers.set("cache-control", "private, no-store");
    return;
  }
  const seconds = Math.max(0, Math.floor(mod.revalidate));
  headers.set("cache-control", `public, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}`);
}

async function actionResponse(
  request: Request,
  params: Record<string, string>,
  mod: PageModule | null
): Promise<Response> {
  if (!mod?.action) return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });

  const result = await mod.action({ params, request });
  if (result instanceof Response) return result;
  if (wantsJson(request)) return Response.json(result ?? { ok: true });
  return new Response(null, { status: 303, headers: { location: url.pathname } });
}

// ---- Special pages: _not-found.tsx and _error.tsx --------------------------

async function renderSpecial(
  rt: RuntimeState,
  special: SpecialRoute,
  props: Record<string, unknown>,
  status: number,
  request: Request,
  pathname: string
): Promise<Response> {
  const parts = rt.docParts!;
  const mod = (await loadModule(special, special.load)) as PageModule;
  const layouts: ComponentType<any>[] = [];
  for (const load of special.layouts) {
    const m = loadModule(load, load);
    const layoutMod = isPromise(m) ? ((await m) as LayoutModule) : (m as LayoutModule);
    layouts.push(layoutMod.default);
  }
  const head: HeadSink = {};
  const Page = mod.default;
  const appHtml = renderToString(
    <HeadProvider value={head}>
      <RouteProvider value={{ pathname, params: {} }}>
        {compose(<Page {...props} />, layouts)}
      </RouteProvider>
    </HeadProvider>
  );
  const titleTag = titleTagFor(parts, head.title, rt.fallbackTitle);
  const headTags = head.tags ? head.tags.join("") : "";
  const page = parts.custom
    ? assembleFallback(parts.custom, rt.docAssets!, { appHtml, title: head.title ?? rt.fallbackTitle, tail: "", headTags })
    : assemble(parts, titleTag, appHtml, "", headTags);
  return new Response(request.method === "HEAD" ? null : page, {
    status,
    headers: { "content-type": HTML, "cache-control": "no-store" },
  });
}

async function notFoundResponse(rt: RuntimeState, request: Request, pathname: string): Promise<Response> {
  const list = (await rt.specials()) as Specials;
  const special = pickSpecial(list.notFounds, pathname);
  if (special) return renderSpecial(rt, special, {}, 404, request, pathname);
  return new Response(await rt.notFound(), { status: 404, headers: { "content-type": HTML } });
}

// An unexpected error in a page renders the nearest _error.tsx.
// In development the error goes to the overlay instead, so the stack stays visible.
async function errorPageOr(rt: RuntimeState, err: unknown, request: Request, pathname: string): Promise<Response> {
  if (err instanceof HttpError || isDev()) throw err;
  const list = (await rt.specials()) as Specials;
  const special = pickSpecial(list.errors, pathname);
  if (!special) throw err;

  const requestId = Math.random().toString(36).slice(2, 10);
  console.error(`[kiln] ${request.method} ${pathname} [${requestId}]`, err);
  return renderSpecial(
    rt,
    special,
    { status: 500, error: { message: "Internal Server Error", requestId } },
    500,
    request,
    pathname
  );
}

async function httpErrorResponse(
  rt: RuntimeState,
  err: HttpError,
  request: Request,
  pathname: string
): Promise<Response> {
  if (pathname.startsWith("/api/") || wantsJson(request)) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  if (err.status === 404) return notFoundResponse(rt, request, pathname);

  const body = `<!doctype html><meta charset="utf-8"><title>${err.status}</title><h1>${err.status}</h1><p>${escapeHtml(err.message)}</p>`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: err.status,
    headers: { "content-type": HTML, "cache-control": "no-store" },
  });
}

// Avoid `new URL` on the hot path. Reads just the pathname out of a URL string.
function pathnameOf(url: string): string {
  const proto = url.indexOf("://");
  const start = proto === -1 ? 0 : url.indexOf("/", proto + 3);
  if (start < 0) return "/";
  let stop = url.length;
  const q = url.indexOf("?", start);
  const h = url.indexOf("#", start);
  if (q !== -1) stop = q;
  if (h !== -1 && h < stop) stop = h;
  return url.slice(start, stop);
}

function pickSpecial(list: SpecialRoute[], pathname: string): SpecialRoute | null {
  return matchRoute(list, pathname)?.route ?? null;
}
