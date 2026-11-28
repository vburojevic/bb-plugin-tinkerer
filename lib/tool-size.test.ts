import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SHARED_INSTRUCTIONS, buildTools } from "./tools";

// Antigravity loads every bb tool up front and, once a session's tools pass about 20,000 bytes, leaves out the
// largest ones, which then cannot be called. It counts each tool as the compact JSON of {name, description,
// parameters} that bb hands it, with < > & escaped; bb converts a zod schema with toJSONSchema (input side).
function stored(tool: { name: string; description: string; parameters: z.ZodType }): number {
  const parameters = z.toJSONSchema(tool.parameters, { io: "input" });
  return Buffer.byteLength(
    JSON.stringify({ name: tool.name, description: tool.description, parameters }).replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`),
  );
}

describe("agent tool sizes", () => {
  const tools = buildTools({} as never);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  it("keeps the seven tools about 40% under the 5,465 bytes they took", () => {
    expect(tools.reduce((sum, tool) => sum + stored(tool), 0)).toBeLessThanOrEqual(3300);
    for (const tool of tools) expect(stored(tool), tool.name).toBeLessThanOrEqual(800);
  });

  it("keeps the community warning and the posting rules in the instructions, and every limit in zod", () => {
    expect(byName.tinkerer_me.instructions).toBe(SHARED_INSTRUCTIONS);
    expect(SHARED_INSTRUCTIONS).toMatch(/visible under their name/);
    expect(byName.tinkerer_post.description).toMatch(/under the user's name/);
    expect(byName.tinkerer_post.instructions).toMatch(/Never post without being asked, never post twice, never post filler/);
    expect(byName.tinkerer_post.parameters.safeParse({ content: "x".repeat(4001) }).success).toBe(false);
    expect(byName.tinkerer_timeline.parameters.safeParse({ limit: 31 }).success).toBe(false);
    expect(byName.tinkerer_lockin.parameters.safeParse({ action: "start", title: "x".repeat(201) }).success).toBe(false);
  });
});
