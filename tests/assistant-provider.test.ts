// @vitest-environment node
import { expect, it } from "vitest";
import { providerTurn } from "../src/server/services/assistant-provider.ts";
it("实时执行状态和最终系统约束合并到首条系统消息，保持业务消息顺序", async () => {
  let received: { role: string; content?: string }[] = [];
  const source = [{ role: "system", content: "业务规则" }, { role: "user", content: "用户问题" }, { role: "assistant", content: "已有规划" }, { role: "system", content: "最终执行事实" }];
  await providerTurn({ baseUrl: "https://example.test/v1", apiKey: "fixture", model: "fixture" }, source, [], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async (_url, init) => {
    received = JSON.parse(String(init?.body)).messages;
    return new Response('data: {"choices":[{"delta":{"content":"回答"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  expect(received.map(message => message.role)).toEqual(["system", "user", "assistant"]);
  expect(received[0]!.content).toContain("业务规则");
  expect(received[0]!.content).toContain("最终执行事实");
  expect(source.map(message => message.role)).toEqual(["system", "user", "assistant", "system"]);
});
const config = {
  baseUrl: "https://model.example/v1",
  apiKey: "private",
  model: "test",
};
it.each(["before", "check", "reset"] as const)("取消发生在%s时不发出新的供应商请求，也不生成虚假usage尝试", async phase => {
  const controller = new AbortController();
  const cancellation = new DOMException("cancelled", "AbortError");
  const attempts: unknown[] = [];
  let requests = 0;
  if (phase === "before") controller.abort(cancellation);
  await expect(providerTurn(config, [], [], {
    signal: controller.signal,
    check: async () => { if (phase === "check") controller.abort(cancellation); },
    delta: async () => {},
    reset: async () => { if (phase === "reset") controller.abort(cancellation); },
    usage: async attempt => { attempts.push(attempt); },
  }, async () => {
    requests++;
    if (requests === 1) throw new TypeError("network unavailable");
    return stream(['data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n']);
  })).rejects.toBe(cancellation);
  expect(requests).toBe(phase === "reset" ? 1 : 0);
  expect(attempts).toHaveLength(requests);
  if (phase === "reset") expect(attempts).toEqual([expect.objectContaining({ outcome: "failed", totalTokens: null })]);
});
it("只有内部推理的stop响应仍为空正文，保留真实计量且不能冒充最终答案", async () => {
  const events: string[] = [];
  const result = await providerTurn(config, [], [], { check: async () => {}, delta: async text => { events.push(text); }, reset: async () => {} },
    async () => stream(['data: {"choices":[{"delta":{"reasoning_content":"private internal reasoning"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5187,"completion_tokens":14,"total_tokens":5201,"prompt_tokens_details":{"cached_tokens":0}}}\n\ndata: [DONE]\n\n']));
  expect(result.content).toBe("");
  expect(result.calls).toEqual([]);
  expect(events).toEqual([]);
  expect(result.usageDetails).toMatchObject({ inputTokens: 5187, outputTokens: 14, totalTokens: 5201, complete: true });
});
it("流中断后的已知Token消耗与成功重试累计，缓存和输入输出分别保留", async () => {
  let count = 0;
  const result = await providerTurn(config, [], [], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => {
    count++;
    return stream([count === 1
      ? 'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11,"prompt_tokens_details":{"cached_tokens":2}}}\n\n'
      : 'data: {"choices":[],"usage":{"prompt_tokens":13,"completion_tokens":5,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":4}}}\n\ndata: [DONE]\n\n']);
  });
  expect(result.usage).toBe(29);
  expect(result.usageDetails).toMatchObject({ inputTokens: 20, outputTokens: 9, cachedInputTokens: 6, totalTokens: 29, available: true, complete: false });
  expect(result.usageDetails.attempts.map(attempt => attempt.outcome)).toEqual(["failed", "completed"]);
});
it("usage缺失不是零成本，未知HTTP重试使累计计量不完整", async () => {
  const hooks = { check: async () => {}, delta: async () => {}, reset: async () => {} };
  const missing = await providerTurn(config, [], [], hooks, async () => stream(['data: [DONE]\n\n']));
  expect(missing.usage).toBeNull();
  expect(missing.usageDetails).toMatchObject({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, available: false, complete: false });
  let count = 0;
  const result = await providerTurn(config, [], [], hooks, async () => ++count === 1 ? new Response(null, { status: 429 }) : stream(['data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n']));
  expect(result.usage).toBe(5);
  expect(result.usageDetails.complete).toBe(false);
  expect(result.usageDetails.attempts).toHaveLength(2);
});
function stream(parts: string[]) {
  return new Response(
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
it("碎片化SSE的重复协议字段不挤占实际内容额度，传输总量仍有硬上限", async () => {
  const frame = `data: ${JSON.stringify({ id: "fixture".repeat(65), choices: [{ delta: { content: "字", reasoning_content: "想" } }] })}\n\n`;
  const result = await providerTurn(config, [], [], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => stream([...Array.from({ length: 1200 }, () => frame), "data: [DONE]\n\n"]));
  expect(result.content).toBe("字".repeat(1200));
  await expect(providerTurn(config, [], [], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => stream(["x".repeat(2 * 1024 * 1024 + 1)]))).rejects.toMatchObject({ cause: { code: "RESPONSE_LIMIT" } });
});
it("超长单帧或实际正文仍拒绝，不能靠拆帧绕过内容额度", async () => {
  const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(251000) } }] })}\n\n`;
  await expect(providerTurn(config, [], [], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => stream([frame, frame, "data: [DONE]\n\n"]))).rejects.toMatchObject({ cause: { code: "RESPONSE_LIMIT" } });
});
it("消费真实 SSE 分片，合并工具参数，不输出规划轮内容", async () => {
  const events: string[] = [];
  let body: { stream?: boolean } = {};
  const result = await providerTurn(
    config,
    [],
    [
      {
        type: "function",
        function: { name: "project_get", parameters: { type: "object" } },
      },
    ],
    {
      check: async () => {},
      delta: async (s) => {
        events.push(s);
      },
      reset: async () => {},
    },
    async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return stream([
        'data: {"choices":[{"delta":{"content":"内部规划","tool_calls":[{"index":0,"id":"t","function":{"name":"project_get","arguments":"{\\"project"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"Id\\":\\"p\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
      ]);
    },
  );
  expect(body.stream).toBe(true);
  expect(result.calls[0]?.arguments).toBe('{"projectId":"p"}');
  expect(events).toEqual([]);
});
it("最终回答逐片交付，重试必须 reset；仅重试408/429/5xx", async () => {
  const events: string[] = [];
  let count = 0;
  const result = await providerTurn(
    config,
    [],
    [],
    {
      check: async () => {},
      delta: async (s) => {
        events.push(s);
      },
      reset: async () => {
        events.push("RESET");
      },
    },
    async () => {
      count++;
      if (count === 1) return new Response("", { status: 429 });
      return stream([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n',
        '\ndata: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',
      ]);
    },
  );
  expect(result.content).toBe("你好");
  expect(events).toEqual(["RESET", "你", "好"]);
  expect(count).toBe(2);
});
it("权限检查失败不作供应商重试，错误不暴露密钥", async () => {
  let count = 0;
  await expect(
    providerTurn(
      config,
      [],
      [],
      {
        check: async () => {
          throw Error("revoked");
        },
        delta: async () => {},
        reset: async () => {},
      },
      async () => {
        count++;
        return stream([]);
      },
    ),
  ).rejects.toThrow("revoked");
  expect(count).toBe(0);
});
it("跨字节UTF-8切分与CRLF SSE可恢复，内部reasoning_content永不交付", async () => {
  const bytes = new TextEncoder().encode(
    'data: {"choices":[{"delta":{"reasoning_content":"秘密","content":"中文"}}]}\r\n\r\ndata: [DONE]\r\n\r\n',
  );
  const emitted: string[] = [];
  const result = await providerTurn(
    config,
    [],
    [],
    {
      check: async () => {},
      delta: async (s) => {
        emitted.push(s);
      },
      reset: async () => {},
    },
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < bytes.length; i += 2)
              c.enqueue(bytes.slice(i, i + 2));
            c.close();
          },
        }),
      ),
  );
  expect(result.content).toBe("中文");
  expect(emitted.join("")).toBe("中文");
});
it("流中断重试清空已交付增量，不重放前一尝试正文", async () => {
  let calls = 0;
  const events: string[] = [];
  const result = await providerTurn(
    config,
    [],
    [],
    {
      check: async () => {},
      delta: async (s) => {
        events.push(s);
      },
      reset: async () => {
        events.push("RESET");
      },
    },
    async () => {
      calls++;
      return stream([
        `data: {"choices":[{"delta":{"content":"${calls === 1 ? "旧" : "新"}"}}]}\n\n`,
        ...(calls === 1 ? [] : ["data: [DONE]\n\n"]),
      ]);
    },
  );
  expect(result.content).toBe("新");
  expect(events).toEqual(["旧", "RESET", "新"]);
});
it("401不会重试且密钥、供应商错误正文不透传", async () => {
  let calls = 0;
  await expect(
    providerTurn(
      config,
      [],
      [],
      { check: async () => {}, delta: async () => {}, reset: async () => {} },
      async () => {
        calls++;
        return new Response("private-key-response", { status: 401 });
      },
    ),
  ).rejects.toThrow("模型服务暂不可用");
  expect(calls).toBe(1);
});
it("usage帧计量独立于正文，失败尝试不产生成功计量", async () => {
  let calls = 0;
  const emitted: string[] = [];
  const result = await providerTurn(
    config,
    [],
    [],
    {
      check: async () => {},
      delta: async (s) => {
        emitted.push(s);
      },
      reset: async () => {},
    },
    async () => {
      calls++;
      if (calls === 1) return new Response("", { status: 503 });
      return stream([
        'data: {"choices":[{"delta":{"reasoning_content":"secret","content":"答案"}}]}\n\ndata: {"choices":[],"usage":{"total_tokens":17}}\n\ndata: [DONE]\n\n',
      ]);
    },
  );
  expect(result.usage).toBe(17);
  expect(emitted.join("")).toBe("答案");
  expect(calls).toBe(2);
});
it.each([
  {
    baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
    model: "spark-x2.6",
    toolCount: 0,
    expected: false,
  },
  {
    baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
    model: "spark-x2.6",
    toolCount: 1,
    expected: false,
  },
  {
    baseUrl: "https://model.example/v1",
    model: "spark-x2.6",
    toolCount: 0,
    expected: undefined,
  },
  {
    baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
    model: "other-model",
    toolCount: 0,
    expected: undefined,
  },
  {
    baseUrl: "http://maas-api.cn-huabei-1.xf-yun.com/v2",
    model: "spark-x2.6",
    toolCount: 0,
    expected: undefined,
  },
])(
  "仅已真实探测的Spark host/model关闭thinking（tools=$toolCount）",
  async (variant) => {
    let thinking: unknown = "unset";
    await providerTurn(
      { ...config, baseUrl: variant.baseUrl, model: variant.model },
      [],
      Array.from({ length: variant.toolCount }, () => ({
        type: "function",
        function: { name: "read", parameters: { type: "object" } },
      })),
      { check: async () => {}, delta: async () => {}, reset: async () => {} },
      async (_url, init) => {
        thinking = JSON.parse(String(init?.body)).enable_thinking;
        return stream(["data: [DONE]\n\n"]);
      },
    );
    expect(thinking).toBe(variant.expected);
  },
);
it.each([
  ["https://api-maas.teleai.com.cn/v1", "xing4.1-preview", true],
  ["https://api-maas.teleai.com.cn/v1", "Xing4.1-Preview", true],
  ["https://model.example/v1", "xing4.1-preview", false],
  ["https://api-maas.teleai.com.cn.example/v1", "xing4.1-preview", false],
  ["http://api-maas.teleai.com.cn/v1", "xing4.1-preview", false],
  ["https://api-maas.teleai.com.cn:8443/v1", "xing4.1-preview", false],
  ["https://api-maas.teleai.com.cn/v1", "other-model", false],
] as const)("TeleAI推理选项只发送给官方HTTPS origin及支持的模型（%s %s）", async (baseUrl, model, enabled) => {
  for (const tools of [[], [{ type: "function", function: { name: "read", parameters: { type: "object" } } }]]) {
    let body: Record<string, unknown> = {};
    await providerTurn({ ...config, baseUrl, model }, [], tools,
      { check: async () => {}, delta: async () => {}, reset: async () => {} },
      async (_url, init) => { body = JSON.parse(String(init?.body)); return stream(["data: [DONE]\n\n"]); });
    expect(body.chat_template_kwargs).toEqual(enabled ? { enable_thinking: false } : undefined);
    expect(body.enable_thinking).toBeUndefined();
    expect(body.max_tokens).toBe(3000);
    expect(body.model).toBe(model);
  }
});
it.each([400, 422])("供应商%s明确拒绝可选推理参数时在原三次额度内降级，并按配置隔离能力缓存", async status => {
  const selected = { baseUrl: "https://api-maas.teleai.com.cn/negotiation", model: "xing4.1-preview", apiKey: `negotiate-${status}` };
  const requests: Record<string, unknown>[] = [], usage: unknown[] = [];
  const hooks = { check: async () => {}, delta: async () => {}, reset: async () => {}, usage: async (attempt: unknown) => { usage.push(attempt); } };
  const fetcher: typeof fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1 ? Response.json({ error: { param: "chat_template_kwargs", message: "Unknown parameter: chat_template_kwargs" } }, { status })
      : stream(['data: {"choices":[{"delta":{"content":"结果"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n']);
  };
  expect((await providerTurn(selected, [], [], hooks, fetcher)).content).toBe("结果");
  expect(requests).toHaveLength(2);
  expect(requests[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
  expect(requests[1]?.chat_template_kwargs).toBeUndefined();
  expect(usage).toEqual([expect.objectContaining({ outcome: "failed", totalTokens: null }), expect.objectContaining({ outcome: "completed", totalTokens: 5 })]);
  await providerTurn(selected, [], [], hooks, fetcher);
  expect(requests[2]?.chat_template_kwargs).toBeUndefined();
  await providerTurn({ ...selected, apiKey: "changed-" + status }, [], [], hooks, fetcher);
  expect(requests[3]?.chat_template_kwargs).toEqual({ enable_thinking: false });
});
it.each(["unrelated", "oversized", "authentication"] as const)("可选参数不能掩盖%s错误或触发盲重试", async kind => {
  let calls = 0;
  await expect(providerTurn({ baseUrl: "https://api-maas.teleai.com.cn/rejection", model: "xing4.1-preview", apiKey: kind }, [], [],
    { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => {
      calls++;
      return kind === "oversized" ? new Response("x".repeat(20000) + "unknown parameter chat_template_kwargs", { status: 400 })
        : Response.json({ error: { message: kind === "authentication" ? "Unknown parameter: chat_template_kwargs" : "Invalid model name" } }, { status: kind === "authentication" ? 401 : 400 });
    })).rejects.toMatchObject({ cause: { status: kind === "authentication" ? 401 : 400 } });
  expect(calls).toBe(1);
});
it("长度终止后的独立usage帧仍计入失败，空推理回答才标记可恢复", async () => {
  const attempts: import("../src/shared/assistant-usage.ts").AssistantUsageAttempt[] = [];
  await expect(providerTurn(config, [], [{}], {
    check: async () => {}, delta: async () => {}, reset: async () => {}, usage: async attempt => { attempts.push(attempt); },
  }, async () => stream([
    'data: {"choices":[{"delta":{"reasoning_content":"内部推理"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":30,"total_tokens":50,"prompt_tokens_details":{"cached_tokens":10}}}\n\ndata: [DONE]\n\n',
  ]))).rejects.toMatchObject({ cause: { code: "TOKEN_LIMIT", emptyFinal: true, usageKnown: true } });
  expect(attempts).toEqual([{ inputTokens: 20, outputTokens: 30, cachedInputTokens: 10, totalTokens: 50, outcome: "failed" }]);
});
it("已知长度终止后计量尾流中断不自动重新请求模型", async () => {
  let requests=0;
  await expect(providerTurn(config, [], [{}], {check:async()=>{},delta:async()=>{},reset:async()=>{}},async()=>{
    requests++;let reads=0;
    return new Response(new ReadableStream({pull(controller){
      if(++reads===1)controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'));
      else controller.error(new TypeError("tail disconnected"));
    }}));
  })).rejects.toMatchObject({cause:{code:"TOKEN_LIMIT",usageKnown:false}});
  expect(requests).toBe(1);
});
it("长度终止含不完整工具调用时保留费用，但不能标记为纯回答恢复", async () => {
  await expect(providerTurn(config, [], [{}], { check: async () => {}, delta: async () => {}, reset: async () => {} }, async () => stream([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"pending","function":{"name":"write","arguments":"{"}}]}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n',
  ]))).rejects.toMatchObject({ cause: { code: "TOKEN_LIMIT", emptyFinal: false, usageKnown: true } });
});
it("finish_reason=length必须失败，不能把静默截断正文当成功", async () => {
  await expect(
    providerTurn(
      config,
      [],
      [],
      { check: async () => {}, delta: async () => {}, reset: async () => {} },
      async () =>
        stream([
          'data: {"choices":[{"delta":{"content":"半截正文"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
        ]),
    ),
  ).rejects.toMatchObject({ cause: { code: "TOKEN_LIMIT" } });
});
