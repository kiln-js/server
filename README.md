# @kiln-js/server

[![npm](https://img.shields.io/npm/v/%40kiln-js%2Fserver)](https://www.npmjs.com/package/@kiln-js/server)
[![license](https://img.shields.io/npm/l/%40kiln-js%2Fserver)](LICENSE)

Part of the Kiln framework.

Part of [Kiln](https://github.com/kiln-js/kiln), a file-based server-side rendering framework for React and Vite.

## Install

```bash
bun add @kiln-js/server
```

## Usage

```ts
import { createAppHandler, type KilnAssets } from "@kiln-js/server";

export function createHandler(assets: KilnAssets) {
  return createAppHandler({
    assets,
    defaultTitle: "My app",
    notFound: "<h1>Page not found</h1>",
  });
}
```

## Runtime

Handlers use standard `Request` and `Response` objects, so the same code runs on Bun, Node, and edge runtimes.
The route table is provided by `@kiln-js/vite-plugin`.

## Documentation

See the [Kiln repository](https://github.com/kiln-js/kiln) for the full API reference and guides.

## Development

This repository is generated from the Kiln monorepo. Make changes there, then run `scripts/publish-repo.ps1` to publish them here. Report issues in this repository, and send pull requests to the monorepo.

## License

MIT
