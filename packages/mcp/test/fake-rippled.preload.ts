// Preloaded into the real bin: every rippled call is answered offline with the URL it was sent to. With FAKE_RIPPLED_HOLD set,
// an answer waits for the server's first write to stdout, so a test sees another reply overtake a pending tool call without
// a clock (a server that answered in order would never write and the test would time out).
let wrote!: () => void;
const firstWrite = new Promise<void>((resolve) => (wrote = resolve));
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((...args: Parameters<typeof write>) => {
  const ok = write(...args);
  wrote();
  return ok;
}) as typeof process.stdout.write;

globalThis.fetch = (async (url: string | URL | Request) => {
  if (process.env.FAKE_RIPPLED_HOLD) await firstWrite;
  return Response.json({ result: { status: "success", url: String(url) } });
}) as typeof fetch;
