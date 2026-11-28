import { describe, expect, test } from "bun:test";
import { action, HttpError, v } from "@kiln-js/core";
import { createAppHandler } from "../src/app";
import type { ActionModuleRoute } from "../src/types";

const addTodo = action({ title: v.string().min(3, "Title needs 3 characters.") }, async (input) => ({
  id: 1,
  title: input.title,
}));

const conflict = action(async () => {
  throw new HttpError(409, "Already taken");
});

const todos: ActionModuleRoute = {
  file: "actions/todos.ts",
  load: async () => ({ addTodo, conflict, helper: async () => "not an action" }),
};

const handler = createAppHandler({
  routes: [],
  api: [],
  actions: [todos],
  assets: { head: "", entry: "" },
});

const id = (file: string, name: string) => encodeURIComponent(`${file}#${name}`);
const url = (name: string) => `http://localhost/__kiln/action/${id("actions/todos.ts", name)}`;

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(url("addTodo"), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("JSON calls", () => {
  test("runs the action and returns its value", async () => {
    const res = await handler(json({ title: "Buy milk" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 1, title: "Buy milk" });
  });

  test("invalid input is a 422 with per-field errors", async () => {
    const res = await handler(json({ title: "ab" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "Invalid input",
      errors: { title: "Title needs 3 characters." },
    });
  });

  test("an HttpError thrown by the action sets the status", async () => {
    const res = await handler(new Request(url("conflict"), { method: "POST", headers: { "content-type": "application/json" }, body: "null" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Already taken" });
  });

  test("an exported function that is not an action is not callable", async () => {
    const res = await handler(new Request(url("helper"), { method: "POST", headers: { "content-type": "application/json" }, body: "null" }));
    expect(res.status).toBe(404);
  });

  test("unknown files and names are 404", async () => {
    const badFile = await handler(
      new Request(`http://localhost/__kiln/action/${id("actions/nope.ts", "addTodo")}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      })
    );
    expect(badFile.status).toBe(404);

    const badName = await handler(new Request(url("missing"), { method: "POST", headers: { "content-type": "application/json" }, body: "null" }));
    expect(badName.status).toBe(404);
  });

  test("malformed JSON is a 400", async () => {
    const res = await handler(new Request(url("addTodo"), { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" }));
    expect(res.status).toBe(400);
  });

  test("a malformed action name is a 400, not a crash", async () => {
    const res = await handler(
      new Request("http://localhost/__kiln/action/%E0%A4%A", { method: "POST", headers: { "content-type": "application/json" }, body: "null" })
    );
    expect(res.status).toBe(400);
  });

  test("GET is a 405 with an allow header", async () => {
    const res = await handler(new Request(url("addTodo")));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  test("other content types are a 415", async () => {
    const res = await handler(new Request(url("addTodo"), { method: "POST", headers: { "content-type": "text/plain" }, body: "x" }));
    expect(res.status).toBe(415);
  });
});

describe("same-site checks", () => {
  test("a request from another origin is refused", async () => {
    const res = await handler(json({ title: "Buy milk" }, { origin: "https://evil.example" }));
    expect(res.status).toBe(403);
  });

  test("a request from this origin is allowed", async () => {
    const res = await handler(json({ title: "Buy milk" }, { origin: "http://localhost" }));
    expect(res.status).toBe(200);
  });

  test("a form without Origin needs Fetch Metadata saying same-origin", async () => {
    const body = new URLSearchParams({ title: "Buy milk" });
    const refused = await handler(
      new Request(url("addTodo"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })
    );
    expect(refused.status).toBe(403);

    const allowed = await handler(
      new Request(url("addTodo"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", referer: "http://localhost/todos" },
        body,
      })
    );
    expect(allowed.status).toBe(303);
  });
});

describe("HTML forms without JavaScript", () => {
  const form = (values: Record<string, string>, referer = "http://localhost/todos") =>
    new Request(url("addTodo"), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost",
        referer,
      },
      body: new URLSearchParams(values),
    });

  test("a successful form redirects back to the page", async () => {
    const res = await handler(form({ title: "Buy milk" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/todos");
  });

  test("a failed form redirects back with the first error", async () => {
    const res = await handler(form({ title: "ab" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/todos?actionError=Title+needs+3+characters.");
  });

  test("a referrer from another site is ignored", async () => {
    const res = await handler(form({ title: "Buy milk" }, "https://evil.example/phish"));
    expect(res.headers.get("location")).toBe("/");
  });
});
