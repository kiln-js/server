import type { ComponentType } from "react";

export type RenderMode = "universal" | "server" | "client";

export interface LoaderContext {
  params: Record<string, string>;
  request: Request;
}

export type ActionContext = LoaderContext;

export interface PageModule {
  default: ComponentType<any>;
  loader?: (ctx: LoaderContext) => unknown;
  action?: (ctx: ActionContext) => unknown;
  // Seconds a rendered page may be cached at the CDN. Requests with cookies are never cached.
  revalidate?: number;
}

export interface LayoutModule {
  default: ComponentType<any>;
}

export interface RouteEntry {
  pattern: string;
  mode: RenderMode;
  load: (() => Promise<PageModule>) | null;
  layouts: (() => Promise<LayoutModule>)[];
}

// _error.tsx and _not-found.tsx files, matched by folder.
export interface SpecialRoute {
  pattern: string;
  load: () => Promise<{ default: ComponentType<any> }>;
  layouts: (() => Promise<LayoutModule>)[];
}

export interface Specials {
  errors: SpecialRoute[];
  notFounds: SpecialRoute[];
}

export interface ApiContext {
  params: Record<string, string>;
  request: Request;
}

export interface ApiModule {
  [method: string]: unknown;
}

export interface ApiRoute {
  pattern: string;
  load: () => Promise<ApiModule>;
}

export interface KilnAssets {
  head: string;
  entry: string;
}

export interface KilnContext {
  manifest(): Promise<RouteEntry[]>;
  api?(): Promise<ApiRoute[]>;
  specials?(): Promise<Specials>;
  template(): Promise<string>;
  assets(): Promise<KilnAssets>;
  notFound(): Promise<string>;
  defaultTitle?: string;
}

// A module that calls defineAction(). Importing it registers its actions.
export interface ActionModuleRoute {
  // Source file, for error messages.
  file?: string;
  // Imports the module. The build plugin generates one loader per actions file.
  load: () => Promise<unknown>;
}