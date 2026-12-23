import { expect, test } from "bun:test";
import { ModelList } from "./models";

const answer = (models: unknown) =>
  [
    '{"type":"system","subtype":"init"}',
    JSON.stringify({
      type: "control_response",
      response: { response: { account: { email: "me@example.com" }, models } },
    }),
  ].join("\n");

test("the models Claude Code lists: asked once, again after ten minutes, and after a failure", async () => {
  let now = 0;
  let asked = 0;
  let output = "not signed in";
  const run = async () => {
    asked++;
    return output;
  };
  const list = new ModelList({ claudeBin: "claude", cwd: "/", env: {}, now: () => now, run });
  await expect(list.list()).rejects.toThrow("did not say which models");

  output = answer([
    {
      value: "opus",
      displayName: "Opus",
      description: "Opus 5.6",
      resolvedModel: "claude-opus-5-6",
      supportedEffortLevels: ["low", "high"],
    },
    { value: "old", displayName: "Old" },
  ]);
  const models = [
    { id: "opus", name: "Opus", description: "Opus 5.6", modelId: "claude-opus-5-6", efforts: ["low", "high"] },
    { id: "old", name: "Old", efforts: [] },
  ];
  expect(await Promise.all([list.list(), list.list()])).toEqual([models, models]);
  expect(asked).toBe(2);
  now += 11 * 60_000;
  await list.list();
  expect(asked).toBe(3);
});
