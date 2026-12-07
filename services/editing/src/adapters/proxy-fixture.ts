// For the tests that cut the network between two parts of the system without closing anything.
import { createServer, connect, type Socket } from 'node:net';

/**
 * A TCP proxy in front of `target`, a URL with a host and a port (5432 when it has none), that can
 * stop passing bytes without closing anything, as a silent network partition does: it then drops
 * them, and does not even close its side of a connection the other side closes. Its `url` is
 * `target` with the host of the proxy.
 */
export async function proxy(target: string) {
  const { hostname, port } = new URL(target);
  const sockets = new Set<Socket>();
  let frozen = false;
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ port: Number(port || 5432), host: hostname, allowHalfOpen: true });
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      sockets.add(from);
      from.on('data', (chunk) => void (frozen || to.write(chunk)));
      from.on('end', () => void (frozen || to.end()));
      from.on('error', () => {});
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(target);
  url.host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url: url.href,
    freeze: () => void (frozen = true),
    thaw: () => void (frozen = false),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
