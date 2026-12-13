// Minimal mock daemon for benchmarks/tests: answers every request with 204 and
// prints its port on stdout. Never validates or logs tokens.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    await req.arrayBuffer();
    return new Response(null, { status: 204 });
  },
});
console.log(server.port);
