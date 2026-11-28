// react-dom ships this entry point without declarations in @types/react-dom 18.
// It exports the same renderToReadableStream as react-dom/server, using Web Streams.
declare module "react-dom/server.browser" {
    import type { ReactNode } from "react";

    export interface RenderToReadableStreamOptions {
        onError?: (error: unknown) => void;
        signal?: AbortSignal;
        identifierPrefix?: string;
        bootstrapScripts?: string[];
    }

    export interface ReactDOMServerReadableStream extends ReadableStream<Uint8Array> {
        allReady: Promise<void>;
    }

    export function renderToReadableStream(
        children: ReactNode,
        options?: RenderToReadableStreamOptions
    ): Promise<ReactDOMServerReadableStream>;
}