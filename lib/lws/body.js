import { readableStreamCallback, readableStreamSink, readWholeStream, streamFromIterable, concatArrayBuffer } from './stream-utils.js';
import { ReadableStream } from './streams.js';
import { define, typeIsObject, isPrototypeOf, isAsyncIterable, isIterable, isView } from './util.js';
import { toString, toArrayBuffer } from 'lws.so';
import { FormData } from './formdata.js';

function contentType(headers) {
  if(!headers) return '';
  if(typeof headers.get === 'function') return headers.get('content-type') || '';
  return headers['content-type'] || '';
}

/** A Blob, or anything shaped like one (qjs-modules' Blob and BunFile). */
export function isBlobLike(body) {
  return typeIsObject(body) && typeof body.stream == 'function' && typeof body.arrayBuffer == 'function' && typeof body.size == 'number';
}

export const isSearchParams = body => Object.prototype.toString.call(body) === '[object URLSearchParams]';

/* a part with a filename: its bytes stay, so it can be read any number of times */
class FormFile {
  #bytes;

  constructor(bytes, name, type) {
    this.#bytes = bytes;
    this.name = name;
    this.type = type;
    this.size = bytes.byteLength;
    this.lastModified = Date.now();
  }

  async arrayBuffer() {
    return this.#bytes.slice().buffer;
  }

  async bytes() {
    return this.#bytes.slice();
  }

  async text() {
    return toString(await this.arrayBuffer());
  }

  stream() {
    const bytes = this.#bytes.slice();

    return new ReadableStream({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
  }
}

function indexOfBytes(bytes, needle, from) {
  for(let i = bytes.indexOf(needle[0], from); i >= 0 && i + needle.length <= bytes.length; i = bytes.indexOf(needle[0], i + 1)) {
    let j = 1;

    while(j < needle.length && bytes[i + j] === needle[j]) j++;
    if(j === needle.length) return i;
  }

  return -1;
}

/* RFC 7578 */
function parseMultipart(bytes, boundary) {
  const form = new FormData();
  const encode = s => new Uint8Array(toArrayBuffer(s));
  const delimiter = encode('\r\n--' + boundary),
    blank = encode('\r\n\r\n');
  const bad = () => new TypeError('Body.formData: bad multipart body');
  /* the first delimiter may stand without the line break */
  let pos = indexOfBytes(bytes, delimiter.subarray(2), 0);

  if(pos < 0) throw bad();
  pos += delimiter.length - 2;

  while(!(bytes[pos] === 0x2d && bytes[pos + 1] === 0x2d)) {
    const head = indexOfBytes(bytes, blank, pos),
      end = indexOfBytes(bytes, delimiter, head + 4);

    if(head < 0 || end < 0) throw bad();

    const headers = toString(bytes.slice(pos, head).buffer);
    const name = /;\s*name="([^"]*)"/i.exec(headers),
      filename = /;\s*filename="([^"]*)"/i.exec(headers),
      type = /^content-type:[ \t]*(.*?)[ \t]*$/im.exec(headers);
    const content = bytes.slice(head + 4, end);

    if(!name) throw bad();
    form.append(name[1], filename ? new FormFile(content, filename[1], type?.[1] ?? 'application/octet-stream') : toString(content.buffer));
    pos = end + delimiter.length;
  }

  return form;
}

export class Body {
  constructor(body) {
    let stream;

    /* by tag: there is the class of lib/lws/url.js and the one of qjsm */
    if(isSearchParams(body)) body = body.toString();

    if(isPrototypeOf(ReadableStream.prototype, body)) {
      stream = body;
    } else if(isBlobLike(body)) {
      /* A Blob (or Bun.file()) reads asynchronously - arrayBuffer() returns a
         Promise - so it is streamed rather than read here. The Blob itself is
         kept as the re-buildable init: it is not one-shot, unlike a stream. */
      stream = body.stream();
      this._bodyInit = body;
    } else if(!isView(body) && (isIterable(body) || isAsyncIterable(body))) {
      /* Typed arrays (Uint8Array, ...) implement Symbol.iterator too, but
         yield individual byte values - a binary body passed as a view must
         be excluded here so it falls through to the isView() branch below
         and is treated as one opaque chunk, not an iterable of byte numbers. */
      stream = body;
    } else if(body !== undefined && body !== null) {
      let buf;

      if(typeIsObject(body) && typeof body.arrayBuffer == 'function') {
        buf = body.arrayBuffer();
      } else if(isView(body)) {
        buf = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      } else if(typeof body == 'string') {
        buf = new Uint8Array(toArrayBuffer(body));
      } else if(isPrototypeOf(ArrayBuffer.prototype, body)) {
        buf = body;
      } else {
        throw new TypeError(`Body.constructor: bad body: ${typeof body}`);
      }

      // Only a raw, re-buildable value (not a stream/iterable, which is
      // one-shot) is safe to keep around - Request/Response's clone()
      // reads this back to build an independent copy rather than sharing
      // (and racing on) the live stream below.
      this._bodyInit = body;

      stream = new ReadableStream({
        start(controller) {
          controller.enqueue(buf);
          controller.close();
        },
      });
    }

    if(stream)
      define(
        this,
        {
          body: readableStreamCallback(streamFromIterable(stream), () => (this.bodyUsed = true)),
        },
        { writable: true, configurable: true },
      );
  }

  /**
   * Body init for a clone: the re-buildable `_bodyInit` when there is one,
   * otherwise one branch of this body's stream tee'd in two - this body
   * keeps the other, so both can be read independently.
   */
  _cloneBody() {
    if(this._bodyInit != null) return this._bodyInit;
    if(this.body == null) return undefined;

    const [mine, theirs] = this.body.tee();

    define(this, { body: readableStreamCallback(mine, () => (this.bodyUsed = true)) }, { writable: true, configurable: true });

    return theirs;
  }

  /**
   * Synthesizes a `createServer()`-compatible protocol descriptor: the
   * first time body data arrives for a connection (`onHttpBody`), builds a
   * `ReadableStream` (via `readableStreamSink()`, lib/lws/stream-
   * utils.js - the same primitive `HttpProtocol.post()`,
   * lib/lws/protocols.js, builds its writable sink from) fed by that and
   * every subsequent chunk, and calls `callback(wsi, stream)` once. Purely
   * a body-streaming adapter - no `onHttp`/response handling of its own,
   * so pair it with your own `onHttp` (or `http()`) if you need to send a
   * response too, e.g. `{ name: 'http', ...http(fn), ...Body.protocol(cb) }`.
   *
   * @param  {Function} callback  `(wsi, stream: ReadableStream) => void`,
   *                              called once per connection, the first time
   *                              body data arrives
   * @return {object}             A protocol descriptor for `createServer()`'s
   *                              `protocols` array
   */
  static protocol(callback) {
    const sinks = new WeakMap();

    const finish = wsi => {
      sinks.get(wsi)?.close();
      sinks.delete(wsi);
    };

    return {
      onHttpBody: (wsi, buf) => {
        let sink = sinks.get(wsi);

        if(!sink) {
          const [stream, s] = readableStreamSink();

          sinks.set(wsi, (sink = s));
          callback(wsi, stream);
        }

        if(buf && buf.byteLength) sink.write(buf);
      },
      onHttpBodyCompletion: finish,
      onClosedHttp: finish,
    };
  }

  /**
   * Return the body as a Blob
   *
   * @return {Promise<Blob>}  Promise that resolves to a Blob object
   */
  async blob() {
    const { Blob } = await import('blob').catch(e => {
      throw new Error(`Body.blob() needs the 'blob' module (from qjs-modules), which could not be loaded (${e?.message ?? "not found"})`);
    });
    const { body } = this,
      type = contentType(this.headers).toLowerCase();
    if(this.bodyUsed && body != null) throw new TypeError('Body has already been used');

    this.bodyUsed = true;

    // No body (constructor never got one) - a real WHATWG Request/Response
    // resolves to an empty Blob here rather than throwing.
    if(body == null) return new Blob([], { type });

    return new Blob(await readWholeStream(body), { type });
  }

  /**
   * Return the body as an ArrayBuffer
   *
   * @return {Promise<ArrayBuffer>}  Promise that resolves to an ArrayBuffer object
   */
  async arrayBuffer() {
    const { body } = this;

    if(this.bodyUsed && body != null) throw new TypeError('Body has already been used');

    /* readWholeStream() consumes the stream via for-await-of, which goes
       through ReadableStream's own internal reader acquisition rather than
       the (wrapped, bodyUsed-tracking) public getReader() - so bodyUsed has
       to be set here explicitly rather than relying on that wrapper. */
    this.bodyUsed = true;

    // No body (constructor never got one) - a real WHATWG Request/Response
    // resolves to an empty buffer here rather than throwing.
    if(body == null) return new ArrayBuffer(0);

    return concatArrayBuffer((await readWholeStream(body)).map(chunk => (typeof chunk == 'string' ? toArrayBuffer(chunk) : chunk)));
  }

  /**
   * Return the body as text
   *
   * @return {Promise<string>}  Promise that resolves to a string
   */
  async text() {
    const text = toString(await this.arrayBuffer(), true);

    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  /**
   * Return the body as a Uint8Array
   *
   * @return {Promise<Uint8Array>}  Promise that resolves to a Uint8Array
   */
  async bytes() {
    const buffer = await this.arrayBuffer();
    return new Uint8Array(buffer);
  }

  /**
   * Return the body as a JSON object
   *
   * @return {Promise<object>}  Promise that resolves to an object
   */
  async json() {
    return JSON.parse(await this.text());
  }

  /**
   * Return the body as a FormData object
   *
   * @return {Promise<FormData>}  Promise that resolves to a FormData object
   */
  async formData() {
    const ct = contentType(this.headers);

    if(/^multipart\/form-data/i.test(ct)) {
      const boundary = /;\s*boundary=("([^"]*)"|[^;\s]+)/i.exec(ct);

      if(!boundary) throw new TypeError('Body.formData: multipart/form-data without a boundary');

      return parseMultipart(new Uint8Array(await this.arrayBuffer()), boundary[2] ?? boundary[1]);
    }

    if(!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(ct)) throw new TypeError(`Body.formData: not a form content type: '${ct}'`);

    const text = await this.text();
    const formData = new FormData();

    if(!text) return formData;

    for(const part of text.split('&')) {
      if(!part) continue;
      const eq = part.indexOf('=');
      const name = decodeURIComponent((eq < 0 ? part : part.slice(0, eq)).replace(/\+/g, ' '));
      const value = eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' '));
      formData.append(name, value);
    }

    return formData;
  }
}

Body.prototype[Symbol.toStringTag] = 'Body';
Body.prototype.bodyUsed = false;

define(Body.prototype, { body: null, _bodyInit: null });
