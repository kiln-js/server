import { createHandler } from "./render";
import { defaultTemplate } from "./template";
import { withSecurity, type SecurityOptions } from "./security";
import { ACTION_ENDPOINT, handleServerActionRequest } from "./actions";
import { composeMiddleware, type MiddlewareInput } from "./middleware";
import type { ActionModuleRoute, ApiRoute, KilnAssets, RouteEntry, Specials } from "./types";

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
  // Modules that call defineAction(). Loaded on the first action request.
  actions?: ActionModuleRoute[];
  // Runs before routing, in order. Each entry is a handler or a defineMiddleware() result.
  middleware?: MiddlewareInput[];
  // Serves /__kiln/image. Pass createImageHandler() from @kiln-js/image.
  image?: (request: Request) => Promise<Response>;
}

const IMAGE_ENDPOINT = "/__kiln/image";

const injected = <T>(key: string): T | undefined => (globalThis as Record<string, unknown>)[key] as T | undefined;

// Avoid `new URL` on the action check. The benchmark path is a plain GET page.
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

  const actionModules = options.actions ?? injected<ActionModuleRoute[]>("__KILN_ACTIONS__") ?? [];
  let actionsReady: Promise<void> | undefined;
  const loadActions = () => {
    actionsReady ??= Promise.all(actionModules.map((m) => m.load())).then(
      () => undefined,
      (error) => {
        actionsReady = undefined; // allow a retry after a failed import
        throw error;
      }
    );
    return actionsReady;
  };

  const routed = async (request: Request): Promise<Response> => {
    const path = pathnameOf(request.url);
    if (path === ACTION_ENDPOINT) {
      await loadActions();
      return handleServerActionRequest(request);
    }
    if (path === IMAGE_ENDPOINT) {
      if (!options.image) {
        return Response.json(
          { error: "Image optimization is not enabled. Pass image: createImageHandler() to createAppHandler." },
          { status: 404 }
        );
      }
      return options.image(request);
    }
    return handler(request);
  };

  const security = options.security ?? {};
  const hasSecurity = Boolean(security.cors || security.csrf);
  const core = hasSecurity ? withSecurity(routed, security) : routed;
  const middleware = options.middleware ?? [];
  if (middleware.length === 0) return core;
  return composeMiddleware(middleware, (request) => core(request));
}