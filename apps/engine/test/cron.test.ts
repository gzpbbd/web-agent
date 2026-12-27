import assert from "node:assert/strict";
import { test } from "node:test";
import { formatInZone, nextCronTime, parseCron } from "../src/domain/cron.ts";

test("parseCron validates fields and ranges", () => {
  const schedule = parseCron("*/15 9-17 * * 1-5");
  assert.deepEqual([...schedule.minutes].sort((a, b) => a - b), [0, 15, 30, 45]);
  assert.equal(schedule.hours.size, 9);
  assert.equal(schedule.daysOfWeek.has(1), true);
  assert.deepEqual([...parseCron("0 0 * * 7").daysOfWeek], [0]);
  assert.throws(() => parseCron("0 9 * *"), /5 段/);
  assert.throws(() => parseCron("61 * * * *"), /取值不合法/);
  assert.throws(() => parseCron("* * * * 9"), /取值不合法/);
  assert.throws(() => parseCron("*/0 * * * *"), /步长/);
});

test("nextCronTime: every 15 minutes", () => {
  const from = new Date("2026-03-01T02:07:30Z");
  const next = nextCronTime("*/15 * * * *", from, "UTC")!;
  assert.equal(next.toISOString(), "2026-03-01T02:15:00.000Z");
});

test("nextCronTime: weekdays at 09:00 Asia/Shanghai skips the weekend", () => {
  // 2026-03-06 is a Friday. 10:00 Shanghai = 02:00 UTC.
  const from = new Date("2026-03-06T02:00:00Z");
  const next = nextCronTime("0 9 * * 1-5", from, "Asia/Shanghai")!;
  // Next weekday 09:00 Shanghai = Monday 2026-03-09 01:00 UTC.
  assert.equal(next.toISOString(), "2026-03-09T01:00:00.000Z");
  assert.equal(formatInZone(next, "Asia/Shanghai").includes("09:00"), true);
});

test("nextCronTime: same expression in different timezones differs", () => {
  const from = new Date("2026-03-01T00:00:00Z");
  const shanghai = nextCronTime("0 9 * * *", from, "Asia/Shanghai")!;
  const utc = nextCronTime("0 9 * * *", from, "UTC")!;
  assert.equal(shanghai.toISOString(), "2026-03-01T01:00:00.000Z");
  assert.equal(utc.toISOString(), "2026-03-01T09:00:00.000Z");
});

test("nextCronTime: day-of-month OR day-of-week when both are restricted", () => {
  // 2026-03-01 is a Sunday. 0 0 15 * 1 → next is Mon 2026-03-02 (dow=1 matches).
  const from = new Date("2026-03-01T01:00:00Z");
  const next = nextCronTime("0 0 15 * 1", from, "UTC")!;
  assert.equal(next.toISOString(), "2026-03-02T00:00:00.000Z");
});

test("nextCronTime returns null when impossible and rejects bad timezones", () => {
  assert.equal(nextCronTime("0 0 31 2 *", new Date("2026-01-01T00:00:00Z"), "UTC"), null);
  assert.throws(() => nextCronTime("* * * * *", new Date(), "Mars/Olympus"), /time zone|Time zone|invalid/i);
});