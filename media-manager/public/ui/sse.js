// A minimal Server-Sent Events client over fetch(). Unlike EventSource it can
// send an Authorization header, so tokens and keys never go into URLs (where
// they end up in server and proxy logs). Reconnects with Last-Event-ID.

const MAX_DELAY = 60000;

/**
 * openEventStream(url, { headers, onEvent(type, data), onOpen(), onError(err) })
 * returns { close() }.
 *
 * Reconnecting: after a dropped connection or a server error it tries again,
 * waiting longer each time (up to one minute) and at least as long as a
 * `Retry-After` header asks. A 4xx answer (the stream is gone, access was
 * refused) is final, as it is for EventSource: `onError` gets an error with
 * `fatal: true` and the client stops. 408 and 429 are retried.
 */
export function openEventStream(url, { headers = {}, onEvent = () => {}, onOpen = () => {}, onError = () => {} } = {}) {
  const controller = new AbortController();
  let lastId = null;
  let retry = 3000;
  let closed = false;

  const dispatch = (block) => {
    let type = 'message';
    const data = [];
    let id = null;
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i === -1 ? line : line.slice(0, i);
      const value = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') type = value;
      else if (field === 'data') data.push(value);
      else if (field === 'id') id = value;
      else if (field === 'retry' && /^\d+$/.test(value)) retry = Number(value);
    }
    if (id !== null) lastId = id;
    if (data.length) onEvent(type, data.join('\n'));
  };

  const wait = (ms) => new Promise((done) => {
    const timer = setTimeout(done, ms);
    controller.signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
  });

  (async () => {
    let failures = 0;
    while (!closed) {
      let retryAfter = 0;
      try {
        const res = await fetch(url, {
          headers: { Accept: 'text/event-stream', ...headers, ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!res.ok || !res.body) {
          res.body?.cancel().catch(() => {});
          const err = new Error(`Live feed failed (HTTP ${res.status})`);
          err.status = res.status;
          err.fatal = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
          const seconds = Number(res.headers.get('Retry-After'));
          if (Number.isFinite(seconds) && seconds > 0) retryAfter = seconds * 1000;
          throw err;
        }
        failures = 0;
        onOpen();
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        let heldCr = false; // a "\r" at the end of a chunk may be the first half of "\r\n"
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          let text = heldCr ? `\r${value}` : value;
          heldCr = text.endsWith('\r');
          if (heldCr) text = text.slice(0, -1);
          buffer += text.replace(/\r\n?/g, '\n');
          let end;
          while (!closed && (end = buffer.indexOf('\n\n')) !== -1) {
            dispatch(buffer.slice(0, end));
            buffer = buffer.slice(end + 2);
          }
        }
        throw new Error('Live feed closed');
      } catch (err) {
        if (closed || err.name === 'AbortError') return;
        onError(err);
        if (err.fatal) return;
        failures++;
        const backoff = Math.min(MAX_DELAY, retry * 2 ** Math.min(failures - 1, 10));
        await wait(Math.min(Math.max(backoff, retryAfter), 10 * MAX_DELAY));
      }
    }
  })();

  return {
    close() {
      closed = true;
      controller.abort();
    },
  };
}
