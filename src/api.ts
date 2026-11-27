// packages/server/src/api.ts
import { matchRoute } from "@kiln-js/core";
import type { ApiContext, ApiRoute } from "./types";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

// Returns null when no API route matches, so the page router can take over.
export async function handleApi(
  request: Request,
  pathname: string,
  routes: ApiRoute[]
): Promise<Response | null> {
  const match = matchRoute(routes, pathname);
  if (!match) return null;

  const mod = await match.route.load();
  const method = request.method.toUpperCase();

  let handler = mod[method];
  if (!handler && method === "HEAD") handler = mod.GET;

  if (typeof handler !== "function") {
    const allow = METHODS.filter((m) => typeof mod[m] === "function");
    return Response.json(
      { error: `Method ${method} not allowed` },
      { status: 405, headers: { allow: allow.join(", ") } }
    );
  }

  const ctx: ApiContext = { params: match.params, request };
  const result = await (handler as (c: ApiContext) => unknown)(ctx);

  if (result instanceof Response) return result;
  if (result === undefined) return new Response(null, { status: 204 });
  return Response.json(result);
}