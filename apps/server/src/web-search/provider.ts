import { Effect, Schema } from "effect";
import { z } from "zod";
import type { WebPage, WebSearchResult } from "../contract/web-search";
import type { SettingsRepository } from "../shared/settings-repository";
import { WEB_SEARCH_PROVIDER_IDS } from "../shared/vendors";

export class WebSearchError extends Schema.TaggedError<WebSearchError>()(
  "WebSearchError",
  { message: Schema.String },
) {}

export class WebExtractionError extends Schema.TaggedError<WebExtractionError>()(
  "WebExtractionError",
  { message: Schema.String },
) {}

export const DEFAULT_PROVIDER = "web-search:default-provider";

export const defaultProvider = (settings: SettingsRepository["Service"]) =>
  Effect.map(settings.get(DEFAULT_PROVIDER), (stored) =>
    z.enum(WEB_SEARCH_PROVIDER_IDS).catch("exa").parse(stored),
  );

export const MAX_PAGE_CHARS = 20_000;

export const VENDOR_TIMEOUT = "30 seconds";

export type WebSearchQuery = {
  query: string;
  limit: number;
  domains?: Array<string>;
  after?: string;
  before?: string;
};

export type WebSearch = (
  query: WebSearchQuery,
  bot: string,
) => Effect.Effect<Array<WebSearchResult>, WebSearchError>;

export type WebExtract = (
  url: string,
) => Effect.Effect<WebPage, WebExtractionError>;

export type WebSearchProvider = {
  id: string;
  available?: Effect.Effect<boolean>;
  search?: WebSearch;
  extract?: WebExtract;
};
