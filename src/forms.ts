import { validate, type Schema, type Validated } from "@kiln-js/core";

// Reads a JSON or form body into a plain record.
export async function readBody(request: Request): Promise<Record<string, unknown>> {
    const type = request.headers.get("content-type") ?? "";

    if (type.includes("application/json")) {
        const json = await request.json().catch(() => null);
        return typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
    }

    if (type.includes("multipart/form-data") || type.includes("application/x-www-form-urlencoded")) {
        const form = await request.formData();
        const out: Record<string, unknown> = {};
        for (const [key, value] of form.entries()) {
            if (typeof value === "string") out[key] = value;
        }
        return out;
    }
    return {};
}

// Reads the request body and validates it against a schema.
//   const result = await parseForm(request, PostForm);
//   if (!result.ok) return Response.json({ errors: result.errors }, { status: 422 });
export async function parseForm<S extends Schema>(request: Request, schema: S): Promise<Validated<S>> {
    return validate(schema, await readBody(request));
}