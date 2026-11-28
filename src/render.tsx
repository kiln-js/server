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
import { handleApi } from "./api";
import type { KilnAssets, KilnContext, PageModule, RouteEntry, SpecialRoute, Specials } from "./types";

const DATA_PATH = "/__kiln/data";
const HTML = "text/html; charset=utf-8";
// Placeholders used while streaming. The document is split on them, so the
// shell can be sent before the body renders.
const MARK_APP = "%%KILN_APP%%";
const MARK_TAIL = "%%KILN_TAIL%%";

const serialize = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const wantsJson = (request: Request) => (request.headers.get("accept") ?? "").includes("application/json");
const isDev = () => (globalThis as { __KILN_DEV__?: boolean }).__KILN_DEV__ === true;

// Resolves a loader once per handler. Dev rebuilds the handler after app/
// changes, so this does not freeze routes across reloads. A rejected load
// is forgotten so the next request can retry.
function once<T>(load: () => T | Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(load)
        .catch((err) => {
          pending = undefined;
          throw err;
        });
    }
    return pending;
  };
}

interface PageRender {
  route: RouteEntry;
  mod: PageModule;
  params: Record<string, string>;
  data: unknown;
  request: Request;
  url: URL;
  head: HeadSink;
  islands: Set<string>;
  template: string;
  assets: KilnAssets;
  fallbackTitle: string;
}

export function createHandler(ctx: KilnContext) {
  const manifest = once(ctx.manifest);
  const api = ctx.api ? once(ctx.api) : undefined;
  const template = once(ctx.template);
  const assets = once(ctx.assets);
  const notFound = once(ctx.notFound);
  const specials = once(() => (ctx.specials ? ctx.specials() : { errors: [], notFounds: [] }));
  const frozen: KilnContext = { ...ctx, manifest, api, template, assets, notFound, specials };

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await dispatch(request, url, frozen);
    } catch (err) {
      if (err instanceof HttpError) return httpErrorResponse(err, request, url, frozen);
      throw err;
    }
  };
}

async function dispatch(request: Request, url: URL, ctx: KilnContext): Promise<Response> {
  const routes = await ctx.manifest();

  if (url.pathname === DATA_PATH) return dataResponse(request, url, routes);

  if (ctx.api) {
    const apiResponse = await handleApi(request, url.pathname, await ctx.api());
    if (apiResponse) return apiResponse;
  }

  const match = matchRoute(routes, url.pathname);
  if (!match) return notFoundResponse(request, url, ctx, await loadSpecials(ctx));

  const mod = match.route.load ? await match.route.load() : null;

  if (request.method === "POST") return actionResponse(request, url, match.params, mod);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD, POST" } });
  }

  try {
    return await pageResponse(match.route, match.params, request, url, ctx, mod);
  } catch (err) {
    return errorPageOr(err, request, url, ctx, await loadSpecials(ctx));
  }
}

async function loadSpecials(ctx: KilnContext): Promise<Specials> {
  return ctx.specials ? ctx.specials() : { errors: [], notFounds: [] };
}

function pickSpecial(list: SpecialRoute[], pathname: string): SpecialRoute | null {
  return matchRoute(list, pathname)?.route ?? null;
}

// Client navigation. The loader sees the target URL, and loader redirects come back
// as JSON so the browser can follow them itself.
async function dataResponse(request: Request, url: URL, routes: RouteEntry[]): Promise<Response> {
  const target = new URL(url.searchParams.get("path") ?? "/", url.origin);
  const match = matchRoute(routes, target.pathname);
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
  route: RouteEntry,
  params: Record<string, string>,
  request: Request,
  url: URL,
  ctx: KilnContext,
  mod: PageModule | null
): Promise<Response> {
  const data = mod?.loader ? await mod.loader({ params, request }) : null;
  if (data instanceof Response) return data;

  const [template, assets] = await Promise.all([ctx.template(), ctx.assets()]);
  const head: HeadSink = {};
  const islands = new Set<string>();
  const fallbackTitle = ctx.defaultTitle ?? "Kiln App";

  // Server pages stream: the shell goes out first, and deferred parts follow.
  if (route.mode === "server" && mod) {
    return streamPage({ route, mod, params, data, request, url, head, islands, template, assets, fallbackTitle });
  }

  const appHtml =
    route.mode !== "client" && mod
      ? renderToString(await buildTree(route, mod, params, data, url, head, islands))
      : "";

  const page = assemble(template, assets, {
    appHtml,
    title: head.title ?? fallbackTitle,
    tail: hydrationTail(route, data, islands.size > 0, assets),
  });

  const headers = new Headers({ "content-type": HTML });
  applyCachePolicy(headers, mod, request);
  return new Response(request.method === "HEAD" ? null : page, { status: 200, headers });
}

async function buildTree(
  route: RouteEntry,
  mod: PageModule,
  params: Record<string, string>,
  data: unknown,
  url: URL,
  head: HeadSink,
  islands: Set<string>
) {
  const layouts = await Promise.all(route.layouts.map((l) => l().then((m) => m.default)));
  const Page = mod.default;
  return (
    <IslandContext.Provider value={islands}>
      <HeadProvider value={head}>
        <RouteProvider value={{ pathname: url.pathname, params }}>
          {compose(<Page params={params} data={data} />, layouts)}
        </RouteProvider>
      </HeadProvider>
    </IslandContext.Provider>
  );
}

async function streamPage(p: PageRender): Promise<Response> {
  const shell = await renderToReadableStream(
    await buildTree(p.route, p.mod, p.params, p.data, p.url, p.head, p.islands),
    { onError: (err: unknown) => console.error("[kiln] streaming error", err) }
  );

  // The title comes from the shell, so it is known now.
  const doc = assemble(p.template, p.assets, {
    appHtml: MARK_APP,
    title: p.head.title ?? p.fallbackTitle,
    tail: MARK_TAIL,
  });
  const [before, after] = doc.split(MARK_APP) as [string, string];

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
        const tail = hydrationTail(p.route, p.data, p.islands.size > 0, p.assets);
        controller.enqueue(encoder.encode(after.replace(MARK_TAIL, () => tail)));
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

function assemble(
  template: string,
  assets: KilnAssets,
  parts: { appHtml: string; title: string; tail: string }
): string {
  const withHead = template.replace("<!--kiln-head-->", () => assets.head);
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

// Boot data and the client script. Server pages send nothing unless they contain islands.
// Universal pages send their data only for hydration, and only pages with islands skip page hydration.
function hydrationTail(route: RouteEntry, data: unknown, islands: boolean, assets: KilnAssets): string {
  if (route.mode === "server" && !islands) return "";
  const payload = {
    mode: route.mode,
    pattern: route.pattern,
    data: route.mode === "universal" ? data : null,
    islands,
  };
  return `<script>window.__KILN__ = ${serialize(payload)};</script><script type="module" src="${assets.entry}"></script>`;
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
  url: URL,
  params: Record<string, string>,
  mod: PageModule | null
): Promise<Response> {
  if (!mod?.action) return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });

  const result = await mod.action({ params, request });
  if (result instanceof Response) return result;
  if (wantsJson(request)) return Response.json(result ?? { ok: true });
  return new Response(null, { status: 303, headers: { location: url.pathname } });
}

// ---- Special pages: _not-found.tsx and _error.tsx --------------------------

async function renderSpecial(
  special: SpecialRoute,
  props: Record<string, unknown>,
  status: number,
  request: Request,
  url: URL,
  ctx: KilnContext
): Promise<Response> {
  const mod = await special.load();
  const layouts = await Promise.all(special.layouts.map((l) => l().then((m) => m.default)));
  const head: HeadSink = {};
  const Page = mod.default;
  const appHtml = renderToString(
    <HeadProvider value={head}>
      <RouteProvider value={{ pathname: url.pathname, params: {} }}>
        {compose(<Page {...props} />, layouts)}
      </RouteProvider>
    </HeadProvider>
  );
  const page = assemble(await ctx.template(), await ctx.assets(), {
    appHtml,
    title: head.title ?? ctx.defaultTitle ?? "Kiln App",
    tail: "",
  });
  return new Response(request.method === "HEAD" ? null : page, {
    status,
    headers: { "content-type": HTML, "cache-control": "no-store" },
  });
}

async function notFoundResponse(request: Request, url: URL, ctx: KilnContext, specials: Specials): Promise<Response> {
  const special = pickSpecial(specials.notFounds, url.pathname);
  if (special) return renderSpecial(special, {}, 404, request, url, ctx);
  return new Response(await ctx.notFound(), { status: 404, headers: { "content-type": HTML } });
}

// An unexpected error in a page renders the nearest _error.tsx.
// In development the error goes to the overlay instead, so the stack stays visible.
async function errorPageOr(
  err: unknown,
  request: Request,
  url: URL,
  ctx: KilnContext,
  specials: Specials
): Promise<Response> {
  if (err instanceof HttpError || isDev()) throw err;
  const special = pickSpecial(specials.errors, url.pathname);
  if (!special) throw err;

  const requestId = Math.random().toString(36).slice(2, 10);
  console.error(`[kiln] ${request.method} ${url.pathname} [${requestId}]`, err);
  return renderSpecial(special, { status: 500, error: { message: "Internal Server Error", requestId } }, 500, request, url, ctx);
}

async function httpErrorResponse(err: HttpError, request: Request, url: URL, ctx: KilnContext): Promise<Response> {
  if (url.pathname.startsWith("/api/") || wantsJson(request)) {
    return Response.json({ error: err.message }, { status: err.status });
  }
  if (err.status === 404) return notFoundResponse(request, url, ctx, await loadSpecials(ctx));

  const body = `<!doctype html><meta charset="utf-8"><title>${err.status}</title><h1>${err.status}</h1><p>${escapeHtml(err.message)}</p>`;
  return new Response(request.method === "HEAD" ? null : body, {
    status: err.status,
    headers: { "content-type": HTML, "cache-control": "no-store" },
  });
}