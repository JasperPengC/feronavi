import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { McpConfigPanel } from "../src/client/components/settings/McpConfigPanel.tsx";
import { ActorContext, type Actor } from "../src/client/lib/actor.ts";
import { setLocale } from "../src/client/i18n/index.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("MCP配置默认Code并保留用户配置的独立反代入口，Tools仍可切换", async () => {
  setLocale("zh-CN");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ url: "https://example.test/legacy", codeUrl: "https://example.test/code-proxy", codeVersion: 1 })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ActorContext.Provider value={{ memberId: "owner", permissions: [], dataScopes: [] } as unknown as Actor}><McpConfigPanel /></ActorContext.Provider></QueryClientProvider>);
  const snippet = await screen.findByText(/"url": "https:\/\/example.test\/code-proxy"/);
  expect(snippet.textContent).not.toContain("/legacy");
  fireEvent.click(screen.getByRole("button", { name: "MCP 模式" }));
  fireEvent.click(await screen.findByRole("option", { name: "Tools", exact: true }));
  expect(snippet.textContent).toContain('"url": "https://example.test/legacy"');
  client.clear();
});
