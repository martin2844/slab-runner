import {
  requiresExactWriteContext,
  writeApprovalContext,
} from "../lib/approval-context.js";
import { randomUUID } from "node:crypto";
import type {
  AppServerConnection,
  RpcId,
  RpcNotification,
  RpcServerRequest,
} from "../app-server/connection.js";
import { collectHeaderSecrets, type Redactor } from "../lib/redactor.js";
import {
  approxTokens,
  measurePayload,
  measureText,
  summarizeSearchTool,
} from "../lib/observability.js";
import { toolTargetMetadata } from "../lib/tool-event-metadata.js";
import { failOpenTools } from "../lib/open-tool-lifecycle.js";
import type { Logger } from "../lib/logger.js";
import type {
  RuntimeAdapter,
  RuntimeAuthMode,
  RuntimeDefinition,
  RuntimeEventSink,
  RuntimeHealth,
  RuntimeTurnContext,
} from "../runtime/adapter.js";
import { normalizeRuntimeError, RunnerError } from "../runtime/errors.js";
import type {
  AgentExecutionRequest,
  McpServerDefinition,
} from "../runtime/protocol.js";
import {
  effectiveMcpToolPolicy,
  MCP_SERVER_ALIASES,
  effectiveMcpToolMode,
} from "../runtime/mcp-policy.js";

interface NativeApproval {
  id: string;
  nativeId: RpcId;
  method: string;
  params: Record<string, unknown>;
}

interface ActiveRun {
  runId: string;
  threadId: string;
  model: string | null;
  effort: AgentExecutionRequest["runtime"]["effort"];
  turnId: string | null;
  emit: RuntimeEventSink;
  redactor: Redactor;
  fullAccess: boolean;
  mcpServers: McpServerDefinition[];
  usageCallIndex: number;
  toolStarts: Map<
    string,
    {
      startedAt: string;
      timestampMs: number;
      data: Record<string, unknown>;
      server?: string;
      tool?: string;
      approvalArguments?: unknown;
      writeContextRedacted?: boolean;
    }
  >;
  terminalToolIds: Set<string>;
  approvals: Map<string, NativeApproval>;
  approvalsByNativeId: Map<string, string>;
  resolve(): void;
  reject(error: Error): void;
  settled: boolean;
  cancelRequested: boolean;
  lastError: string | null;
}

const TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "sleep",
]);

export const CODEX_RUNTIME_DEFINITION = {
  id: "codex",
  displayName: "Codex",
  stability: "stable",
  authModes: ["chatgpt", "api_key", "cloud_provider"],
  capabilities: {
    freshThreads: true,
    threadResume: true,
    mcpServers: true,
    mcpToolAllowlist: false,
    toolApprovals: true,
    toolLifecycle: true,
    runtimeWarnings: true,
    usageReporting: true,
    cancellation: true,
    modelSelection: true,
    modelDiscovery: false,
    modelValidation: false,
    contextProfiling: true,
    budgetIncrementalUsage: true,
    budgetNativeTokenLimit: false,
    budgetNativeCostLimit: false,
  },
} satisfies RuntimeDefinition;

const DEFAULT_THREAD_IDLE_MS = 24 * 60 * 60_000;
const IDLE_THREAD_SWEEP_INTERVAL_MS = 15 * 60_000;
const IDLE_THREAD_REQUEST_TIMEOUT_MS = 10_000;

export interface CodexAdapterOptions {
  /** How long a conversation may stay unused before Codex is told to unload it. */
  threadIdleMs?: number;
  logger?: Logger;
}

export class CodexAdapter implements RuntimeAdapter {
  readonly definition = CODEX_RUNTIME_DEFINITION;
  readonly #runs = new Map<string, ActiveRun>();
  readonly #runByThread = new Map<string, ActiveRun>();
  readonly #threadModels = new Map<string, string>();
  readonly #threadLastUsedAt = new Map<string, number>();
  readonly #threadIdleMs: number;
  readonly #logger: Logger | undefined;
  #idleThreadTimer: NodeJS.Timeout | null = null;
  #releasingIdleThreads = false;
  readonly #captureFullToolPayloads =
    process.env.RUNNER_OBSERVABILITY_FULL_PAYLOADS === "true";

  constructor(
    private readonly connection: AppServerConnection,
    private readonly safeCwd: string,
    options: CodexAdapterOptions = {},
  ) {
    this.#threadIdleMs = options.threadIdleMs ?? DEFAULT_THREAD_IDLE_MS;
    this.#logger = options.logger;
    connection.on("notification", (message) =>
      this.handleNotification(message),
    );
    connection.on("serverRequest", (message) =>
      this.handleServerRequest(message),
    );
    connection.on("crash", () => this.handleCrash());
  }

  async start(): Promise<void> {
    // Started first: the connection keeps retrying when Codex is not up yet.
    this.#idleThreadTimer ??= setInterval(
      () => void this.releaseIdleThreads(),
      IDLE_THREAD_SWEEP_INTERVAL_MS,
    ).unref();
    await this.connection.start();
  }

  async health(signal?: AbortSignal): Promise<RuntimeHealth> {
    const checkedAt = new Date().toISOString();
    if (!this.connection.ready) {
      return {
        available: false,
        status: "unavailable",
        reasonCode: "not_started",
        authentication: { status: "unknown", mode: null },
        checkedAt,
      };
    }

    try {
      const result = await this.connection.request(
        "account/read",
        { refreshToken: false },
        signal ? { signal } : {},
      );
      const account = this.readAccount(result);
      if (!account) {
        return {
          available: false,
          status: "authentication_required",
          reasonCode: "authentication_required",
          authentication: { status: "required", mode: null },
          checkedAt,
        };
      }
      return {
        available: true,
        status: "available",
        reasonCode: "ready",
        authentication: {
          status: "authenticated",
          mode: this.accountAuthMode(account),
        },
        checkedAt,
      };
    } catch {
      return {
        available: false,
        status: "unavailable",
        reasonCode: "health_check_failed",
        authentication: { status: "unknown", mode: null },
        checkedAt,
      };
    }
  }

  async startThread(request: AgentExecutionRequest): Promise<string> {
    this.assertAvailable();
    const result = await this.connection.request(
      "thread/start",
      this.threadParams(request),
    );
    const threadId = this.rememberThreadModel(result, request.runtime.model);
    this.#threadLastUsedAt.set(threadId, Date.now());
    return threadId;
  }

  async resumeThread(request: AgentExecutionRequest): Promise<string> {
    this.assertAvailable();
    const threadId = request.thread.runtimeThreadId;
    if (!threadId) {
      throw new RunnerError(
        "THREAD_NOT_FOUND",
        "Runtime thread was not found",
        404,
      );
    }
    if (this.#runByThread.has(threadId)) {
      throw new RunnerError(
        "INVALID_REQUEST",
        "Runtime thread already has an active run",
        409,
      );
    }
    try {
      // A loaded Codex thread/resume keeps its original MCP clients and ignores
      // new configuration. Each run has fresh credentials, policies and trusted
      // instructions. Fork the persisted history into a new runtime session so
      // those overrides take effect while the product conversation continues.
      const result = await this.connection.request("thread/fork", {
        threadId,
        ...this.threadParams(request),
      });
      const continuedThreadId = this.rememberThreadModel(
        result,
        request.runtime.model,
      );
      // Failure here must not discard the successfully continued thread; the
      // idle sweep retries it.
      await this.releaseThread(threadId);
      this.#threadLastUsedAt.set(continuedThreadId, Date.now());
      return continuedThreadId;
    } catch (error) {
      throw normalizeRuntimeError(error);
    }
  }

  async runTurn(context: RuntimeTurnContext): Promise<void> {
    this.assertAvailable();
    if (this.#runs.has(context.request.runId)) {
      throw new RunnerError(
        "RUN_ALREADY_EXISTS",
        "A run with this identifier already exists",
        409,
      );
    }
    if (this.#runByThread.has(context.runtimeThreadId)) {
      throw new RunnerError(
        "INVALID_REQUEST",
        "Runtime thread already has an active run",
        409,
      );
    }

    let complete!: () => void;
    let fail!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    const run: ActiveRun = {
      runId: context.request.runId,
      threadId: context.runtimeThreadId,
      model:
        this.#threadModels.get(context.runtimeThreadId) ??
        context.request.runtime.model,
      effort: context.request.runtime.effort,
      turnId: null,
      emit: context.emit,
      redactor: collectHeaderSecrets(
        context.request.mcpServers.map(({ headers }) => headers),
      ),
      fullAccess: context.request.agent.fullAccess,
      mcpServers: context.request.mcpServers,
      usageCallIndex: 0,
      toolStarts: new Map(),
      terminalToolIds: new Set(),
      approvals: new Map(),
      approvalsByNativeId: new Map(),
      resolve: complete,
      reject: fail,
      settled: false,
      cancelRequested: false,
      lastError: null,
    };
    this.#runs.set(run.runId, run);
    this.#runByThread.set(run.threadId, run);

    try {
      const result = await this.connection.request("turn/start", {
        threadId: run.threadId,
        input: [
          {
            type: "text",
            text: this.buildTurnMessage(context.request),
            text_elements: [],
          },
        ],
        ...(context.request.runtime.model
          ? { model: context.request.runtime.model }
          : {}),
        ...(context.request.runtime.effort
          ? { effort: context.request.runtime.effort }
          : {}),
      });
      run.turnId = this.readTurnId(result);
      if (run.cancelRequested && !run.settled) await this.interrupt(run);
    } catch (error) {
      this.finish(run, normalizeRuntimeError(error));
    }
    return completion;
  }

  async cancelRun(runId: string): Promise<void> {
    const run = this.#runs.get(runId);
    if (!run || run.settled) {
      throw new RunnerError("RUN_NOT_FOUND", "Active run was not found", 404);
    }
    run.cancelRequested = true;
    if (run.turnId) await this.interrupt(run);
  }

  respondToApproval(
    runId: string,
    approvalId: string,
    decision: "approve" | "deny",
  ): Promise<void> {
    const run = this.#runs.get(runId);
    const approval = run?.approvals.get(approvalId);
    if (!run || !approval) {
      throw new RunnerError(
        "APPROVAL_FAILED",
        "Pending approval was not found",
        404,
      );
    }
    try {
      this.connection.respond(
        approval.nativeId,
        this.approvalResponse(approval, decision),
      );
      run.approvals.delete(approvalId);
      run.approvalsByNativeId.delete(String(approval.nativeId));
      run.emit("approval.resolved", { approvalId, decision });
      return Promise.resolve();
    } catch {
      return Promise.reject(
        new RunnerError(
          "APPROVAL_FAILED",
          "The approval could not be sent to the runtime",
          502,
        ),
      );
    }
  }

  async shutdown(): Promise<void> {
    if (this.#idleThreadTimer) clearInterval(this.#idleThreadTimer);
    this.#idleThreadTimer = null;
    for (const run of this.#runs.values()) {
      this.finish(
        run,
        new RunnerError("RUN_CANCELLED", "Run was cancelled", 409),
      );
    }
    await this.connection.stop();
  }

  /**
   * Codex keeps every conversation loaded, with its MCP clients, for as long as
   * this connection is subscribed to it. Release the ones nobody used lately:
   * their history stays on disk and the next run forks it from there.
   */
  async releaseIdleThreads(): Promise<void> {
    if (this.#releasingIdleThreads || !this.connection.ready) return;
    this.#releasingIdleThreads = true;
    try {
      const loaded = await this.loadedThreadIds();
      const now = Date.now();
      const stillLoaded = new Set(loaded);
      for (const threadId of this.#threadLastUsedAt.keys()) {
        if (!stillLoaded.has(threadId)) this.#threadLastUsedAt.delete(threadId);
      }
      let released = 0;
      let failed = 0;
      for (const threadId of loaded) {
        if (this.#runByThread.has(threadId)) continue;
        const lastUsedAt = this.#threadLastUsedAt.get(threadId);
        if (lastUsedAt === undefined) {
          // Not opened by a run (a sub-agent, for example): count from now.
          this.#threadLastUsedAt.set(threadId, now);
          continue;
        }
        if (now - lastUsedAt < this.#threadIdleMs) continue;
        if (await this.releaseThread(threadId)) released += 1;
        else failed += 1;
      }
      if (released > 0 || failed > 0) {
        this.#logger?.info("idle conversations released", {
          runtime: this.definition.id,
          released,
          failed,
          loaded: loaded.length,
        });
      }
    } catch {
      this.#logger?.warn("idle conversations could not be checked", {
        runtime: this.definition.id,
      });
    } finally {
      this.#releasingIdleThreads = false;
    }
  }

  contextProfile(request: AgentExecutionRequest): Record<string, unknown> {
    const developerInstructions = this.buildDeveloperInstructions(request);
    const turnInput = this.buildTurnMessage(request);
    const suppliedInstructions = request.agent.instructions;
    const initialUserInput = request.message;
    const contextOnly = request.context
      .map(({ role, body }) => `${role.toUpperCase()}: ${body}`)
      .join("\n\n");
    const mcpConfiguration = this.mcpConfig(
      request.mcpServers,
      request.agent.fullAccess,
    );
    const safeConfiguration = {
      mcp_servers: Object.fromEntries(
        request.mcpServers.map(({ name, url, headers }) => [
          name,
          {
            url,
            headerNames: Object.keys(headers).sort(),
          },
        ]),
      ),
    };
    const metric = (value: string) => ({
      bytes: Buffer.byteLength(value, "utf8"),
      approxTokens: approxTokens(value.length),
    });
    const configText = JSON.stringify(mcpConfiguration);
    const safeConfigText = JSON.stringify(safeConfiguration);

    return {
      runtime: this.definition.id,
      estimator: "characters_divided_by_4",
      developerInstructionsTotal: metric(developerInstructions),
      agentInstructionsProvided: metric(suppliedInstructions),
      runnerGeneratedInstructionsApprox: {
        bytes: Math.max(
          0,
          Buffer.byteLength(developerInstructions, "utf8") -
            Buffer.byteLength(suppliedInstructions, "utf8"),
        ),
        approxTokens: Math.max(
          0,
          approxTokens(developerInstructions.length) -
            approxTokens(suppliedInstructions.length),
        ),
      },
      turnInputTotal: metric(turnInput),
      initialUserInput: metric(initialUserInput),
      rehydratedConversationContextApprox: {
        ...metric(contextOnly),
        messageCount: request.context.length,
      },
      mcpConfiguration: {
        bytes: Buffer.byteLength(configText, "utf8"),
        approxTokens: approxTokens(configText.length),
        safeConfigurationBytes: Buffer.byteLength(safeConfigText, "utf8"),
        serverCount: request.mcpServers.length,
      },
    };
  }

  private async loadedThreadIds(): Promise<string[]> {
    const result = await this.connection.request(
      "thread/loaded/list",
      {},
      { signal: AbortSignal.timeout(IDLE_THREAD_REQUEST_TIMEOUT_MS) },
    );
    const data = this.record(result).data;
    return Array.isArray(data)
      ? data.filter((id): id is string => typeof id === "string")
      : [];
  }

  /** Codex unloads a released conversation after its own grace period. */
  private async releaseThread(threadId: string): Promise<boolean> {
    try {
      await this.connection.request(
        "thread/unsubscribe",
        { threadId },
        { signal: AbortSignal.timeout(IDLE_THREAD_REQUEST_TIMEOUT_MS) },
      );
      this.#threadLastUsedAt.delete(threadId);
      return true;
    } catch {
      return false;
    }
  }

  private assertAvailable(): void {
    if (!this.connection.ready) {
      throw new RunnerError(
        "RUNTIME_UNAVAILABLE",
        "Codex runtime is unavailable",
        503,
      );
    }
  }

  private readAccount(result: unknown): Record<string, unknown> | null {
    if (!result || typeof result !== "object" || !("account" in result)) {
      throw new RunnerError(
        "RUNTIME_UNAVAILABLE",
        "Codex returned an invalid account response",
        503,
      );
    }
    const account = result.account;
    if (account === null) return null;
    if (typeof account !== "object") {
      throw new RunnerError(
        "RUNTIME_UNAVAILABLE",
        "Codex returned an invalid account response",
        503,
      );
    }
    return account as Record<string, unknown>;
  }

  private accountAuthMode(account: Record<string, unknown>): RuntimeAuthMode {
    switch (account.type) {
      case "chatgpt":
        return "chatgpt";
      case "apiKey":
        return "api_key";
      case "amazonBedrock":
        return "cloud_provider";
      default:
        throw new RunnerError(
          "RUNTIME_UNAVAILABLE",
          "Codex returned an unsupported account type",
          503,
        );
    }
  }

  private threadParams(
    request: AgentExecutionRequest,
  ): Record<string, unknown> {
    const workspace = this.resolvedWorkspace(request);
    // In the code profile the container is the sandbox: Codex runs commands in
    // the workspace checkout without per-command approval. MCP approval
    // policies are unchanged.
    const runtimePermissions = workspace
      ? ({ approvalPolicy: "never", sandbox: "danger-full-access" } as const)
      : this.runtimePermissions(request.agent.permissionMode);
    return {
      ...(request.runtime.model ? { model: request.runtime.model } : {}),
      cwd: workspace?.repoPath ?? request.cwd ?? this.safeCwd,
      approvalPolicy: runtimePermissions.approvalPolicy,
      sandbox: runtimePermissions.sandbox,
      serviceName: "slab_runner",
      developerInstructions: this.buildDeveloperInstructions(request),
      config: this.mcpConfig(request.mcpServers, request.agent.fullAccess),
    };
  }

  private resolvedWorkspace(request: AgentExecutionRequest) {
    const workspace = request.workspace;
    if (!workspace?.repoPath || !workspace.handoffPath || !workspace.branch) {
      return null;
    }
    return {
      repoPath: workspace.repoPath,
      handoffPath: workspace.handoffPath,
      branch: workspace.branch,
    };
  }

  private runtimePermissions(
    permissionMode: AgentExecutionRequest["agent"]["permissionMode"],
  ) {
    if (permissionMode === "yolo") {
      return {
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      } as const;
    }
    if (permissionMode === "full") {
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
      } as const;
    }
    return { approvalPolicy: "on-request", sandbox: "read-only" } as const;
  }

  private mcpConfig(
    servers: McpServerDefinition[],
    fullAccess: boolean,
  ): Record<string, unknown> {
    return {
      mcp_servers: Object.fromEntries(
        servers.map((server) => {
          const policy = effectiveMcpToolPolicy(server, fullAccess);
          return [
            server.name,
            {
              url: server.url,
              http_headers: server.headers,
              enabled: true,
              required: true,
              default_tools_approval_mode:
                policy.defaultMode === "approve" ? "approve" : "prompt",
              ...(Object.keys(policy.tools).length > 0
                ? {
                    tools: Object.fromEntries(
                      Object.entries(policy.tools).map(([tool, mode]) => [
                        tool,
                        {
                          approval_mode:
                            mode === "approve" ? "approve" : "prompt",
                        },
                      ]),
                    ),
                  }
                : {}),
            },
          ];
        }),
      ),
    };
  }

  private buildDeveloperInstructions(request: AgentExecutionRequest): string {
    const sections = [
      `You are the Slab agent named ${request.agent.name}.`,
      `Agent identifier: ${request.agent.id}`,
      `Role: ${request.agent.role}`,
      "Follow these agent instructions:",
      request.agent.instructions,
      "Use only the capabilities exposed by this runtime and its allowed MCP servers.",
    ];
    const workspace = this.resolvedWorkspace(request);
    if (workspace) {
      sections.push(
        [
          "Workspace:",
          `- Repository checkout (your working directory): ${workspace.repoPath}`,
          `- Handoff directory (stage files such as spec.md or plan.md; never committed): ${workspace.handoffPath}`,
          `- Git branch: ${workspace.branch}`,
          "- The checkout has no git remote. Never push and never add a remote; Slab publishes the branch after review.",
          "- You may commit locally on this branch. Do not switch to other branches.",
          "- Never create, edit, or delete files under .github/workflows/ or .gitmodules, not even in an intermediate commit (every commit is checked before publishing).",
          "- Processes still running in the workspace are stopped when the run ends.",
          "- Commands run without per-command approval inside an isolated container.",
        ].join("\n"),
      );
    }
    return sections.join("\n\n");
  }

  private buildTurnMessage(request: AgentExecutionRequest): string {
    if (request.context.length === 0) return request.message;
    const history = request.context
      .map(({ role, body }) => `${role.toUpperCase()}: ${body}`)
      .join("\n\n");
    return [
      "Conversation context supplied by the Slab control plane:",
      history,
      "Current user message:",
      request.message,
    ].join("\n\n");
  }

  private readThreadId(result: unknown): string {
    const id = this.record(this.record(result).thread).id;
    if (typeof id !== "string" || !id) {
      throw new RunnerError(
        "UNKNOWN_RUNTIME_ERROR",
        "Codex returned an invalid thread response",
        502,
      );
    }
    return id;
  }

  private rememberThreadModel(
    result: unknown,
    requestedModel: string | null,
  ): string {
    const threadId = this.readThreadId(result);
    const resolvedModel = this.readResolvedModel(result) ?? requestedModel;
    if (resolvedModel) this.#threadModels.set(threadId, resolvedModel);
    return threadId;
  }

  private readResolvedModel(result: unknown): string | null {
    const model = this.record(result).model;
    if (typeof model !== "string") return null;
    const normalized = model.trim();
    return normalized.length > 0 && normalized.length <= 200
      ? normalized
      : null;
  }

  private readTurnId(result: unknown): string {
    const id = this.record(this.record(result).turn).id;
    if (typeof id !== "string" || !id) {
      throw new RunnerError(
        "UNKNOWN_RUNTIME_ERROR",
        "Codex returned an invalid turn response",
        502,
      );
    }
    return id;
  }

  private handleNotification(message: RpcNotification): void {
    const params = message.params ?? {};
    if (message.method === "serverRequest/resolved") {
      this.handleServerRequestResolved(params);
      return;
    }
    const threadId = params.threadId;
    if (typeof threadId !== "string") return;
    const run = this.#runByThread.get(threadId);
    if (!run || run.settled) return;

    switch (message.method) {
      case "item/agentMessage/delta": {
        if (typeof params.delta === "string") {
          run.emit("assistant.delta", {
            delta: run.redactor.text(params.delta),
            ...(typeof params.itemId === "string"
              ? { itemId: params.itemId }
              : {}),
          });
        }
        break;
      }
      case "item/started":
        this.handleItem(run, params, "started");
        break;
      case "item/completed":
        this.handleItem(run, params, "completed");
        break;
      case "thread/tokenUsage/updated":
        this.handleUsageUpdated(run, params.tokenUsage);
        break;
      case "error": {
        const rawError = params.error;
        const error = this.record(rawError);
        const message =
          typeof error.message === "string"
            ? error.message
            : typeof rawError === "string"
              ? rawError
              : typeof params.message === "string"
                ? params.message
                : "Codex runtime reported an error.";
        run.emit(
          "runtime.warning",
          this.safeRecord(run, {
            message: message.slice(0, 500),
            ...(typeof error.code === "string" ? { code: error.code } : {}),
            ...(typeof error.type === "string" ? { type: error.type } : {}),
            willRetry: params.willRetry === true,
            timestamp: new Date().toISOString(),
            ...(typeof params.itemId === "string"
              ? { itemId: params.itemId }
              : typeof error.itemId === "string"
                ? { itemId: error.itemId }
                : {}),
          }),
        );
        if (params.willRetry !== true) {
          run.lastError = message;
        }
        break;
      }
      case "turn/completed":
        this.handleTurnCompleted(run, params);
        break;
    }
  }

  private handleItem(
    run: ActiveRun,
    params: Record<string, unknown>,
    lifecycle: "started" | "completed",
  ): void {
    const item = this.record(params.item);
    const type = item.type;
    if (type === "agentMessage" && lifecycle === "completed") {
      const phase = item.phase;
      if (
        (phase === "final_answer" || phase === null) &&
        typeof item.text === "string"
      ) {
        run.emit("assistant.completed", {
          message: run.redactor.text(item.text),
          ...(typeof item.id === "string" ? { itemId: item.id } : {}),
        });
      }
      return;
    }
    if (typeof type !== "string" || !TOOL_ITEM_TYPES.has(type)) return;
    const toolId = typeof item.id === "string" ? item.id : "unknown";
    const observedAt = new Date();
    if (lifecycle === "started") {
      if (run.toolStarts.has(toolId)) return;
      run.terminalToolIds.delete(toolId);
      run.toolStarts.set(toolId, {
        startedAt: observedAt.toISOString(),
        timestampMs: observedAt.getTime(),
        data: {},
      });
    } else if (run.terminalToolIds.has(toolId)) {
      return;
    }
    const trackedStart = run.toolStarts.get(toolId);
    const reportedDuration =
      typeof item.durationMs === "number" ? item.durationMs : null;
    const durationMs =
      reportedDuration ??
      (lifecycle === "completed" && trackedStart
        ? Math.max(0, observedAt.getTime() - trackedStart.timestampMs)
        : null);
    const server =
      type === "mcpToolCall" && typeof item.server === "string"
        ? item.server
        : "runtime";
    const tool = this.toolIdentifier(item);
    const argumentsValue = this.toolArguments(item);
    const responseValue = this.toolResponse(item);
    const argumentsMeasurement = measurePayload(argumentsValue, run.redactor);
    const responseMeasurement = measurePayload(responseValue, run.redactor);
    const succeeded =
      lifecycle === "completed" ? this.toolSucceeded(item) : null;
    const searchSummary =
      lifecycle === "completed"
        ? summarizeSearchTool(tool, argumentsValue, responseValue)
        : null;
    const data: Record<string, unknown> = {
      toolId,
      runId: run.runId,
      kind: type,
      name: this.toolName(item),
      server,
      tool,
      ...(typeof item.status === "string" ? { status: item.status } : {}),
      startedAt:
        trackedStart?.startedAt ??
        (lifecycle === "completed" && durationMs !== null
          ? new Date(observedAt.getTime() - durationMs).toISOString()
          : observedAt.toISOString()),
      ...(lifecycle === "completed"
        ? { completedAt: observedAt.toISOString() }
        : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
      argumentsBytes: argumentsMeasurement.bytes,
      argumentsApproxTokens: argumentsMeasurement.approxTokens,
      ...(argumentsMeasurement.preview
        ? { argumentsPreview: argumentsMeasurement.preview }
        : {}),
      ...toolTargetMetadata(server, tool, argumentsValue, run.redactor),
      ...(this.#captureFullToolPayloads
        ? { debugArgumentsPayload: run.redactor.value(argumentsValue) }
        : {}),
      ...(lifecycle === "completed"
        ? {
            responseBytes: responseMeasurement.bytes,
            responseApproxTokens: responseMeasurement.approxTokens,
            ...(responseMeasurement.preview
              ? { responsePreview: responseMeasurement.preview }
              : {}),
            success: succeeded,
            ...(!succeeded ? { reason: "provider_reported_failure" } : {}),
            ...(searchSummary
              ? {
                  searchQuery: searchSummary.query,
                  searchResultCount: searchSummary.resultCount,
                  searchResults: searchSummary.results,
                }
              : {}),
            ...(this.#captureFullToolPayloads
              ? { debugResponsePayload: run.redactor.value(responseValue) }
              : {}),
          }
        : {}),
    };
    if (type === "commandExecution") {
      const command = typeof item.command === "string" ? item.command : "";
      const output =
        typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
      const commandMeasurement = measureText(command, run.redactor);
      const outputMeasurement = measureText(output, run.redactor);
      Object.assign(data, {
        command: commandMeasurement.preview,
        commandBytes: commandMeasurement.bytes,
        commandApproxTokens: commandMeasurement.approxTokens,
        outputBytes: outputMeasurement.bytes,
        outputApproxTokens: outputMeasurement.approxTokens,
        ...(lifecycle === "completed" && outputMeasurement.preview
          ? { outputPreview: outputMeasurement.preview }
          : {}),
        stdoutBytes: null,
        stderrBytes: null,
        stdoutApproxTokens: null,
        stderrApproxTokens: null,
        streamBreakdownAvailable: false,
      });
    }
    const safeData = this.safeRecord(run, data);
    if (lifecycle === "started" && trackedStart) {
      trackedStart.data = safeData;
      trackedStart.server = server;
      trackedStart.tool = tool;
      const context = writeApprovalContext(
        server,
        tool,
        argumentsValue,
        run.redactor,
      );
      trackedStart.approvalArguments = context.toolArguments;
      trackedStart.writeContextRedacted = context.writeContextRedacted === true;
    }
    run.emit(
      lifecycle === "started"
        ? "tool.started"
        : succeeded
          ? "tool.completed"
          : "tool.failed",
      safeData,
    );
    if (lifecycle === "completed") {
      run.toolStarts.delete(toolId);
      run.terminalToolIds.add(toolId);
    }
  }

  private handleUsageUpdated(run: ActiveRun, value: unknown): void {
    const usage = this.safeRecord(run, value);
    const last = this.record(usage.last);
    const inputTokens = this.number(last.inputTokens);
    const cachedInputTokens = this.number(last.cachedInputTokens);
    run.usageCallIndex += 1;
    run.emit("usage.updated", {
      ...usage,
      ...(run.model ? { model: run.model } : {}),
      ...(run.effort ? { reasoningEffort: run.effort } : {}),
      callIndex: run.usageCallIndex,
      inputTokens,
      cachedInputTokens,
      uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
      outputTokens: this.number(last.outputTokens),
      reasoningOutputTokens: this.number(last.reasoningOutputTokens),
      totalTokens: this.number(last.totalTokens),
      modelContextWindow:
        typeof usage.modelContextWindow === "number"
          ? usage.modelContextWindow
          : null,
    });
  }

  private toolIdentifier(item: Record<string, unknown>): string {
    if (item.type === "commandExecution") return "shell";
    if (typeof item.tool === "string") return item.tool;
    return this.toolName(item);
  }

  private toolArguments(item: Record<string, unknown>): unknown {
    if (item.type === "commandExecution") return item.command ?? "";
    if (item.type === "sleep") return { durationMs: item.durationMs };
    if ("arguments" in item) return item.arguments;
    return null;
  }

  private toolResponse(item: Record<string, unknown>): unknown {
    if (item.type === "commandExecution") return item.aggregatedOutput ?? "";
    if (item.type === "mcpToolCall") return item.result ?? item.error ?? null;
    if (item.type === "dynamicToolCall") return item.contentItems ?? null;
    return null;
  }

  private toolSucceeded(item: Record<string, unknown>): boolean {
    switch (item.type) {
      case "commandExecution":
        return item.status === "completed" && item.exitCode === 0;
      case "mcpToolCall":
        return item.status === "completed" && !item.error;
      case "dynamicToolCall":
        return typeof item.success === "boolean"
          ? item.success
          : item.status === "completed";
      case "fileChange":
      case "collabAgentToolCall":
        return item.status === "completed";
      case "webSearch":
      case "imageView":
      case "sleep":
        return true;
      case "imageGeneration":
        return item.status !== "failed" && item.failure === null;
      default:
        return false;
    }
  }

  private number(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  private toolName(item: Record<string, unknown>): string {
    if (item.type === "mcpToolCall") {
      return [item.server, item.tool]
        .filter((part) => typeof part === "string")
        .join(".");
    }
    if (typeof item.tool === "string") return item.tool;
    const names: Record<string, string> = {
      commandExecution: "shell",
      fileChange: "file_change",
      webSearch: "web_search",
      imageView: "image_view",
      imageGeneration: "image_generation",
      sleep: "clock.sleep",
      collabAgentToolCall: "agent_collaboration",
    };
    return typeof item.type === "string"
      ? (names[item.type] ?? item.type)
      : "tool";
  }

  private handleTurnCompleted(
    run: ActiveRun,
    params: Record<string, unknown>,
  ): void {
    const turn = this.record(params.turn);
    const status = turn.status;
    if (status === "completed") this.finish(run);
    else if (status === "interrupted" || run.cancelRequested) {
      this.finish(
        run,
        new RunnerError("RUN_CANCELLED", "Run was cancelled", 409),
      );
    } else {
      const turnError = this.record(turn.error);
      const message =
        run.lastError ??
        (typeof turnError.message === "string"
          ? turnError.message
          : "Runtime turn failed");
      this.finish(run, normalizeRuntimeError(new Error(message)));
    }
  }

  private handleServerRequest(message: RpcServerRequest): void {
    const params = message.params ?? {};
    if (message.method === "currentTime/read") {
      this.connection.respond(message.id, {
        currentTimeAt: Math.floor(Date.now() / 1_000),
      });
      return;
    }
    const threadId = params.threadId;
    if (typeof threadId !== "string") return;
    const run = this.#runByThread.get(threadId);
    if (!run || run.settled) return;
    if (
      ![
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
        "item/permissions/requestApproval",
        "mcpServer/elicitation/request",
      ].includes(message.method)
    ) {
      return;
    }

    const governedTool = this.mcpElicitationPolicy(message, run);
    if (governedTool?.mode === "approve") {
      this.connection.respond(message.id, {
        action: "accept",
        content: null,
        _meta: null,
      });
      run.emit("approval.resolved", {
        decision: "auto",
        kind: "mcp_elicitation",
        server: governedTool.server,
        tool: governedTool.tool,
      });
      return;
    }
    if (governedTool?.mode === "deny") {
      this.connection.respond(message.id, {
        action: "decline",
        content: null,
        _meta: null,
      });
      run.emit("approval.resolved", {
        decision: "policy_denied",
        kind: "mcp_elicitation",
        server: governedTool.server,
        tool: governedTool.tool,
      });
      return;
    }

    const approvalId = randomUUID();
    const pendingTool = this.pendingToolApproval(run, params);
    const approval: NativeApproval = {
      id: approvalId,
      nativeId: message.id,
      method: message.method,
      params,
    };
    run.approvals.set(approvalId, approval);
    run.approvalsByNativeId.set(String(message.id), approvalId);
    run.emit(
      "approval.required",
      this.safeRecord(run, {
        approvalId,
        kind: this.approvalKind(message.method),
        ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
        ...(typeof params.command === "string"
          ? { command: params.command }
          : {}),
        ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
        ...(typeof params.itemId === "string" ? { toolId: params.itemId } : {}),
        ...(typeof params.serverName === "string"
          ? { server: params.serverName }
          : {}),
        ...(typeof params.message === "string"
          ? { message: params.message }
          : {}),
        ...(pendingTool
          ? {
              tool: pendingTool.tool,
              toolId: pendingTool.toolId,
              toolArguments: pendingTool.arguments,
              ...(pendingTool.writeContextRedacted
                ? { writeContextRedacted: true }
                : {}),
            }
          : governedTool && governedTool.tool !== "unknown"
            ? { tool: governedTool.tool }
            : {}),
      }),
    );
  }

  private pendingToolApproval(
    run: ActiveRun,
    params: Record<string, unknown>,
  ): {
    toolId: string;
    tool: string;
    arguments: unknown;
    writeContextRedacted?: boolean;
  } | null {
    const server =
      typeof params.serverName === "string" ? params.serverName : null;
    const prompt = typeof params.message === "string" ? params.message : null;
    const promptTool = prompt
      ? /^Allow the [^\n]+ MCP server to run tool "([^"]+)"\?$/.exec(
          prompt,
        )?.[1]
      : null;
    const requestedToolId =
      typeof params.itemId === "string" ? params.itemId : null;
    const candidates = [...run.toolStarts.entries()].filter(
      ([toolId, started]) => {
        if (requestedToolId && toolId !== requestedToolId) return false;
        if (server && started.server !== server) return false;
        if (promptTool && started.tool !== promptTool) return false;
        return (
          requiresExactWriteContext(started.server, started.tool) &&
          started.approvalArguments !== undefined
        );
      },
    );
    if (candidates.length !== 1) return null;
    const match = candidates[0];
    if (!match) return null;
    const [toolId, started] = match;
    return {
      toolId,
      tool: started.tool ?? promptTool ?? "unknown",
      arguments: started.approvalArguments,
      writeContextRedacted: started.writeContextRedacted === true,
    };
  }

  private handleServerRequestResolved(params: Record<string, unknown>): void {
    const threadId = params.threadId;
    if (typeof threadId !== "string") return;
    const run = this.#runByThread.get(threadId);
    if (!run || !this.isRpcId(params.requestId)) return;
    const nativeId = String(params.requestId);
    const approvalId = run.approvalsByNativeId.get(nativeId);
    if (!approvalId) return;
    run.approvalsByNativeId.delete(nativeId);
    run.approvals.delete(approvalId);
    run.emit("approval.resolved", {
      approvalId,
      decision: "runtime",
    });
  }

  private approvalKind(method: string): string {
    if (method.includes("commandExecution")) return "command";
    if (method.includes("fileChange")) return "file_change";
    if (method.includes("permissions")) return "permissions";
    return "mcp_elicitation";
  }

  private mcpElicitationPolicy(
    message: RpcServerRequest,
    run: ActiveRun,
  ): {
    server: string;
    tool: string;
    mode: "approve" | "prompt" | "deny";
  } | null {
    if (message.method !== "mcpServer/elicitation/request") return null;
    const params = message.params ?? {};
    const server = params.serverName;
    const prompt = params.message;
    if (typeof server !== "string") {
      return { server: "unknown", tool: "unknown", mode: "deny" };
    }
    const serverKind = MCP_SERVER_ALIASES[server] ?? server;
    const definition = run.mcpServers.find(
      ({ name }) => name === server || name === serverKind,
    );
    if (!definition) return { server, tool: "unknown", mode: "deny" };
    const promptTool =
      typeof prompt === "string"
        ? /^Allow the [^\n]+ MCP server to run tool "([^"]+)"\?$/.exec(
            prompt,
          )?.[1]
        : null;
    const requestedToolId =
      typeof params.itemId === "string" ? params.itemId : null;
    const openTools = [...run.toolStarts.entries()].filter(
      ([toolId, started]) =>
        (!requestedToolId || toolId === requestedToolId) &&
        started.server === server &&
        typeof started.tool === "string",
    );
    const correlatedTool =
      openTools.length === 1 ? openTools[0]?.[1].tool : null;
    if (promptTool && correlatedTool && promptTool !== correlatedTool) {
      return { server, tool: correlatedTool, mode: "deny" };
    }
    const tool = correlatedTool ?? promptTool;
    if (!tool) {
      const policy = effectiveMcpToolPolicy(definition, run.fullAccess);
      const containsDeny =
        policy.defaultMode === "deny" ||
        Object.values(policy.tools).some((mode) => mode === "deny");
      return {
        server,
        tool: "unknown",
        mode: containsDeny ? "deny" : "prompt",
      };
    }
    return {
      server,
      tool,
      mode: effectiveMcpToolMode(definition, tool, run.fullAccess),
    };
  }

  private approvalResponse(
    approval: NativeApproval,
    decision: "approve" | "deny",
  ): Record<string, unknown> {
    if (approval.method === "item/permissions/requestApproval") {
      const requested = this.record(approval.params.permissions);
      return {
        permissions:
          decision === "approve"
            ? {
                ...(requested.network ? { network: requested.network } : {}),
                ...(requested.fileSystem
                  ? { fileSystem: requested.fileSystem }
                  : {}),
              }
            : {},
        scope: "turn",
      };
    }
    if (approval.method === "mcpServer/elicitation/request") {
      return {
        action: decision === "approve" ? "accept" : "decline",
        content: null,
        _meta: null,
      };
    }
    return { decision: decision === "approve" ? "accept" : "decline" };
  }

  private async interrupt(run: ActiveRun): Promise<void> {
    if (!run.turnId) return;
    try {
      await this.connection.request("turn/interrupt", {
        threadId: run.threadId,
        turnId: run.turnId,
      });
    } catch (error) {
      if (!run.settled) throw normalizeRuntimeError(error);
    }
  }

  private handleCrash(): void {
    for (const run of [...this.#runs.values()]) {
      this.finish(
        run,
        new RunnerError("RUNTIME_CRASHED", "Codex runtime crashed", 502),
      );
    }
    // The next Codex process starts with nothing loaded.
    this.#threadLastUsedAt.clear();
  }

  private finish(run: ActiveRun, error?: Error): void {
    if (run.settled) return;
    this.failOpenTools(run);
    run.settled = true;
    this.#runs.delete(run.runId);
    if (this.#runByThread.get(run.threadId) === run) {
      this.#runByThread.delete(run.threadId);
    }
    this.#threadModels.delete(run.threadId);
    this.#threadLastUsedAt.set(run.threadId, Date.now());
    run.approvals.clear();
    run.approvalsByNativeId.clear();
    run.terminalToolIds.clear();
    if (error) run.reject(error);
    else run.resolve();
  }

  private failOpenTools(run: ActiveRun): void {
    failOpenTools({
      emit: run.emit,
      starts: run.toolStarts,
      terminalIds: run.terminalToolIds,
      normalize: (toolId, event) =>
        this.safeRecord(run, {
          ...event,
          toolId,
          runId: run.runId,
        }),
    });
  }

  private safeRecord(run: ActiveRun, value: unknown): Record<string, unknown> {
    const redacted = run.redactor.value(value);
    return this.record(redacted);
  }

  private record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private isRpcId(value: unknown): value is RpcId {
    return typeof value === "string" || typeof value === "number";
  }
}
