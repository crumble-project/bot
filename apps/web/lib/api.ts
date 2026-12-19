import { fetchEventSource } from "@microsoft/fetch-event-source";
import { QueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { routes } from "@crumble/server/contract/api-contract";
import { onSessionReset, signedOut } from "@/lib/session";

type Routes = typeof routes;

type RouteName = keyof Routes;

type JsonSchema<T> = T extends {
  content: { "application/json": { schema: infer S extends z.ZodType } };
}
  ? S
  : never;

type RequestOf<R> = R extends { request: { body: infer B } }
  ? z.input<JsonSchema<B>>
  : never;

type ResponseOf<R> = R extends { responses: infer S }
  ? z.output<JsonSchema<S[Extract<keyof S, 200 | 201 | 202>]>>
  : never;

export type RequestBody<N extends RouteName> = RequestOf<Routes[N]>;

export type ResponseBody<N extends RouteName> = ResponseOf<Routes[N]>;

type FilledPath<P extends string> = P extends `${infer A}{${string}}${infer B}`
  ? `${A}${string}${FilledPath<B>}`
  : P;

export type RoutePath<N extends RouteName> =
  | FilledPath<Routes[N]["path"]>
  | `${FilledPath<Routes[N]["path"]>}?${string}`;

type Method<N extends RouteName> = Uppercase<Routes[N]["method"]>;

type BodyArgument<N extends RouteName> = [RequestBody<N>] extends [never]
  ? []
  : Routes[N] extends { request: { body: { required: false } } }
    ? [body?: RequestBody<N>]
    : [body: RequestBody<N>];

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) =>
        count < 2 && (!(error instanceof HttpError) || error.status === 503),
    },
  },
});

onSessionReset(() => {
  void queryClient.cancelQueries();
  queryClient.clear();
});

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorMessage(response: Response) {
  const text = await response.text();

  try {
    const body = z
      .object({ error: z.string().optional() })
      .parse(JSON.parse(text));

    return body.error ?? text;
  } catch {
    return text || response.statusText;
  }
}

async function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);

  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers,
  });

  if (response.status === 401) {
    signedOut();
  }

  if (!response.ok) {
    throw new HttpError(response.status, await errorMessage(response));
  }

  return response;
}

export function bodyOf<N extends RouteName>(
  name: N,
  response: Response,
): Promise<ResponseBody<N>>;
export async function bodyOf(name: RouteName, response: Response) {
  if (!response.ok) {
    throw new HttpError(response.status, await errorMessage(response));
  }

  const result = Object.entries(routes[name].responses).find(
    ([status]) => Number(status) === response.status,
  )?.[1];
  const media =
    result && "content" in result && "application/json" in result.content
      ? result.content["application/json"]
      : undefined;
  const schema = media && "schema" in media ? media.schema : undefined;

  if (!schema) {
    throw new Error(`No JSON response schema for ${name} (${response.status})`);
  }

  return schema.parse(await response.json());
}

export async function api<N extends RouteName>(
  name: N,
  path: RoutePath<N>,
  init?: RequestInit,
): Promise<ResponseBody<N>> {
  return bodyOf(name, await request(path, init));
}

function withBody<Body>(method: string, body: Body): RequestInit {
  return {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  };
}

export async function call<N extends RouteName>(
  name: N,
  path: RoutePath<N>,
  method: Method<N>,
  ...[body]: BodyArgument<N>
): Promise<ResponseBody<N>> {
  return bodyOf(name, await request(path, withBody(method, body)));
}

export async function send<N extends RouteName>(
  path: RoutePath<N>,
  method: Method<N>,
  ...[body]: BodyArgument<N>
) {
  await request(path, withBody(method, body));
}

export async function apiRaw(path: string, init?: RequestInit) {
  return request(path, init);
}

export async function apiBlob(path: string, signal?: AbortSignal) {
  const response = await request(path, { signal: signal ?? null });

  return response.blob();
}

type StreamHandlers = {
  onEvent: (event: string, data: string) => void;

  onOpen?: () => void;
  onStatus?: (status: "connected" | "reconnecting") => void;
  onGone?: () => void;
};

const END_STREAM = new Error("end");

export async function follow(
  path: string,
  handlers: StreamHandlers,
  signal: AbortSignal,
) {
  if (signal.aborted) {
    return;
  }

  let delay = 500;
  let fatal: unknown;

  try {
    await fetchEventSource(path, {
      credentials: "include",
      openWhenHidden: true,
      signal,
      fetch: globalThis.fetch,
      async onopen(response) {
        if (response.status === 401) {
          signedOut();
          throw END_STREAM;
        }

        if (response.status === 404) {
          handlers.onGone?.();
          throw END_STREAM;
        }

        if (!response.ok) {
          throw new HttpError(response.status, await errorMessage(response));
        }

        handlers.onStatus?.("connected");
        handlers.onOpen?.();
        delay = 500;
      },
      onmessage(message) {
        const event = message.event || "message";

        if (event === "heartbeat") {
          return;
        }

        try {
          handlers.onEvent(event, message.data);
        } catch (error) {
          fatal = error;
          throw error;
        }
      },
      onclose() {
        throw new Error("closed");
      },
      onerror(error) {
        if (error === END_STREAM || error === fatal) {
          throw error;
        }

        handlers.onStatus?.("reconnecting");

        if (signal.aborted) {
          throw END_STREAM;
        }

        const next = delay;
        delay = Math.min(delay * 2, 8000);

        return next;
      },
    });
  } catch (error) {
    if (error !== END_STREAM) {
      throw error;
    }
  }
}
