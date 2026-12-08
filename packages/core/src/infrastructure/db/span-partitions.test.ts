import { describe, expect, it } from "vitest";

import {
  effectiveRetentionCutoff,
  partitionBucket,
  partitionsEndingBy,
  spanPartitionName,
  uncoveredRanges,
  type SpanPartition,
} from "./span-partitions.js";

const utc = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);

function partition(from: string | null, to: string | null, name = "p"): SpanPartition {
  return { name, from: from == null ? null : utc(from), to: to == null ? null : utc(to), isDefault: false };
}

const DEFAULT_PARTITION: SpanPartition = { name: "spans_default", from: null, to: null, isDefault: true };

describe("partitionBucket", () => {
  it("week_starts_on_monday_utc", () => {
    // 2024-01-03 is a Wednesday; its ISO week runs from Monday 2024-01-01.
    const bucket = partitionBucket(new Date("2024-01-03T15:30:00.000Z"), "week");
    expect(bucket).toEqual({ from: utc("2024-01-01"), to: utc("2024-01-08") });
  });

  it("sunday_belongs_to_the_week_that_started_six_days_before", () => {
    const bucket = partitionBucket(new Date("2024-01-07T23:59:59.999Z"), "week");
    expect(bucket).toEqual({ from: utc("2024-01-01"), to: utc("2024-01-08") });
  });

  it("monday_midnight_opens_a_new_week", () => {
    const bucket = partitionBucket(utc("2024-01-08"), "week");
    expect(bucket).toEqual({ from: utc("2024-01-08"), to: utc("2024-01-15") });
  });

  it("month_runs_from_day_one_to_the_next_day_one", () => {
    const bucket = partitionBucket(new Date("2024-02-29T12:00:00.000Z"), "month");
    expect(bucket).toEqual({ from: utc("2024-02-01"), to: utc("2024-03-01") });
  });

  it("december_rolls_into_january", () => {
    const bucket = partitionBucket(new Date("2024-12-31T23:00:00.000Z"), "month");
    expect(bucket).toEqual({ from: utc("2024-12-01"), to: utc("2025-01-01") });
  });
});

describe("uncoveredRanges", () => {
  const week = { from: utc("2024-01-01"), to: utc("2024-01-08") };

  it("returns_the_whole_range_when_nothing_covers_it", () => {
    expect(uncoveredRanges(week, [DEFAULT_PARTITION])).toEqual([week]);
  });

  it("returns_nothing_when_one_partition_covers_it", () => {
    expect(uncoveredRanges(week, [partition("2024-01-01", "2024-01-08")])).toEqual([]);
  });

  it("returns_only_the_tail_left_by_a_partition_that_ends_inside", () => {
    // The partition holding the rows that predate partitioning ends mid-week.
    const gaps = uncoveredRanges(week, [partition(null, "2024-01-04")]);
    expect(gaps).toEqual([{ from: utc("2024-01-04"), to: utc("2024-01-08") }]);
  });

  it("returns_the_holes_between_partitions", () => {
    const gaps = uncoveredRanges(week, [
      partition("2024-01-02", "2024-01-03"),
      partition("2024-01-05", "2024-01-06"),
    ]);
    expect(gaps).toEqual([
      { from: utc("2024-01-01"), to: utc("2024-01-02") },
      { from: utc("2024-01-03"), to: utc("2024-01-05") },
      { from: utc("2024-01-06"), to: utc("2024-01-08") },
    ]);
  });

  it("ignores_partitions_outside_the_range", () => {
    const gaps = uncoveredRanges(week, [partition("2023-12-01", "2024-01-01"), partition("2024-01-08", null)]);
    expect(gaps).toEqual([week]);
  });

  it("a_month_partition_covers_every_week_inside_it", () => {
    expect(uncoveredRanges(week, [partition("2024-01-01", "2024-02-01")])).toEqual([]);
  });
});

describe("spanPartitionName", () => {
  it("names_the_partition_after_the_utc_day_it_starts_on", () => {
    expect(spanPartitionName(utc("2026-11-30"))).toBe("spans_p20261130");
  });
});

describe("effectiveRetentionCutoff", () => {
  it("moves_back_to_a_partition_bound_within_seven_days", () => {
    const requested = new Date("2024-01-10T09:00:00.000Z");
    const cutoff = effectiveRetentionCutoff(requested, [
      partition("2024-01-01", "2024-01-08"),
      partition("2024-01-08", "2024-01-15"),
      DEFAULT_PARTITION,
    ]);
    expect(cutoff).toEqual(utc("2024-01-08"));
  });

  it("keeps_the_requested_cutoff_when_the_nearest_bound_is_older_than_seven_days", () => {
    const requested = new Date("2024-01-20T09:00:00.000Z");
    const cutoff = effectiveRetentionCutoff(requested, [partition("2023-12-01", "2024-01-01")]);
    expect(cutoff).toEqual(requested);
  });

  it("keeps_the_requested_cutoff_when_no_partition_has_ended", () => {
    const requested = new Date("2024-01-20T09:00:00.000Z");
    const cutoff = effectiveRetentionCutoff(requested, [partition(null, "2024-02-01"), DEFAULT_PARTITION]);
    expect(cutoff).toEqual(requested);
  });

  it("a_bound_equal_to_the_requested_cutoff_is_the_cutoff", () => {
    const requested = utc("2024-01-08");
    expect(effectiveRetentionCutoff(requested, [partition("2024-01-01", "2024-01-08")])).toEqual(requested);
  });
});

describe("partitionsEndingBy", () => {
  it("selects_partitions_that_end_at_or_before_the_cutoff_and_never_the_default", () => {
    const old = partition("2024-01-01", "2024-01-08", "old");
    const boundary = partition("2024-01-08", "2024-01-15", "boundary");
    const legacy = partition(null, "2024-01-01", "legacy");
    const selected = partitionsEndingBy(utc("2024-01-08"), [old, boundary, legacy, DEFAULT_PARTITION]);
    expect(selected.map((p) => p.name)).toEqual(["old", "legacy"]);
  });
});
