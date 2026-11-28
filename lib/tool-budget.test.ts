import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { z } from "zod";
import plugin from "../server";
import { buildTools, LOCKIN_ACTIONS, type ToolDeps } from "./tools";

/**
 * Antigravity drops the largest tools once a session's MCP definitions pass
 * about 20,000 bytes. Measure each tool the way agy encodes it: compact JSON
 * of { name, description, parameters } with <, >, & unicode-escaped.
 */
const BUDGET: Record<string, number> = {
  tinkerer_post: 460,
  tinkerer_timeline: 350,
  tinkerer_notifications: 360,
  tinkerer_lockin: 350,
  tinkerer_call: 360,
  tinkerer_search: 280,
  tinkerer_me: 240,
};
const TOTAL_BUDGET = 2200;
const SDK_INSTRUCTIONS_CAP = 4096;

function definitionBytes(tool: { name: string; description: string; inputSchema?: unknown; parameters?: z.ZodType }): number {
  const schema = (tool.inputSchema ?? tool.parameters) as { toJSONSchema?: unknown } | undefined;
  const parameters =
    schema && typeof schema.toJSONSchema === "function"
      ? z.toJSONSchema(schema as z.ZodType, { io: "input" })
      : schema;
  const wire = JSON.stringify({ name: tool.name, description: tool.description, parameters }).replace(
    /[<>&]/g,
    (c) => `\\u00${c.charCodeAt(0).toString(16)}`,
  );
  return Buffer.byteLength(wire, "utf8");
}

function makeDeps(confirmAgentPosts = true) {
  const call = vi.fn(async (path: string) => {
    if (path === "post/timeline" || path === "topic/feed" || path === "notification/list") {
      return { items: [], nextCursor: null };
    }
    return {};
  });
  const requestPostApproval = vi.fn(async () => false);
  const createPost = vi.fn(async () => {
    throw new Error("should not create post");
  });
  const lockIn = {
    state: vi.fn(async () => ({ state: { current: null, participants: [], serverNow: "" }, todos: [] })),
    start: vi.fn(async () => ({ current: null, participants: [], serverNow: "" })),
    finish: vi.fn(async () => ({ current: null, participants: [], serverNow: "" })),
    addTodo: vi.fn(async () => []),
    completeTodo: vi.fn(async () => []),
  };
  const markNotificationsRead = vi.fn(async () => {});
  const deps: ToolDeps = {
    client: { call } as unknown as ToolDeps["client"],
    settings: () => ({ confirmAgentPosts, allowAgentWrites: false, defaultTimeline: true }),
    requestPostApproval,
    createPost,
    lockIn,
    markNotificationsRead,
  };
  return { deps, call, requestPostApproval, createPost, lockIn, markNotificationsRead };
}

const ctx = { threadId: "thr_test", projectId: "proj_test", signal: new AbortController().signal };
const long = (n: number) => "x".repeat(n);

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length) disposers.pop()?.();
  vi.unstubAllGlobals();
});

async function bootHost() {
  const calls: Array<{ path: string; input: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url).replace("https://app.tinkerer.club/api/v1/", "");
      const input = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ path, input });
      if (path === "post/timeline" || path === "topic/feed" || path === "notification/list") {
        return new Response(JSON.stringify({ data: { items: [], nextCursor: null }, path }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (path === "search/all" || path === "topic/list") {
        return new Response(JSON.stringify({ data: {}, path }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { current: null, participants: [], serverNow: "" }, path }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "tinkerer",
    settings: { apiKey: "tnk_test", confirmAgentPosts: true },
  });
  await plugin(bb);
  disposers.push(() => void harness.lifecycle.dispose());
  return { harness, calls };
}

describe("tinkerer tool definitions fit agy's budget (registered via server.ts)", () => {
  it("keeps every registered tool under its byte bound and all 7 under total budget", async () => {
    const { harness } = await bootHost();
    const tools = harness.inspection.registrations.agentTools;
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(BUDGET).sort());
    let total = 0;
    for (const tool of tools) {
      const bytes = definitionBytes(tool);
      total += bytes;
      expect({ tool: tool.name, within: bytes <= BUDGET[tool.name]! ? "ok" : bytes }).toEqual({
        tool: tool.name,
        within: "ok",
      });
    }
    expect(total).toBeLessThanOrEqual(TOTAL_BUDGET);
  });

  it("describes every tool in one sentence and forwards instructions within the SDK cap", async () => {
    const { harness } = await bootHost();
    const tools = harness.inspection.registrations.agentTools;
    for (const tool of tools) {
      expect(tool.description.trim().split(/(?<=\.)\s+/)).toHaveLength(1);
      expect(tool.instructions).toContain("Tinkerer Club is a real community");
      expect((tool.instructions ?? "").length).toBeLessThanOrEqual(SDK_INSTRUCTIONS_CAP);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const action of LOCKIN_ACTIONS) {
      expect(byName.tinkerer_lockin.instructions).toContain(action);
    }
    expect(byName.tinkerer_timeline.instructions).toContain('::tinkerer{post="<id>"}');
    expect(byName.tinkerer_post.instructions).toContain("confirm=true");
    expect(byName.tinkerer_post.instructions).toContain("confirm before agent posts");
    expect(byName.tinkerer_call.instructions).toContain("allow agent writes via tinkerer_call");
  });
});

const BREAKING: Array<[string, string, Record<string, unknown>]> = [
  ["tinkerer_timeline", "limit below 1", { limit: 0 }],
  ["tinkerer_timeline", "limit above 30", { limit: 31 }],
  ["tinkerer_timeline", "non-integer limit", { limit: 2.5 }],
  ["tinkerer_search", "empty query", { query: "   " }],
  ["tinkerer_search", "query over 200 chars", { query: long(201) }],
  ["tinkerer_notifications", "limit below 1", { limit: 0 }],
  ["tinkerer_notifications", "limit above 50", { limit: 51 }],
  ["tinkerer_notifications", "non-integer limit", { limit: 2.5 }],
  ["tinkerer_post", "empty content", { content: "  " }],
  ["tinkerer_post", "empty content with confirm=true", { content: "  ", confirm: true }],
  ["tinkerer_post", "content over 4,000 chars", { content: long(4001), confirm: true }],
  ["tinkerer_post", "more than 10 topicSlugs", { content: "hi", topicSlugs: Array(11).fill("ai"), confirm: true }],
  ["tinkerer_lockin", "unknown action", { action: "pause" }],
  ["tinkerer_lockin", "title over 200 chars", { action: "start", title: long(201) }],
  ["tinkerer_call", "empty procedure", { procedure: "  " }],
];

describe("strict runtime limits still hold after schema compaction", () => {
  it.each(BREAKING)("%s rejects %s with zero side effects", async (name, _label, input) => {
    const spies = makeDeps(true);
    const tool = buildTools(spies.deps).find((t) => t.name === name)!;
    await expect(tool.execute(input, ctx)).rejects.toThrow(
      new RegExp(`^tool "${name}" arguments are invalid: `),
    );
    expect(spies.call).not.toHaveBeenCalled();
    expect(spies.requestPostApproval).not.toHaveBeenCalled();
    expect(spies.createPost).not.toHaveBeenCalled();
    expect(spies.markNotificationsRead).not.toHaveBeenCalled();
    expect(spies.lockIn.state).not.toHaveBeenCalled();
    expect(spies.lockIn.start).not.toHaveBeenCalled();
    expect(spies.lockIn.finish).not.toHaveBeenCalled();
    expect(spies.lockIn.addTodo).not.toHaveBeenCalled();
    expect(spies.lockIn.completeTodo).not.toHaveBeenCalled();
  });

  it("rejects root null on direct execute calls", async () => {
    const spies = makeDeps(true);
    const tool = buildTools(spies.deps).find((t) => t.name === "tinkerer_timeline")!;
    await expect(tool.execute(null, ctx)).rejects.toThrow(/arguments are invalid/);
  });

  it("applies moved trim transforms and defaults across two-stage host execution", async () => {
    const { harness, calls } = await bootHost();

    // Defaults: timeline limit=10, notifications limit=20/unreadOnly=false/markRead=false, call input={}
    await harness.behavior.callAgentTool("tinkerer_timeline", {});
    expect(calls.find((c) => c.path === "post/timeline")?.input).toMatchObject({ limit: 10 });

    await harness.behavior.callAgentTool("tinkerer_notifications", {});
    expect(calls.find((c) => c.path === "notification/list")?.input).toMatchObject({ limit: 20 });

    await harness.behavior.callAgentTool("tinkerer_call", { procedure: "  topic/list  " });
    expect(calls.find((c) => c.path === "topic/list")?.input).toEqual({});

    // Trimming: search query & post content (with default topicSlugs=[], queue=false, confirm=false)
    await harness.behavior.callAgentTool("tinkerer_search", { query: "  swiftui  " });
    expect(calls.find((c) => c.path === "search/all")?.input).toEqual({ query: "swiftui" });

    const preview = String(await harness.behavior.callAgentTool("tinkerer_post", { content: "  shipped it  " }));
    expect(preview).toContain("---\nshipped it\n---");
    expect(preview).toContain("topics: none");
    expect(preview).toContain("publish now");
    expect(preview).toContain("Not posted");
    expect(harness.inspection.pendingInteractions).toEqual([]);

    // Trimming: lockin title
    const spies = makeDeps(false);
    const lockin = buildTools(spies.deps).find((t) => t.name === "tinkerer_lockin")!;
    await lockin.execute({ action: "start", title: "  deep focus  " }, ctx);
    expect(spies.lockIn.start).toHaveBeenCalledWith("deep focus", ctx.threadId);
  });
});
