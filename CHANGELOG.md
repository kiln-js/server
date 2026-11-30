# Changelog

This repository is part of the [Kiln](https://github.com/kiln-js/kiln) monorepo and
is released in lockstep with it. This checkout is **@kiln-js/server 0.4.7**.

The full framework changelog follows.

---

All notable changes to Kiln are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Kiln follows
[Semantic Versioning](https://semver.org/). Every package in the monorepo is
released together under one version.
 
## [0.4.7] - 2026-11-30

### Changed

- **`@kiln-js/cli`**: commands are loaded on demand. `kiln`, `kiln --help`, and
  `kiln --version` no longer load Vite, the Kiln config, or command code, so
  they start instantly.
- **`@kiln-js/cli`**: running `kiln` with no arguments prints a grouped home
  screen with every command and suggested next steps for the current folder.
- **`@kiln-js/cli`**: an unknown command prints the closest command name instead
  of a stack trace.
- **`@kiln-js/cli`**: `kiln build` runs the client and server bundles in
  parallel.
- **`@kiln-js/cli`**: the client build emits a single stylesheet linked in
  `<head>`, so page CSS applies before JavaScript runs.
- **`@kiln-js/cli`**: `kiln start` preloads the entry's static chunks and links
  the single stylesheet from the manifest.

### Fixed

- **`@kiln-js/cli`**: the CLI version is read from `package.json` at startup, so
  it matches the published package instead of being hardcoded in the source.

## [0.4.3] - 2026-11-29

### Fixed

- **`@kiln-js/vite-plugin`**: the `exports` map now uses the `default`
  condition and also declares `main` and `types`, so bundlers, Node, and
  editors resolve the package the same way.
- **`@kiln-js/vite-plugin`**: `kiln.config.ts` is bundled without marking Kiln
  packages external, which fixes config loading when the app does not have
  every package installed at the root.
- **`@kiln-js/cli`**: preflight resolves a package entry from string, array, and
  nested `exports` values (ignoring type-only conditions) instead of only
  `exports["."].import`.
- **`@kiln-js/cli`**: an installed prerelease on the same release line (for
  example `0.4.2-hotfix`) no longer fails the CLI version check.

### Changed

- The `examples` workspace no longer ships its own lockfiles; the root
  `bun.lock` is the single lockfile.
- The example app was cleaned up and its page now compiles.

## [0.4.2] - 2026-11-28

### Fixed

- `scripts/publish-npmjs.ps1` now includes `adapter-bun` and `adapter-node` in
  the publish order, so both adapters are released with the rest.

## [0.4.1] - 2026-11-28

### Fixed

- **`@kiln-js/adapter-node`**: normalized `package.json` (`files` and
  `engines`) so the published package contains the build output.

## [0.4.0] - 2026-11-28

### Added

- **`@kiln-js/adapter-bun`**: Bun production server output, with `start(port?)`.
- **`@kiln-js/adapter-node`**: Node production server with static asset
  serving, `ETag`/`304` handling, immutable hashed assets, and gzip compression.
- **`@kiln-js/core`**: `defineConfig()` now types `server`, `adapter`, `addons`,
  and `plugins`, and `enabledAddons()` returns the active addons.
- **`@kiln-js/md`**: `md()` is now an addon registered in `kiln.config.ts`
  (`addons: [md()]`) instead of a plugin added to `vite.config.ts`.
- **`@kiln-js/server`**: fast middleware API with `setHeaders`, `rateLimit`,
  `redirects`, `logRequests`, and `composeFast`.
- **`@kiln-js/cli`**: dev error overlay and dev theme, `--target node|bun`, and
  port and adapter defaults read from `kiln.config.ts`.
- **`@kiln-js/vite-plugin`**: reads `kiln.config.ts` for folders and addons, and
  accepts `root` and `skipConfig` options.
- Documentation site under `docs-kiln/`.

### Changed

- `matchRoute()` caches route segments, and `createHandler()` loads the
  manifest, template, assets, and specials once per handler.
- Rate-limit stores evict expired keys so they no longer grow without bound.
- The image handler caches generated SVG previews and sends `Vary: Accept`.

### Fixed

- Middleware header merging now respects operator precedence for
  `access-control-*` and `location` headers.
- Server action routing no longer allocates a `URL` on every request.

## [0.3.0] - 2026-11-28
 
### Added
 
- **`@kiln-js/cache`**: data caching for loaders.
  - `cachedLoader()` wraps a loader with TTL, tags, stale-while-revalidate, and
    de-duplication of concurrent requests.
  - `revalidateTag()` and `revalidatePath()` invalidate cached data.
  - Adapters: `MemoryCacheAdapter`, `ExternalCacheAdapter` (any key-value store),
    and `TieredCacheAdapter`. Use `configureDataCache()` to replace the global cache.
- **`@kiln-js/db`**: database contracts and client.
  - `defineModel()` with `@kiln-js/core` schemas, and `createDatabaseClient()`.
  - `MemoryDatabaseAdapter` for tests and prototypes, and `createSqlAdapter()`
    for PostgreSQL, SQLite, and MySQL through a `SqlExecutor`.
  - Query telemetry, slow-query detection, and health checks.
- **`@kiln-js/image`**: an `Image` component with responsive `srcSet`, blur
  placeholders, and layout-shift prevention, plus `createImageHandler()` to serve
  transformed images and format negotiation (AVIF, WebP, JPEG, PNG).
- **`@kiln-js/auth`**: sessions and sign-in for Kiln apps.
  - `createAuth()` with cookie sessions, password hashing, and `github` and
    `google` OAuth providers.
  - `memoryAdapter` and `sqliteAdapter`, or implement `AuthAdapter` for any database.
  - Lifecycle and authorization hooks.
- **`@kiln-js/server`**: server actions.
  - `defineAction()` creates schema-validated, typed actions that work as JSON
    calls or as plain `<form>` posts.
  - `createAppHandler()` serves them at `/__kiln/action`.
  - New option `actions` takes the modules to load, and new type `ActionModuleRoute`.
- **`@kiln-js/server`**: middleware.
  - Built-in middleware for auth, logging, rate limiting, CORS, redirects, and custom headers.
  - New option `middleware` on `createAppHandler()`, and new type `MiddlewareInput`.
- **`@kiln-js/core`**: `href()` helper that builds a URL from a route pattern.
  (Only if you added it; remove this line otherwise.)
- Release tooling: `scripts/release.ps1`, `scripts/publish-npmjs.ps1`, and
  `scripts/publish-repo.ps1` now cover every package, including `cache`, `db`,
  `image`, and `auth`.
### Changed
 
- `@kiln-js/server` now depends on `@kiln-js/cache` (used by server actions to
  revalidate tags and paths).
- `@kiln-js/server` now exports everything from its actions and middleware modules.
- Packages are published dependencies-first: `core`, `cache`, `vite-plugin`,
  `server`, and the rest.
### Fixed
 
- Release script replaced every `"version"` match in a `package.json` instead of
  only the first.
- Release and npm scripts referred to a package folder named `images`; the folder
  is `image`.
- Prerelease versions such as `0.2.0-hotfix` are now published to npm under a
  matching dist-tag instead of `latest`, and the release script accepts them.
- The generated README for `@kiln-js/auth` used a function that does not exist
  (`defineAuth`); it now uses `createAuth`.
- `kiln build` no longer fails when `@kiln-js/server` and `@kiln-js/cache` are built
  in the wrong order.
## [0.2.0-hotfix]
 
Current published version of `@kiln-js/core`, `@kiln-js/server`, and `@kiln-js/auth`.
Fill in the details of this release here.
