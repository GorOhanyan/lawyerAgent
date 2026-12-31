import { customType } from "drizzle-orm/pg-core";

/** Dimension of every `embedding` column. Must match EMBEDDING_DIM in env and the embedding model. */
export const EMBEDDING_DIM = 1024;

/** Postgres `tsvector`. Always generated from `fts_config` + text, never written by the app. */
export const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

/**
 * Postgres `regconfig` (text search configuration, e.g. 'russian').
 * The value comes from the jurisdiction manifest (`ftsConfig`), so the core never hardcodes a language.
 */
export const regconfig = customType<{ data: string }>({
  dataType() {
    return "regconfig";
  },
});
