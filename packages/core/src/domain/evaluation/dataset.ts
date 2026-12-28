import { z } from "zod";

/**
 * Datasets (M26d): a named, curated set of example traces. A `DatasetItem` snapshots
 * the source trace's root input/output AT ADD-TIME, so a curated example survives the
 * source trace being pruned (M23 retention). Distinct from evals/annotations — this is
 * curation, not scoring.
 */
export const DATASET_NAME_MAX = 120;

/** One dataset in the list (with its item count). `.strict()` so DB columns never leak. */
export const datasetSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string(),
    /** Starts at 1; every item added or removed makes a new version. */
    version: z.number().int().positive(),
    itemCount: z.number().int().nonnegative(),
  })
  .strict();

export type Dataset = z.infer<typeof datasetSchema>;

/** One curated example. `traceId` is the source ref: a real trace, or a synthetic `replay-{uuid}`
 *  for a playground-replay item (M55) whose input/output live in the snapshots. */
export const datasetItemSchema = z
  .object({
    traceId: z.string(),
    inputSnapshot: z.string().optional(),
    outputSnapshot: z.string().optional(),
    /** `fixed` (the default), `held_out`, or a name the caller chose. */
    split: z.string(),
    /** What a correct answer is (a label, a value, an object): any JSON the caller stored. */
    expected: z.unknown().optional(),
    metadata: z.record(z.unknown()).optional(),
    createdAt: z.string(),
  })
  .strict();

export type DatasetItem = z.infer<typeof datasetItemSchema>;

export const datasetsResponseSchema = z
  .object({ datasets: z.array(datasetSchema) })
  .strict();

export type DatasetsResponse = z.infer<typeof datasetsResponseSchema>;

/** A dataset + its items (the detail view). */
export const datasetDetailSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string(),
    /** The version these items are: read in one snapshot with them. */
    version: z.number().int().positive(),
    items: z.array(datasetItemSchema),
  })
  .strict();

export type DatasetDetail = z.infer<typeof datasetDetailSchema>;

/**
 * Normalize a raw dataset name for storage (M26d D1). PURE + TOTAL — never throws.
 * Trims, caps to {@link DATASET_NAME_MAX}, and returns null when blank/absent (the
 * route turns null into a 400). Case-preserving (so "Travel" ≠ "travel" — like tags).
 */
export function normalizeDatasetName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > DATASET_NAME_MAX
    ? trimmed.slice(0, DATASET_NAME_MAX)
    : trimmed;
}

/** What the id of an item with no source trace starts with: a playground replay, or a generated case (#78). */
export type SyntheticItemIdPrefix = "replay" | "synthetic";

/** The split an item gets when the caller names none. */
export const DEFAULT_DATASET_SPLIT = "fixed";
/** The split a run draws its held-out items from. */
export const HELD_OUT_SPLIT = "held_out";
/** A split name: lowercase letters, digits, `_` and `-`, starting with a letter or digit, at most 64. */
const SPLIT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Each of `expected` and `metadata`, serialized, stays under this many characters. */
export const DATASET_ITEM_FIELD_MAX = 64 * 1024;

/** What a caller may say about an item besides its input and output. */
export const datasetItemFieldsSchema = z
  .object({
    split: z
      .string()
      .regex(SPLIT_NAME, "split is lowercase letters, digits, _ and -, at most 64 characters")
      .optional()
      .describe(`Defaults to \`${DEFAULT_DATASET_SPLIT}\`; a run draws held-out items from \`${HELD_OUT_SPLIT}\`.`),
    expected: z
      .unknown()
      .refine((v) => v === undefined || JSON.stringify(v).length <= DATASET_ITEM_FIELD_MAX, {
        message: `expected is at most ${DATASET_ITEM_FIELD_MAX} characters as JSON`,
      })
      .optional(),
    metadata: z
      .record(z.unknown())
      .refine((v) => JSON.stringify(v).length <= DATASET_ITEM_FIELD_MAX, {
        message: `metadata is at most ${DATASET_ITEM_FIELD_MAX} characters as JSON`,
      })
      .optional(),
  })
  .strict();

export type DatasetItemFields = z.infer<typeof datasetItemFieldsSchema>;

/**
 * The body of `POST /v1/datasets/:datasetId/items`: a trace by reference (`traceId`) or a synthetic item
 * (`input`, with an optional `output`), each with the optional item fields.
 */
export const datasetItemCreateBodySchema = z
  .object({
    traceId: z.string().min(1).optional(),
    input: z.string().optional(),
    output: z.string().optional(),
  })
  .merge(datasetItemFieldsSchema)
  .strict();
