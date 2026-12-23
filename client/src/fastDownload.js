/* Parallel Range download with stuck-chunk recovery.
   Owner 2026-12-23: Admin .exe fast download stuck at 97% / 0.1 MB/s.
   Cause: chunk fetch had NO timeout — a connection that stops sending
   bytes (but never errors) hangs forever, retry never fires, and the
   last few chunks block completion indefinitely. Progress also showed
   the whole-download average speed, which hides a stall.
   Fix: stream every chunk, abort an attempt that delivers no bytes
   for idleTimeoutMs (or runs past maxChunkMs), retry on the next
   host, and report recent-window speed + live in-flight bytes. */

export async function fastDownload({
  file,
  hosts,
  fetchImpl = (...a) => fetch(...a),
  chunkSize = 1024 * 1024,
  workers = 12,
  idleTimeoutMs = 8000,
  maxChunkMs = 60000,
  maxAttempts = 8,
  onProgress = () => {},
}) {
  const url = (host) => `${host}/${file}`;

  async function probe() {
    let lastErr;
    for (const host of hosts) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await fetchImpl(url(host), {
          headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal: ctl.signal,
        });
        const total = Number((r.headers.get('content-range') || '').split('/')[1]);
        if (r.ok && total) { try { await r.arrayBuffer(); } catch { /* probe body */ } return total; }
        lastErr = new Error('range unsupported');
      } catch (err) { lastErr = err; } finally { clearTimeout(timer); }
    }
    throw lastErr || new Error('range unsupported');
  }

  const total = await probe();
  const count = Math.ceil(total / chunkSize);
  const parts = new Array(count);
  const inFlight = new Map(); // chunk index -> bytes received so far
  let next = 0;
  let doneBytes = 0;
  let retries = 0;
  let failed = null;
  const samples = []; // [timeMs, visibleBytes] for recent speed
  let lastReport = 0;

  function report(force = false) {
    const now = Date.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    let visible = doneBytes;
    for (const b of inFlight.values()) visible += b;
    samples.push([now, visible]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [t0, b0] = samples[0];
    const mbps = now > t0 ? Math.max(0, visible - b0) / 1048576 / ((now - t0) / 1000) : 0;
    onProgress({ doneBytes: visible, total, mbps, retries });
  }

  async function fetchChunk(i, startB, endB, want, host) {
    const ctl = new AbortController();
    let idleTimer;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => ctl.abort(new Error('chunk stalled')), idleTimeoutMs);
    };
    const deadline = setTimeout(() => ctl.abort(new Error('chunk too slow')), maxChunkMs);
    try {
      armIdle();
      const r = await fetchImpl(url(host), {
        headers: { Range: `bytes=${startB}-${endB}` }, cache: 'no-store', signal: ctl.signal,
      });
      if (r.status !== 206) throw new Error('range ' + r.status);
      if (!r.body || !r.body.getReader) {
        const buf = await r.arrayBuffer();
        if (buf.byteLength !== want) throw new Error('short chunk');
        return buf;
      }
      const reader = r.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle(); // bytes are flowing — reset the stall clock
        chunks.push(value);
        got += value.byteLength;
        inFlight.set(i, got);
        report();
      }
      if (got !== want) throw new Error('short chunk');
      const buf = new Uint8Array(want);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      return buf.buffer;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(deadline);
      inFlight.delete(i);
    }
  }

  async function worker() {
    while (!failed && next < count) {
      const i = next++;
      const startB = i * chunkSize;
      const endB = Math.min(total, startB + chunkSize) - 1;
      const want = endB - startB + 1;
      let lastErr;
      for (let attempt = 0; attempt < maxAttempts && !failed; attempt++) {
        try {
          const host = hosts[(i + attempt) % hosts.length];
          parts[i] = await fetchChunk(i, startB, endB, want, host);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          retries++;
          report(true);
          if (attempt + 1 < maxAttempts) {
            await new Promise((res) => setTimeout(res, Math.min(3000, 400 * (attempt + 1))));
          }
        }
      }
      if (lastErr) { failed = lastErr; throw lastErr; }
      doneBytes += want;
      report(true);
    }
  }

  await Promise.all(Array.from({ length: Math.min(workers, count) }, worker));
  const blob = new Blob(parts, { type: 'application/x-msdownload' });
  if (blob.size !== total) throw new Error('size mismatch');
  return { blob, total, retries };
}
