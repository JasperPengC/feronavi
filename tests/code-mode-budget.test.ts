// @vitest-environment node
import { expect, it } from "vitest";
import { CodeBudget, CodeCapacity } from "../src/server/application/code-mode/budget.ts";
it.each([3, 17, 32])("交付额度随实际复核需求调整且共用总上限（总额%s）", maximum => {
  const budget = new CodeBudget(maximum);
  budget.preserveDelivery(1);
  budget.reserve(maximum - 1);
  expect(budget.remaining).toBe(0);
  expect(() => budget.reserve()).toThrow("CALL_BUDGET_EXCEEDED");
  expect(budget.used).toBe(maximum - 1);
  budget.releaseDelivery();
  budget.reserve();
  expect(budget.used).toBe(maximum);
  expect(() => budget.reserve()).toThrow("CALL_BUDGET_EXCEEDED");
});
it("预留按当前证据替换，不能凭预留重置已消耗额度", () => {
  const budget = new CodeBudget(5);
  budget.preserveDelivery(2);
  budget.preserveDelivery(1);
  expect(budget.remaining).toBe(4);
  budget.reserve(3);
  expect(() => budget.preserveDelivery(3)).toThrow("CALL_BUDGET_EXCEEDED");
  expect(budget.remaining).toBe(1);
  budget.releaseDelivery();budget.reserve(2);
  expect(budget.used).toBe(5);
});

it("失败尝试不退共享预算", () => {
  const budget = new CodeBudget(32);
  for (let i = 0; i < 32; i++) budget.reserve(1);
  expect(() => budget.reserve(1)).toThrow("CALL_BUDGET_EXCEEDED");
  expect(budget.used).toBe(32);
});
it("提交前整体预留，不启动预算不足的批次", () => {
  const budget = new CodeBudget(32); budget.reserve(30);
  expect(() => budget.reserve(3)).toThrow("CALL_BUDGET_EXCEEDED");
  expect(budget.remaining).toBe(2);
});
it("容量无等待队列，释放是幂等的", () => {
  const capacity = new CodeCapacity(4, 16);
  const release = Array.from({ length: 4 }, () => capacity.acquireWorker());
  expect(() => capacity.acquireWorker()).toThrow("CAPACITY_EXCEEDED");
  release[0](); release[0]();
  const next = capacity.acquireWorker();
  expect(() => capacity.acquireWorker()).toThrow("CAPACITY_EXCEEDED");
  next(); for (const end of release) end();
});
it("慢调用直到真实结束才释放宿主容量", async () => {
  const capacity = new CodeCapacity(4, 1);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const release = capacity.acquireHost();
  const actual = pending.finally(release);
  expect(() => capacity.acquireHost()).toThrow("CAPACITY_EXCEEDED");
  finish(); await actual;
  const next = capacity.acquireHost(); next();
});

it.each([-1, 0.5, NaN, Infinity])("非法交付预留不破坏已有额度（%s）", count => {
  const budget = new CodeBudget(3); budget.preserveDelivery(1);
  expect(() => budget.preserveDelivery(count)).toThrow("INVALID_BUDGET");
  expect(budget.remaining).toBe(2);
});
