/** What the fakes answer about agents and handoffs is what the protocol allows: clients are built against them. */
import { expect, test } from "bun:test";
import { type HandoffRequest, SCHEMAS } from "@ccx/protocol";
import Ajv2020 from "ajv/dist/2020";
import { InMemoryEventBus } from "../events";
import { FakeAvailableAgents, FakeHandoffService, FakeThreadService, fakeThread } from "./fake";

const ajv = new Ajv2020({ strict: true });
for (const [file, schema] of Object.entries(SCHEMAS)) ajv.addSchema(structuredClone(schema), file);
const invalid = (name: string, body: unknown) => {
  const check = ajv.getSchema(`api.schema.json#/$defs/${name}`);
  return check?.(body) ? undefined : (check?.errors ?? `no schema ${name}`);
};

test("a thread goes to Codex, comes back, and is valid at every step", async () => {
  const bus = new InMemoryEventBus();
  const threads = new FakeThreadService(bus);
  threads.availableAgents = new FakeAvailableAgents().current();
  threads.threads.set("thr_1", fakeThread("thr_1", { activeSessionId: "ses_1", status: "working" }));
  const handoff = new FakeHandoffService(threads.threads, bus);

  const preview = await handoff.preview("thr_1", "codex");
  expect(invalid("HandoffPreview", preview)).toBeUndefined();
  expect(preview).toMatchObject({ from: "claude", to: "codex", recipient: "OpenAI", warnings: [{ kind: "working" }] });
  const req: HandoffRequest = { to: "codex", digest: preview.digest };
  await expect(handoff.start("thr_1", req)).rejects.toThrow(/still working/);
  await expect(handoff.start("thr_1", { ...req, digest: "old", stopWork: true })).rejects.toThrow(/changed/);

  const started = await handoff.start("thr_1", { ...req, stopWork: true });
  expect(started).toMatchObject({ agent: "codex", handoff: { state: "starting", sessionId: "ses_1" } });
  expect(started.activeSessionId).toBeUndefined();
  // A second tap.
  expect(await handoff.start("thr_1", req)).toEqual(started);
  expect(invalid("UpdateThreadResponse", { thread: handoff.finish("thr_1", "Codex ended.") })).toBeUndefined();
  const back = await handoff.undo("thr_1");
  expect(back.agent).toBe("claude");
  expect(back.activeSessionId).toBe("ses_1");

  const { thread } = await threads.createThread({ projectId: "prj_01test", agent: "codex" });
  expect(thread.agent).toBe("codex");
  expect(invalid("ListAgentsResponse", { agents: threads.snapshot().availableAgents })).toBeUndefined();
});
