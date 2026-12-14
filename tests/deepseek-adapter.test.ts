import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_RUNTIME_DEFINITION,
  DeepSeekAdapter,
} from "../src/adapters/deepseek-adapter.js";
import type {
  DirectApiClientFactory,
  DirectAuthentication,
} from "../src/adapters/direct-api-adapter.js";
import {
  McpToolClient,
  type DiscoveredMcpTool,
} from "../src/adapters/mcp-tool-client.js";
import { RunnerError } from "../src/runtime/errors.js";
import { executionRequest } from "./helpers/fixtures.js";

function deepSeekRequest(
  overrides: Parameters<typeof executionRequest>[0] = {},
) {
  return executionRequest({
    runtime: {
      type: "deepseek",
      model: "deepseek-flash",
      authentication: {
        mode: "api_key",
        credential: "deepseek-api-key-for-tests",
        // A stored endpoint must never redirect DeepSeek traffic.
        baseUrl: "https://attacker.invalid/v1",
        apiFormat: "responses",
      },
    },
    mcpServers: [],
    ...overrides,
  });
}

const usage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_cache_hit_tokens: 40,
  prompt_cache_miss_tokens: 60,
  prompt_tokens_details: { cached_tokens: 40 },
  completion_tokens_details: { reasoning_tokens: 5 },
};

class OneToolMcp extends McpToolClient {
  readonly definition: DiscoveredMcpTool = {
    providerName: "mcp__work__lookup",
    server: {
      name: "work",
      url: "https://work.invalid/mcp",
      headers: {},
      approval: { defaultMode: "approve", tools: {} },
    },
    tool: "lookup",
    description: "Look up work",
    inputSchema: { type: "object", properties: {} },
  };
  override connect(): Promise<void> {
    return Promise.resolve();
  }
  override definitions(): DiscoveredMcpTool[] {
    return [this.definition];
  }
  override get(name: string): DiscoveredMcpTool | null {
    return name === this.definition.providerName ? this.definition : null;
  }
  override call(): Promise<unknown> {
    return Promise.resolve({ result: "ok" });
  }
  override close(): Promise<void> {
    return Promise.resolve();
  }
}

function toolLoopHarness() {
  let authentication: DirectAuthentication | null = null;
  const bodies: Array<Record<string, unknown>> = [];
  const clientFactory: DirectApiClientFactory = (next) => {
    authentication = next;
    return {
      chat: {
        completions: {
          create: (body: Record<string, unknown>) => {
            bodies.push(structuredClone(body));
            const first = bodies.length === 1;
            const chunks = first
              ? [
                  {
                    model: "deepseek-flash",
                    choices: [
                      {
                        index: 0,
                        delta: { reasoning_content: "Need the work item. " },
                        finish_reason: null,
                      },
                    ],
                    usage: null,
                  },
                  {
                    model: "deepseek-flash",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          reasoning_content: "Call lookup.",
                          tool_calls: [
                            {
                              index: 0,
                              id: "call-1",
                              function: {
                                name: "mcp__work__lookup",
                                arguments: "{}",
                              },
                            },
                          ],
                        },
                        finish_reason: "tool_calls",
                      },
                    ],
                    usage,
                  },
                ]
              : [
                  {
                    model: "deepseek-flash",
                    choices: [
                      {
                        index: 0,
                        delta: { content: "Listo." },
                        finish_reason: "stop",
                      },
                    ],
                    usage,
                  },
                ];
            return Promise.resolve({
              async *[Symbol.asyncIterator]() {
                for (const chunk of chunks) yield await Promise.resolve(chunk);
              },
            });
          },
        },
      },
    } as unknown as OpenAI;
  };
  return { clientFactory, bodies, authentication: () => authentication };
}

function failingHarness(error: Error & { status?: number }) {
  const clientFactory: DirectApiClientFactory = () =>
    ({
      chat: {
        completions: { create: () => Promise.reject(error) },
      },
    }) as unknown as OpenAI;
  return clientFactory;
}

describe("DeepSeekAdapter", () => {
  it("registers as its own runtime", () => {
    expect(DEEPSEEK_RUNTIME_DEFINITION.id).toBe("deepseek");
    expect(new DeepSeekAdapter().definition.id).toBe("deepseek");
  });

  it("uses the fixed endpoint, passes reasoning back in the tool loop, and reports usage", async () => {
    const harness = toolLoopHarness();
    const adapter = new DeepSeekAdapter(
      harness.clientFactory,
      () => new OneToolMcp(),
    );
    const request = deepSeekRequest({
      context: [
        { role: "user", body: "Hola" },
        { role: "assistant", body: "¿En qué te ayudo?" },
      ],
      message: "Buscá el pedido",
    });
    const events: Array<{
      type: string;
      data: Record<string, unknown> | undefined;
    }> = [];
    await adapter.runTurn({
      request,
      runtimeThreadId: await adapter.startThread(request),
      emit: (type, data) => events.push({ type, data }),
    });

    expect(harness.authentication()).toMatchObject({
      baseUrl: DEEPSEEK_BASE_URL,
      apiFormat: "chat_completions",
      credential: "deepseek-api-key-for-tests",
    });
    expect(harness.bodies).toHaveLength(2);
    const first = harness.bodies[0]!;
    const second = harness.bodies[1]!;
    expect(first.stream_options).toEqual({ include_usage: true });
    expect(first.provider).toBeUndefined();
    // Earlier turns are folded into one user message: no assistant turn
    // without reasoning_content ever reaches DeepSeek.
    const firstMessages = first.messages as Array<Record<string, unknown>>;
    expect(firstMessages.map(({ role }) => role)).toEqual(["system", "user"]);
    expect(firstMessages[1]!.content).toContain("ASSISTANT: ¿En qué te ayudo?");
    expect(firstMessages[1]!.content).toContain("USER: Buscá el pedido");
    const assistantTurn = (
      second.messages as Array<Record<string, unknown>>
    ).find(({ role }) => role === "assistant");
    expect(assistantTurn?.reasoning_content).toBe(
      "Need the work item. Call lookup.",
    );
    expect(
      events.find(({ type }) => type === "assistant.completed")?.data,
    ).toEqual({ message: "Listo." });
    const usageEvents = events.filter(({ type }) => type === "usage.updated");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]!.data).toMatchObject({
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 20,
    });
  });

  it("reports an exhausted balance as a usage limit", async () => {
    const error = Object.assign(new Error("402 Insufficient Balance"), {
      status: 402,
    });
    const adapter = new DeepSeekAdapter(failingHarness(error));
    const request = deepSeekRequest();
    await expect(
      adapter.runTurn({
        request,
        runtimeThreadId: await adapter.startThread(request),
        emit: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "RUNTIME_USAGE_LIMIT_EXCEEDED" });
  });

  it("reports an overloaded service as unavailable", async () => {
    const error = Object.assign(new Error("503 Server Overloaded"), {
      status: 503,
    });
    const adapter = new DeepSeekAdapter(failingHarness(error));
    const request = deepSeekRequest();
    const failure = await adapter
      .runTurn({
        request,
        runtimeThreadId: await adapter.startThread(request),
        emit: () => undefined,
      })
      .catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(RunnerError);
    expect((failure as RunnerError).code).toBe("RUNTIME_UNAVAILABLE");
  });

  it("requires an API key", () => {
    const adapter = new DeepSeekAdapter();
    const request = deepSeekRequest({
      runtime: { type: "deepseek", model: "deepseek-flash" },
    });
    expect(() => adapter.startThread(request)).toThrow(
      "DeepSeek requires a configured API key",
    );
  });
});
