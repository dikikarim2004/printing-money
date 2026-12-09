import test from "node:test";
import assert from "node:assert/strict";

const { forEachConcurrent } = await import("../src/concurrency.ts");

test("bounded concurrency processes each item without exceeding its worker limit", async () => {
  let active = 0;
  let maximumActive = 0;
  const completed: number[] = [];

  await forEachConcurrent([0, 1, 2, 3, 4], 2, async (item) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    completed.push(item);
    active--;
  });

  assert.equal(maximumActive, 2);
  assert.deepEqual(completed.sort(), [0, 1, 2, 3, 4]);
});

test("bounded concurrency waits for remaining work before surfacing a task error", async () => {
  const completed: number[] = [];
  await assert.rejects(
    forEachConcurrent([0, 1, 2, 3], 2, async (item) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      completed.push(item);
      if (item === 1) throw new Error("task failed");
    }),
    /task failed/
  );
  assert.deepEqual(completed.sort(), [0, 1, 2, 3]);
});
