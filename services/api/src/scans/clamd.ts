import { Socket } from 'node:net';

// A client for an isolated ClamAV daemon (clamd), over its documented TCP protocol: null-terminated 'z' commands,
// and INSTREAM chunks each prefixed with a 4-byte big-endian length, ended by a zero-length chunk.
// The bytes go over the socket only; the daemon never sees the file store.
export type Verdict = { verdict: 'clean'; engine: string } | { verdict: 'infected'; engine: string; signature: string }
  | { verdict: 'error'; reason: string };
export type Signatures = { engine: string; version: number; publishedAt: Date };

const chunkBytes = 64 * 1024;
const maxReply = 1024;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export class Clamd {
  constructor(private readonly host: string, private readonly port: number, private readonly timeoutMs = 60_000) {}

  // 'ClamAV 1.5.5/27850/Sun Dec 14 08:26:02 2026': engine, signature version and when they were published (UTC).
  async signatures(): Promise<Signatures> {
    const reply = await this.exchange([Buffer.from('zVERSION\0')]);
    const match = /^ClamAV (\d+\.\d+\.\d+)\/(\d{1,9})\/\w{3} (\w{3}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})$/.exec(reply);
    const month = match ? months.indexOf(match[3]!) : -1;
    if (!match || month < 0) throw new Error('Unexpected clamd version reply');
    const publishedAt = new Date(Date.UTC(Number(match[8]), month, Number(match[4]), Number(match[5]), Number(match[6]), Number(match[7])));
    return { engine: `ClamAV ${match[1]}/${match[2]}`, version: Number(match[2]), publishedAt };
  }

  async scan(bytes: Uint8Array, engine: string): Promise<Verdict> {
    const parts = [Buffer.from('zINSTREAM\0')];
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      const chunk = bytes.subarray(offset, offset + chunkBytes);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(chunk.length);
      parts.push(size, Buffer.from(chunk));
    }
    parts.push(Buffer.alloc(4));
    let reply: string;
    try {
      reply = await this.exchange(parts);
    } catch {
      return { verdict: 'error', reason: 'unreachable' };
    }
    if (reply === 'stream: OK') return { verdict: 'clean', engine };
    const found = /^stream: ([ -~]{1,200}) FOUND$/.exec(reply);
    if (found) return { verdict: 'infected', engine, signature: found[1]! };
    // Size limits, unreadable streams and anything unexpected are never treated as clean.
    return { verdict: 'error', reason: /size limit/i.test(reply) ? 'too_large' : 'scanner_error' };
  }

  // One command per connection. The reply is bounded, null-terminated text; anything else is an error.
  private exchange(parts: Buffer[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      const received: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (error) return reject(error);
        const text = Buffer.concat(received).toString('latin1');
        const end = text.indexOf('\0');
        // Exact text: clamd ends a 'z' reply with a null byte, and nothing is trimmed, so 'stream: OK ' is not clean.
        resolve(end < 0 ? text : text.slice(0, end));
      };
      socket.setTimeout(this.timeoutMs, () => finish(new Error('clamd timed out')));
      socket.on('error', () => finish(new Error('clamd unreachable')));
      socket.on('data', (data: Buffer) => {
        size += data.length;
        if (size > maxReply) return finish(new Error('clamd reply too long'));
        received.push(data);
        if (data.includes(0)) finish(null);
      });
      socket.on('end', () => finish(size > 0 ? null : new Error('clamd closed without a reply')));
      socket.connect(this.port, this.host, () => {
        for (const part of parts) socket.write(part);
      });
    });
  }
}

// 'clamav:3310'. Scanning stays off without it, and uploads wait.
export function clamdFromEnv(env: NodeJS.ProcessEnv): Clamd | null {
  const address = env.CLAMD_ADDRESS;
  if (!address) return null;
  const match = /^([a-z0-9.-]{1,253}):(\d{1,5})$/i.exec(address);
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) throw new Error('CLAMD_ADDRESS must be host:port');
  return new Clamd(match[1]!, port);
}
