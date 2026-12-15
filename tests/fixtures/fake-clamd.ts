import { createServer, type Server, type Socket } from 'node:net';

// A stand-in for clamd that speaks the same TCP protocol, so tests never need the real daemon or its signatures.
// It reassembles INSTREAM chunks exactly as clamd does and hands the bytes to `verdict`.
export type FakeClamd = {
  port: number;
  version: string;
  verdict: (bytes: Buffer) => string | 'hang';
  scanned: Buffer[];
  close: () => Promise<void>;
};

export const freshVersion = (at = new Date()) => {
  const text = at.toUTCString().replace(/^(\w{3}), (\d\d) (\w{3}) (\d{4}) ([\d:]{8}) GMT$/, '$1 $3 $2 $5 $4');
  return 'ClamAV 1.5.5/27850/' + text;
};

export async function fakeClamd(): Promise<FakeClamd> {
  const sockets = new Set<Socket>();
  const fake: FakeClamd = { port: 0, version: freshVersion(), verdict: () => 'stream: OK', scanned: [], close: async () => {} };
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let command: string | null = null;
    const body: Buffer[] = [];
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (command === null) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        command = buffer.subarray(0, end).toString('latin1');
        buffer = buffer.subarray(end + 1);
        if (command === 'zVERSION') return void socket.end(fake.version + '\0');
        if (command !== 'zINSTREAM') return void socket.end('UNKNOWN COMMAND\0');
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size === 0) {
          const bytes = Buffer.concat(body);
          fake.scanned.push(bytes);
          const reply = fake.verdict(bytes);
          if (reply !== 'hang') socket.end(reply + '\0');
          return;
        }
        if (buffer.length < 4 + size) return;
        body.push(buffer.subarray(4, 4 + size));
        buffer = buffer.subarray(4 + size);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  fake.port = (server.address() as { port: number }).port;
  fake.close = () => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  return fake;
}
