import { afterAll, expect, test } from "bun:test";
import { readCapped } from "./validate";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) =>
    readCapped(req, 1000).then(
      (bytes) => new Response(bytes),
      (err) => new Response(String(err.message), { status: 400 }),
    ),
});
afterAll(() => server.stop(true));

/** Sends `text` as it is and returns the answer's status and body. */
async function raw(text: string): Promise<{ status: number; body: string }> {
  const chunks: string[] = [];
  const closed = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: server.port as number,
    socket: { data: (_s, chunk) => void chunks.push(chunk.toString()), close: () => closed.resolve() },
  });
  socket.write(text);
  await closed.promise;
  const [head = "", ...body] = chunks.join("").split("\r\n\r\n");
  return { status: Number(head.split(" ")[1]), body: body.join("\r\n\r\n") };
}
const post = (headers: string, body: string) =>
  raw(`POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${headers}\r\n\r\n${body}`);

test("a declared body is read as it is, never past its length, and refused when it is too long", async () => {
  expect(await post("Content-Length: 5", "h\0llo")).toEqual({ status: 200, body: "h\0llo" });
  expect((await post("Content-Length: 5", "hello, and more")).body).toStartWith("hello");
  expect((await post("Content-Length: 5", "hello, and more")).body).not.toContain("more");
  expect((await post("Content-Length: 1001", "x".repeat(1001))).status).toBe(400);
  expect(await post("Content-Length: 0", "")).toEqual({ status: 200, body: "" });
});

test("a body that does not say how long it is stops at the limit", async () => {
  const chunk = (n: number) => `${n.toString(16)}\r\n${"x".repeat(n)}\r\n`;
  const chunked = "Transfer-Encoding: chunked";
  expect(await post(chunked, `${chunk(3)}${chunk(2)}0\r\n\r\n`)).toEqual({ status: 200, body: "xxxxx" });
  expect((await post(chunked, `${chunk(900)}${chunk(900)}0\r\n\r\n`)).status).toBe(400);
});
