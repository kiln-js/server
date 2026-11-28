// packages/server/src/actions.ts
// High-priority Server Actions system for Kiln:
// - Automatic request handling (JSON RPC + Progressive Enhancement FormData POST)
// - Input validation using @kiln-js/core schemas
// - Typed return values
// - Server-only execution guard & registry

import { HttpError, validate, type Infer, type Schema } from "@kiln-js/core";
import { revalidatePath, revalidateTag } from "@kiln-js/cache";
import { readBody } from "./forms";

export const ACTION_ENDPOINT = "/__kiln/action";

export type InferSchemaInput<S extends Schema> = {
  [K in keyof S]: Infer<S[K]>;
};

export interface ServerActionContext {
  request?: Request;
  headers: Headers;
  revalidateTag: (tag: string) => Promise<string[]>;
  revalidatePath: (pathPrefix: string) => Promise<string[]>;
}

export type ActionSuccess<TOutput> = {
  ok: true;
  actionId: string;
  data: TOutput;
  revalidatedTags: string[];
  revalidatedPaths: string[];
  durationMs: number;
};

export type ActionFailure<TSchema extends Schema = Schema> = {
  ok: false;
  actionId: string;
  error?: string;
  errors?: Partial<Record<keyof TSchema, string>>;
  values?: Record<string, unknown>;
  durationMs: number;
};

export type ActionResult<TSchema extends Schema, TOutput> =
  | ActionSuccess<TOutput>
  | ActionFailure<TSchema>;

export interface ServerAction<TSchema extends Schema, TOutput> {
  (input: InferSchemaInput<TSchema> | Record<string, unknown>, request?: Request): Promise<
    ActionResult<TSchema, TOutput>
  >;
  readonly actionId: string;
  readonly description?: string;
  readonly schema: TSchema;
  readonly formAction: string;
  readonly __kilnServerOnly: true;
}

export interface DefineActionOptions<TSchema extends Schema, TOutput> {
  id: string;
  description?: string;
  schema: TSchema;
  invalidateTags?: string[];
  invalidatePaths?: string[];
  handler: (input: InferSchemaInput<TSchema>, ctx: ServerActionContext) => Promise<TOutput> | TOutput;
}

const actionRegistry = new Map<string, ServerAction<any, any>>();

export function registerServerAction<TSchema extends Schema, TOutput>(
  action: ServerAction<TSchema, TOutput>
): ServerAction<TSchema, TOutput> {
  actionRegistry.set(action.actionId, action);
  return action;
}

export function getServerAction(actionId: string): ServerAction<any, any> | undefined {
  return actionRegistry.get(actionId);
}

export function listServerActions(): Array<{
  actionId: string;
  description?: string;
  fields: string[];
  formAction: string;
}> {
  return Array.from(actionRegistry.values()).map((a) => ({
    actionId: a.actionId,
    description: a.description,
    fields: Object.keys(a.schema),
    formAction: a.formAction,
  }));
}

export function assertServerEnvironment(actionId: string): void {
  if (typeof window !== "undefined" && !(globalThis as { __KILN_SSR__?: boolean }).__KILN_SSR__) {
    throw new Error(
      `[kiln] Server Action "${actionId}" is marked server-only and cannot be executed directly in the browser.`
    );
  }
}

/**
 * Defines a typed, schema-validated Server Action that can be called directly from
 * React components or bound to progressive-enhancement <form> elements.
 */
export function defineAction<TSchema extends Schema, TOutput>(
  options: DefineActionOptions<TSchema, TOutput>
): ServerAction<TSchema, TOutput> {
  const { id, description, schema, handler, invalidateTags = [], invalidatePaths = [] } = options;

  const fn = async (
    rawInput: InferSchemaInput<TSchema> | Record<string, unknown>,
    request?: Request
  ): Promise<ActionResult<TSchema, TOutput>> => {
    const start = performance.now();
    const revalidatedTags: string[] = [];
    const revalidatedPaths: string[] = [];

    const validated = validate(schema, (rawInput ?? {}) as Record<string, unknown>);
    if (!validated.ok) {
      return {
        ok: false,
        actionId: id,
        error: "Input validation failed.",
        errors: validated.errors,
        values: validated.values,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    }

    const ctx: ServerActionContext = {
      request,
      headers: new Headers(request?.headers),
      revalidateTag: async (tag: string) => {
        revalidatedTags.push(tag);
        return revalidateTag(tag);
      },
      revalidatePath: async (pathPrefix: string) => {
        revalidatedPaths.push(pathPrefix);
        return revalidatePath(pathPrefix);
      },
    };

    try {
      const output = await handler(validated.data as InferSchemaInput<TSchema>, ctx);

      for (const tag of invalidateTags) {
        await ctx.revalidateTag(tag);
      }
      for (const p of invalidatePaths) {
        await ctx.revalidatePath(p);
      }

      return {
        ok: true,
        actionId: id,
        data: output,
        revalidatedTags: Array.from(new Set(revalidatedTags)),
        revalidatedPaths: Array.from(new Set(revalidatedPaths)),
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return {
        ok: false,
        actionId: id,
        error: err instanceof Error ? err.message : String(err),
        values: rawInput as Record<string, unknown>,
        durationMs: Math.round((performance.now() - start) * 100) / 100,
      };
    }
  };

  const serverAction = Object.assign(fn, {
    actionId: id,
    description,
    schema,
    formAction: `${ACTION_ENDPOINT}?id=${encodeURIComponent(id)}`,
    __kilnServerOnly: true as const,
  });

  return registerServerAction(serverAction);
}

export function createServerAction<TSchema extends Schema, TOutput>(
  id: string,
  schema: TSchema,
  handler: (input: InferSchemaInput<TSchema>, ctx: ServerActionContext) => Promise<TOutput> | TOutput
): ServerAction<TSchema, TOutput> {
  return defineAction({ id, schema, handler });
}

/**
 * Automatic request handler for `/__kiln/action`.
 * Supports both JSON RPC (called by React client components) and native HTML <form method="POST">
 * submissions (progressive enhancement when JavaScript is disabled or still loading).
 */
export async function handleServerActionRequest(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { ok: false, error: "Server Actions only accept POST requests." },
      { status: 405, headers: { allow: "POST" } }
    );
  }

  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json(
      { ok: false, error: "Forbidden: cross-origin Server Action invocation denied." },
      { status: 403 }
    );
  }

  const body = await readBody(request);
  const actionId =
    url.searchParams.get("id") ??
    request.headers.get("x-kiln-action-id") ??
    (typeof body.__kiln_action_id === "string" ? body.__kiln_action_id : undefined) ??
    (typeof body.actionId === "string" ? body.actionId : undefined);

  if (!actionId) {
    return Response.json(
      { ok: false, error: "Missing Server Action ID (?id=... or x-kiln-action-id)." },
      { status: 400 }
    );
  }

  const action = getServerAction(actionId);
  if (!action) {
    return Response.json(
      { ok: false, actionId, error: `Unknown Server Action "${actionId}".` },
      { status: 404 }
    );
  }

  const inputPayload =
    body && typeof body.input === "object" && body.input !== null
      ? (body.input as Record<string, unknown>)
      : body;

  const result = await action(inputPayload, request);
  const acceptsJson =
    (request.headers.get("accept") ?? "").includes("application/json") ||
    (request.headers.get("content-type") ?? "").includes("application/json") ||
    request.headers.get("x-kiln-rpc") === "1";

  if (acceptsJson) {
    return Response.json(result, {
      status: result.ok ? 200 : result.errors ? 422 : 400,
      headers: {
        "x-kiln-action-id": actionId,
        "x-kiln-action-status": result.ok ? "ok" : "error",
      },
    });
  }

  // Progressive Enhancement: Native HTML form submission redirects back to Referer
  const referer = request.headers.get("referer");
  const redirectTarget = referer ? new URL(referer).pathname : "/";
  const statusQuery = result.ok ? `?action=${encodeURIComponent(actionId)}&ok=1` : `?action=${encodeURIComponent(actionId)}&ok=0`;
  return new Response(null, {
    status: 303,
    headers: {
      location: `${redirectTarget}${statusQuery}`,
      "x-kiln-action-id": actionId,
    },
  });
}
