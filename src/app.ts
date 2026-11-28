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
    if (new URL(request.url).pathname === ACTION_ENDPOINT) {
      await loadActions();
      return handleServerActionRequest(request);
    }
    return handler(request);
  };

  const secured = withSecurity(routed, options.security ?? {});
  const middleware = options.middleware ?? [];
  if (middleware.length === 0) return secured;
  return composeMiddleware(middleware, (request) => secured(request));
}