import { expect, test } from "bun:test";
import { InMemoryEventBus } from "../events";
import { LiveText, MAX_WHOLE } from "./live-text";

const GAP = 15;

function setup() {
  const bus = new InMemoryEventBus();
  const sent: { messageId: string; part: number; text: string; final: boolean }[] = [];
  bus.on("transcript.partial", (e) => {
    const { messageId, part, text, final } = e.payload;
    sent.push({ messageId, part, text, final });
  });
  const live = new LiveText(bus, GAP);
  const take = (id: string, index: number, delta: string, final = false, more = {}) =>
    live.take("thr_a", "s1", { message_id: id, index, delta, final, ...more });
  return { live, sent, take };
}

test("the first lines go out at once, the next ones together, and the end without waiting", async () => {
  const { sent, take } = setup();
  take("m1", 0, "a\n");
  expect(sent).toEqual([{ messageId: "m1", part: 0, text: "a\n", final: false }]);
  take("m1", 1, "b\n");
  take("m1", 2, "c\n");
  expect(sent).toHaveLength(1);
  await Bun.sleep(GAP * 3);
  expect(sent[1]).toEqual({ messageId: "m1", part: 1, text: "b\nc\n", final: false });
  take("m1", 3, "d\n");
  take("m1", 4, "e", true);
  expect(sent.slice(2).map((s) => [s.part, s.text, s.final])).toEqual([
    [2, "d\n", false],
    [3, "e", true],
  ]);
  await Bun.sleep(GAP * 3);
  expect(sent).toHaveLength(4);
});

test("a batch that overtook another waits for it", () => {
  const { sent, take } = setup();
  take("m1", 0, "a\n");
  take("m1", 3, "d", true);
  take("m1", 2, "c\n");
  expect(sent).toHaveLength(1);
  take("m1", 1, "b\n");
  expect(sent[1]).toEqual({ messageId: "m1", part: 1, text: "b\nc\nd", final: true });
  // One of the message before, late: the new one goes on.
  take("m2", 0, "x\n");
  take("m1", 1, "b\n");
  take("m2", 1, "y", true);
  expect(sent.slice(2).map((s) => s.text)).toEqual(["x\n", "y"]);
});

test("after a lost batch nothing more is sent; the next message starts again", () => {
  const { sent, take } = setup();
  take("m1", 0, "a\n");
  take("m1", 2, "c\n", true);
  take("m1", 3, "d\n");
  take("m2", 1, "late\n");
  expect(sent.map((s) => s.text)).toEqual(["a\n"]);
  take("m3", 0, "whole", true);
  expect(sent.at(-1)).toEqual({ messageId: "m3", part: 0, text: "whole", final: true });
});

test("subagents and malformed payloads are ignored, and nothing goes out after the turn ended", async () => {
  const { live, sent, take } = setup();
  take("m1", 0, "x\n", false, { agent_id: "ag1" });
  live.take("thr_a", "s1", { message_id: 1, index: 0, delta: "x" });
  live.take("thr_a", "s1", { message_id: "m1", index: 0 });
  expect(sent).toEqual([]);
  take("m1", 0, "a\n");
  take("m1", 1, "b\n");
  live.drop("thr_a");
  await Bun.sleep(GAP * 3);
  expect(sent.map((s) => s.text)).toEqual(["a\n"]);
});

test("a client that missed the parts gets the text sent so far as one whole part; the next part follows on", async () => {
  const { live, sent, take } = setup();
  expect(live.whole()).toEqual([]);
  take("m1", 0, "a\n");
  take("m1", 1, "b\n");
  await Bun.sleep(GAP * 3);
  take("m1", 2, "c\n");
  take("m1", 3, "d\n");
  expect(sent.map((s) => s.part)).toEqual([0, 1, 2]);
  expect(live.whole()).toEqual([
    { threadId: "thr_a", sessionId: "s1", messageId: "m1", part: 2, text: "a\nb\nc\n", final: false, whole: true },
  ]);
  await Bun.sleep(GAP * 3);
  expect(sent.at(-1)).toEqual({ messageId: "m1", part: 3, text: "d\n", final: false });
  take("m1", 4, "e", true);
  expect(live.whole()).toEqual([]);
});

test("a reply longer than MAX_WHOLE is not sent whole", async () => {
  const { live, sent, take } = setup();
  take("m1", 0, "x".repeat(MAX_WHOLE));
  expect(live.whole().map((p) => p.text.length)).toEqual([MAX_WHOLE]);
  take("m1", 1, "y\n");
  await Bun.sleep(GAP * 3);
  expect(sent).toHaveLength(2);
  expect(live.whole()).toEqual([]);
});
