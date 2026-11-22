import { expect, test } from "bun:test";

test("bun.serve port 0 inside bun test", () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return new Response("ok");
    },
  });
  expect(s.port).toBeGreaterThan(0);
  s.stop(true);
});
