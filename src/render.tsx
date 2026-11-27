// packages/server/src/render.tsx
import { renderToString } from "react-dom/server";
import { matchRoute, compose, RouteProvider, HeadProvider, type HeadSink } from "@kiln-js/core";
import type { KilnContext, RouteEntry } from "./types";
import { handleApi } from "./api";

const htmlHeaders = { "content-type": "text/html; charset=utf-8" };
const serialize = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function setTitle(template: string, title: string): string {
  const tag = `<title>${escapeHtml(title)}</title>`;
  return /<title>[\s\S]*?<\/title>/i.test(template)
    ? template.replace(/<title>[\s\S]*?<\/title>/i, () => tag)
    : template.replace("</head>", () => `${tag}\n</head>`);
}

export function createHandler(ctx: KilnContext) {
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const routes = await ctx.manifest();

    if (url.pathname === "/__kiln/data") {
      const match = matchRoute(routes, url.searchParams.get("path") ?? "/");
      if (!match?.route.load) return Response.json(null);
      const mod = await match.route.load();
      const data = mod.loader ? await mod.loader({ params: match.params, request }) : null;
      return Response.json(data ?? null);
    }

    if (ctx.api) {
      const apiResponse = await handleApi(request, url.pathname, await ctx.api());
      if (apiResponse) return apiResponse;
    }

    const match = matchRoute(routes, url.pathname);
    if (!match) {
      return new Response(await ctx.notFound(), { status: 404, headers: htmlHeaders });
    }

    const page = await renderRoute(match.route, match.params, request, url.pathname, ctx);
    return new Response(page, { status: 200, headers: htmlHeaders });
  };
}

async function renderRoute(
  route: RouteEntry,
  params: Record<string, string>,
  request: Request,
  pathname: string,
  ctx: KilnContext
): Promise<string> {
  const mod = route.load ? await route.load() : null;
  const data = mod?.loader ? await mod.loader({ params, request }) : null;

  const head: HeadSink = {};
  let appHtml = "";
  if (route.mode !== "client" && mod) {
    const layouts = await Promise.all(route.layouts.map((l) => l().then((m) => m.default)));
    const Page = mod.default;
    appHtml = renderToString(
      <HeadProvider value={head}>
        <RouteProvider value={{ pathname, params }}>
          {compose(<Page params={params} data={data} />, layouts)}
        </RouteProvider>
      </HeadProvider>
    );
  }

  const template = await ctx.template();
  const assets = await ctx.assets();
  const title = head.title ?? ctx.defaultTitle ?? "Kiln App";
  const boot = `window.__KILN__ = ${serialize({ mode: route.mode, pattern: route.pattern, data })};`;
  const script =
    route.mode === "server" ? "" : `<script type="module" src="${assets.entry}"></script>`;

  const page = template
    .replace("<!--kiln-head-->", () => assets.head)
    .replace("<!--kiln-app-->", () => appHtml)
    .replace("<!--kiln-data-->", () => `<script>${boot}</script>${script}`);

  return setTitle(page, title);
}