import { expect, test } from "bun:test";
import type { Agent } from "@ccx/protocol";
import { agentPath } from "./agent-path";

const agent = (n: number, status = "running", parent?: number) =>
  ({
    id: `toolu_${n}`,
    agentId: `a${n}`,
    label: `Job ${n}`,
    status,
    startedAt: n,
    ...(parent ? { parentAgentId: `a${parent}` } : {}),
  }) as unknown as Agent;

test("agentPath: the rows as Claude Code lists them", () => {
  const agents = [
    agent(5),
    agent(1, "done"),
    agent(2),
    agent(3, "done"),
    agent(4, "running", 3),
    agent(6, "running", 3),
  ];
  expect(agentPath(agents, "toolu_2")).toEqual([{ row: 0, label: "Job 2" }]);
  // 3 has ended, and is listed while its own agents run.
  expect(agentPath(agents, "toolu_5")).toEqual([{ row: 2, label: "Job 5" }]);
  expect(agentPath(agents, "toolu_6")).toEqual([
    { row: 1, label: "Job 3" },
    { row: 1, label: "Job 6" },
  ]);
  expect(agentPath(agents, "toolu_1")).toBeUndefined();
  expect(agentPath(agents, "toolu_9")).toBeUndefined();
});
