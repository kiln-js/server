import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { Head, Meta, Title } from "@kiln-js/core";
import { createAppHandler } from "../src/app";
import type { RouteEntry } from "../src/types";

// A page that uses the three head components, the way <kiln:title>, <kiln:meta> and <kiln:head> compile to.
const About = {
  default: () =>
    createElement(
      "main",
      null,
      createElement(Title, null, "About us"),
      createElement(Meta, { name: "description", content: "Who we are" }),
      createElement(Meta, { property: "og:title", content: "About" }),
      createElement(
        Head,
        null,
        createElement("link", { rel: "canonical", href: "https://example.com/about" }),
        createElement("link", { rel: "icon", href: "/favicon.ico", "data-kiln-key": "icon" })
      ),
      createElement("h1", null, "About")
    ),
};

const routes: RouteEntry[] = [{ pattern: "/about", mode: "universal", load: async () => About as never, layouts: [] }];

async function render(path: string) {
  const handler = createAppHandler({ routes, assets: { head: "", entry: "/app.js" }, security: {} });
  return handler(new Request(`http://localhost${path}`));
}

describe("head tags on the server", () => {
  test("title, meta and head elements all land in <head>", async () => {
    const html = await (await render("/about")).text();
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));

    expect(html).toContain("<title>About us</title>");
    expect(head).toContain('<meta name="description" content="Who we are"');
    expect(head).toContain('<meta property="og:title" content="About"');
    expect(head).toContain('<link rel="canonical" href="https://example.com/about"');
  });

  test("head elements keep their data-kiln-key, and meta tags get one from their identity", async () => {
    const html = await (await render("/about")).text();
    expect(html).toContain('data-kiln-key="meta:name=description"');
    expect(html).toContain('data-kiln-key="meta:property=og:title"');
    expect(html).toContain('data-kiln-key="head:0"');
    expect(html).toContain('data-kiln-key="icon"');
  });

  test("head elements come after the template's own tags", async () => {
    const html = await (await render("/about")).text();
    expect(html.indexOf('name="description"')).toBeGreaterThan(html.indexOf('<meta charset="UTF-8"'));
    expect(html.indexOf("</head>")).toBeGreaterThan(html.indexOf('rel="canonical"'));
  });

  test("a page without head tags renders the same head as before", async () => {
    const plain = { default: () => createElement("p", null, "plain") };
    const handler = createAppHandler({
      routes: [{ pattern: "/plain", mode: "universal", load: async () => plain as never, layouts: [] }],
      assets: { head: "", entry: "/app.js" },
    });
    const html = await (await handler(new Request("http://localhost/plain"))).text();
    expect(html).not.toContain("data-kiln-key");
    expect(html).toContain("<title>Kiln App</title>");
  });
});
