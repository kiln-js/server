import { createHandler } from "./render";
import { defaultTemplate } from "./template";
import { withSecurity, type SecurityOptions } from "./security";
import type { ApiRoute, KilnAssets, RouteEntry, Specials } from "./types";

export interface AppOptions {
  routes?: RouteEntry[];
  api?: ApiRoute[];
  specials?: Specials;
  assets: KilnAssets;
  template?: string;
  notFound?: string;
  defaultTitle?: string;
  // CSRF and CORS for every request. Off by default, so existing forms keep working.
  security?: SecurityOptions;
}

const injected = <T>(key: string): T | undefined => (globalThis as Record<string, unknown>)[key] as T | undefined;

export function createAppHandler(options: AppOptions) {
  const routes = options.routes ?? injected<RouteEntry[]>("__KILN_ROUTES__");
  if (!routes) {
    throw new Error("No routes found. Pass createAppHandler({ routes, assets }) or run through the Kiln plugin.");
  }
  const api = options.api ?? injected<ApiRoute[]>("__KILN_API__") ?? [];
  const specials = options.specials ?? injected<Specials>("__KILN_SPECIALS__") ?? { errors: [], notFounds: [] };

  const handler = createHandler({
    manifest: async () => routes,
    api: async () => api,
    specials: async () => specials,
    template: async () => options.template ?? defaultTemplate,
    assets: async () => options.assets,
    notFound: async () => options.notFound ?? "<h1>404: Not found</h1>",
    defaultTitle: options.defaultTitle ?? "Kiln App",
  });

  return withSecurity(handler, options.security ?? {});
}