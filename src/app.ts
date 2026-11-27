// packages/server/src/app.ts
import { createHandler } from "./render";
import { defaultTemplate } from "./template";
import type { ApiRoute, KilnAssets, RouteEntry } from "./types";

export interface AppOptions {
  routes?: RouteEntry[];
  api?: ApiRoute[];
  assets: KilnAssets;
  template?: string;
  notFound?: string;
  defaultTitle?: string;
}

function injectedRoutes(): RouteEntry[] {
  const routes = (globalThis as { __KILN_ROUTES__?: RouteEntry[] }).__KILN_ROUTES__;
  if (!routes) {
    throw new Error("No routes found. Pass createAppHandler({ routes, assets }) or run through the Kiln plugin.");
  }
  return routes;
}

export function createAppHandler(options: AppOptions) {
  const routes = options.routes ?? injectedRoutes();
  const api = options.api ?? (globalThis as { __KILN_API__?: ApiRoute[] }).__KILN_API__ ?? [];

  return createHandler({
    manifest: async () => routes,
    api: async () => api,
    template: async () => options.template ?? defaultTemplate,
    assets: async () => options.assets,
    notFound: async () => options.notFound ?? "<h1>404: Not found</h1>",
    defaultTitle: options.defaultTitle ?? "Kiln App",
  });
}