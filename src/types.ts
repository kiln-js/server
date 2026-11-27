// packages/server/src/types.ts
import type { ComponentType } from "react";

export type RenderMode = "universal" | "server" | "client";

export interface LoaderContext {
  params: Record<string, string>;
  request: Request;
}

export interface PageModule {
  default: ComponentType<any>;
  loader?: (ctx: LoaderContext) => unknown;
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
  template(): Promise<string>;
  assets(): Promise<KilnAssets>;
  notFound(): Promise<string>;
  defaultTitle?: string;
}