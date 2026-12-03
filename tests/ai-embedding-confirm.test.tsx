import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EmbeddingChangeDialog } from "../src/client/components/settings/EmbeddingChange.tsx";
import { setLocale } from "../src/client/i18n/index.ts";
beforeEach(() => setLocale("zh-CN"));
const preview = {
  id: "id",
  token: "token",
  status: "PREVIEW",
  sourceModel: "vector-a",
  targetModel: "vector-b",
  sourceRevision: "a",
  targetRevision: "b",
  total: 2,
  processed: 0,
  jobId: null,
  errorCode: null,
  createdAt: "2026-12-03",
  expiresAt: "2026-12-03",
  documents: 2,
  chunks: 3,
  dimensions: 1024,
  targetHost: "provider.test",
  rebuildRequired: true,
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("第一步不启动重建，第二步需要模型名称和影响确认，提交绑定预览票据", async () => {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ status: "PENDING" });
  });
  const done = vi.fn();
  render(
    <EmbeddingChangeDialog
      preview={preview}
      onClose={() => {}}
      onConfirmed={done}
    />,
  );
  expect(requests).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "继续确认" }));
  const submit = screen.getByRole("button", { name: "确认并开始重建" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.change(screen.getByLabelText("输入目标模型名称"), {
    target: { value: "vector-b" },
  });
  expect(submit.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(submit);
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(requests).toEqual([
    { token: "token", acknowledged: true, modelName: "vector-b" },
  ]);
});
it("关闭预览不产生模型变更请求", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const close = vi.fn();
  render(
    <EmbeddingChangeDialog
      preview={preview}
      onClose={close}
      onConfirmed={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(close).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});
