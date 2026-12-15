import { describe, expect, test } from "bun:test";
import { JobTitles } from "./job-title";

const prompt = { atPrompt: true, title: "zsh — shop", pgid: 100 };
const job = (title: string, pgid: number) => ({ atPrompt: false, title, pgid });

describe("child terminal job titles", () => {
  test("a job titles the terminal only after two consecutive samples; the prompt title applies at once", () => {
    const j = new JobTitles();
    expect(j.observe("t", prompt)).toBe("zsh — shop");
    expect(j.observe("t", job("ls -la", 200))).toBeUndefined(); // short-lived: seen once
    expect(j.observe("t", prompt)).toBe("zsh — shop");
    expect(j.observe("t", job("pnpm dev", 300))).toBeUndefined();
    expect(j.observe("t", job("pnpm dev", 300))).toBe("pnpm dev");
    expect(j.observe("t", job("pnpm dev", 300))).toBe("pnpm dev");
  });

  test("a sequence (`npm i && npm run dev`) follows each job that lasts", () => {
    const j = new JobTitles();
    j.observe("t", job("npm i", 200));
    expect(j.observe("t", job("npm i", 200))).toBe("npm i");
    expect(j.observe("t", job("npm run dev", 300))).toBeUndefined();
    expect(j.observe("t", job("npm run dev", 300))).toBe("npm run dev");
  });

  test("a loop keeps its head job's title while it runs, not `sleep 30`", () => {
    const j = new JobTitles();
    const titles: (string | undefined)[] = [];
    let pgid = 200;
    for (let i = 0; i < 3; i++) {
      titles.push(j.observe("t", job("node --test", pgid)), j.observe("t", job("node --test", pgid)));
      pgid++;
      for (let k = 0; k < 4; k++) titles.push(j.observe("t", job("sleep 30", pgid)));
      pgid++;
    }
    // First round: both jobs show (no loop known yet); from the second `node --test` on the loop keeps that title.
    expect(titles.slice(0, 6)).toEqual([undefined, "node --test", undefined, "sleep 30", "sleep 30", "sleep 30"]);
    expect(new Set(titles.slice(6))).toEqual(new Set(["node --test"]));
    // Back at the prompt the loop is over.
    expect(j.observe("t", prompt)).toBe("zsh — shop");
    expect(j.observe("t", job("sleep 30", 900))).toBeUndefined();
  });

  test("a loop whose head is too short to be sampled still stops flapping on the job that repeats", () => {
    const j = new JobTitles();
    expect(j.observe("t", job("sleep 5", 200))).toBeUndefined();
    expect(j.observe("t", job("sleep 5", 200))).toBe("sleep 5");
    expect(j.observe("t", job("curl -s localhost", 201))).toBeUndefined();
    expect(j.observe("t", job("sleep 5", 202))).toBe("sleep 5");
    expect(j.observe("t", job("curl -s localhost", 203))).toBe("sleep 5");
  });

  test("terminals that are gone are forgotten", () => {
    const j = new JobTitles();
    j.observe("a", job("vim", 200));
    j.retain(["b"]);
    expect(j.observe("a", job("vim", 200))).toBeUndefined();
  });
});
