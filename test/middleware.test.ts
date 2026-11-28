import { describe, expect, test } from "bun:test";
import { HttpError } from "@kiln-js/core";
import { createAppHandler } from "../src/app";
import { logRequests, rateLimit, redirects, setHeaders, type Middleware } from "../src/middleware";

const assets = { head: "", entry: "" };

// An app with one API route, so middleware has something to wrap.
function app(middleware: Middleware[] | unknown[], hits: { count: number } = { count: 0 }) {
  const handler = createAppHandler({
    routes: [],
    api: [
      {
        pattern: "/api/hello",
        load: async () => ({
          GET: () => {
            hits.count++;
            return Response.json({ message: "hi" });
          },
        }),
      },
    ],
    middleware: middleware as Parameters<typeof createAppHandler>[0]["middleware"],
    assets,
  });
  return { handler, hits };
}

const get = (handler: (r: Request) => Promise<Response>, path: string, init?: RequestInit) =>
  handler(new Request(`http://localhost${path}`, init));

describe("middleware order and short-circuit", () => {
  test("runs outer to inner and passes the response back out", async () => {
    const order: string[] = [];
    const { handler } = app([
      async (_req, next) => {
        order.push("a-in");
        const res = await next();
        order.push("a-out");
        return res;
      },
      async (_req, next) => {
        order.push("b-in");
        const res = await next();
        order.push("b-out");
        return res;
      },
    ]);

    const res = await get(handler, "/api/hello");
    expect(res.status).toBe(200);
    expect(order).toEqual(["a-in", "b-in", "b-out", "a-out"]);
  });

  test("a response returned without next() skips the route", async () => {
    const { handler, hits } = app([() => new Response("nope", { status: 401 })]);

    const res = await get(handler, "/api/hello");
    expect(res.status).toBe(401);
    expect(hits.count).toBe(0);
  });

  test("an HttpError thrown in middleware becomes a response", async () => {
    const { handler } = app([
      () => {
        throw new HttpError(403, "Members only");
      },
    ]);

    const json = await get(handler, "/api/hello");
    expect(json.status).toBe(403);
    expect(await json.json()).toEqual({ error: "Members only" });
  });

  test("calling next() twice is an error", async () => {
    const { handler } = app([async (_req, next) => {
      await next();
      return next();
    }]);

    await expect(get(handler, "/api/hello")).rejects.toThrow("next() more than once");
  });
});

describe("path scoping", () => {
  test("paths match whole segments only", async () => {
    let calls = 0;
    const { handler } = app([
      {
        paths: "/api/hello",
        run: async (_req, next) => {
          calls++;
          return next();
        },
      },
    ]);

    await get(handler, "/api/hello");
    await get(handler, "/api/hello/extra");
    await get(handler, "/api/hellooo");
    expect(calls).toBe(2);
  });
});

describe("built-in middleware", () => {
  test("setHeaders adds headers and keeps every set-cookie", async () => {
    const { handler } = app([
      setHeaders({ "x-frame-options": "DENY" }),
      async (_req, next) => {
        const res = await next();
        const headers = new Headers(res.headers);
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response(res.body, { status: res.status, headers });
      },
    ]);

    const res = await get(handler, "/api/hello");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(await res.json()).toEqual({ message: "hi" });
  });

  test("rateLimit returns 429 with retry-after once the limit is passed", async () => {
    const { handler, hits } = app([rateLimit({ limit: 2, windowMs: 60_000, key: () => "client-1" })]);

    expect((await get(handler, "/api/hello")).status).toBe(200);
    expect((await get(handler, "/api/hello")).status).toBe(200);
    const blocked = await get(handler, "/api/hello");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(hits.count).toBe(2);
  });

  test("rateLimit counts keys separately and skips when the key is null", async () => {
    const { handler } = app([
      rateLimit({
        limit: 1,
        windowMs: 60_000,
        key: (req) => (req.headers.get("x-client") === "skip" ? null : req.headers.get("x-client")),
      }),
    ]);

    expect((await get(handler, "/api/hello", { headers: { "x-client": "a" } })).status).toBe(200);
    expect((await get(handler, "/api/hello", { headers: { "x-client": "b" } })).status).toBe(200);
    expect((await get(handler, "/api/hello", { headers: { "x-client": "a" } })).status).toBe(429);
    expect((await get(handler, "/api/hello", { headers: { "x-client": "skip" } })).status).toBe(200);
    expect((await get(handler, "/api/hello", { headers: { "x-client": "skip" } })).status).toBe(200);
  });

  test("redirects send a permanent redirect for mapped paths", async () => {
    const { handler } = app([redirects({ "/old": "/new", "/gone": { to: "/home", status: 302 } })]);

    const moved = await get(handler, "/old");
    expect(moved.status).toBe(301);
    expect(moved.headers.get("location")).toBe("/new");

    const found = await get(handler, "/gone");
    expect(found.status).toBe(302);
    expect(found.headers.get("location")).toBe("/home");
  });

  test("logRequests writes one line with method, path and status", async () => {
    const lines: string[] = [];
    const { handler } = app([logRequests({ log: (line) => lines.push(line) })]);

    await get(handler, "/api/hello");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^GET \/api\/hello 200 \d+ms$/);
  });
});
