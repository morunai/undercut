/**
 * Child process for crash.test.ts: writes threads + sessions in a loop and reports each committed
 * index on stdout until it is SIGKILLed. Usage: bun crash-child.fixture.ts <db path>
 */
import { makeProject, makeSession, makeThread, T0 } from "./fixtures";
import { createStore } from "./sqlite";

const path = process.argv[2];
if (!path) throw new Error("usage: crash-child.fixture.ts <db path>");

let now = T0;
const store = createStore({ path, clock: { now: () => now } });
if (!store.getProject("prj_a")) store.insertProject(makeProject());

for (let i = 0; ; i++) {
  now += 1;
  const id = `thr_${String(i).padStart(8, "0")}`;
  store.createThreadWithSession(
    makeThread({ id, createdAt: now, updatedAt: now }),
    makeSession({ id: `ses_${i}`, threadId: id, startedAt: now }),
  );
  // Only reported after the transaction committed.
  process.stdout.write(`${i}\n`);
}
