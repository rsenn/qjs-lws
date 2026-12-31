import { Response } from '../../lib/lws/response.js';
import { Request } from '../../lib/lws/request.js';
import { URLSearchParams } from '../../lib/lws/url.js';
import { WritableStream, ReadableStream } from '../../lib/lws/streams.js';
import { tests, eq, assert, assertStrictEquals, fail, needs } from './tinytest.js';
import { Body } from '../../lib/lws/body.js';
import { TextEncoder } from '../utf8.js';
import { Headers } from '../../lib/lws/headers.js';
import { FormData } from '../../lib/lws/formdata.js';

await tests({
  'null/undefined body means no body'() {
    const a = new Body(undefined);
    const b = new Body(null);
    eq(null, a.body);
    eq(null, b.body);
    assertStrictEquals(false, a.bodyUsed);
  },

  async 'text()/arrayBuffer()/blob() resolve to empty for a null/undefined body, matching WHATWG Request/Response'() {
    await needs('blob'); // Body.blob() uses qjs-modules' blob
    for(const init of [null, undefined]) {
      eq('', await new Body(init).text());
      eq(0, (await new Body(init).arrayBuffer()).byteLength);
      eq(0, (await new Body(init).blob()).size);
    }
  },

  async 'json() throws a SyntaxError (not a TypeError) for a null/undefined body'() {
    try {
      await new Body(null).json();
      fail('expected a throw for an empty (null-body) JSON parse');
    } catch(e) {
      assert(e instanceof SyntaxError, 'expected SyntaxError, got ' + e);
    }
  },

  async 'string body round-trips through text()'() {
    const b = new Body('hello world');
    eq('hello world', await b.text());
  },

  async 'ArrayBuffer body round-trips through text() (UTF-8)'() {
    const bytes = new TextEncoder().encode('binary café').buffer;
    const b = new Body(bytes);
    eq('binary café', await b.text());
  },

  async 'Uint8Array (view) body round-trips through arrayBuffer()'() {
    const view = new TextEncoder().encode('view body');
    const b = new Body(view);
    const ab = await b.arrayBuffer();
    eq(view.byteLength, ab.byteLength);
    eq('view body', new Body(ab).text ? await new Body(ab).text() : '');
  },

  async 'json() parses the body as JSON'() {
    const b = new Body(JSON.stringify({ a: 1, b: [2, 3] }));
    const j = await b.json();
    eq(1, j.a);
    eq(2, j.b[0]);
    eq(3, j.b[1]);
  },

  async 'bodyUsed flips true after reading'() {
    const b = new Body('x');
    assertStrictEquals(false, b.bodyUsed);
    await b.text();
    assertStrictEquals(true, b.bodyUsed);
  },

  async 'formData() parses application/x-www-form-urlencoded'() {
    const b = new Body('a=1&b=hello+world&a=2');
    b.headers = { get: () => 'application/x-www-form-urlencoded' };
    const fd = await b.formData();
    eq('hello world', fd.get('b'));
    const aValues = fd.getAll('a');
    assert(Array.isArray(aValues), 'repeated key should collect into an array');
    eq('1', aValues[0]);
    eq('2', aValues[1]);
  },

  'constructing with an unsupported body type throws'() {
    try {
      new Body(42);
      fail('expected a throw for a number body');
    } catch(e) {
      assert(e instanceof TypeError, 'expected TypeError, got ' + e);
    }
  },

  async 'text() and json() strip a leading byte order mark'() {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x31]);
    eq('1', await new Body(bytes).text());
    eq(1, await new Body(bytes).json());
  },

  async 'blob() takes its type from content-type'() {
    await needs('blob');
    const typed = body => Object.assign(new Body(body), { headers: new Headers({ 'content-type': 'Text/X' }) });
    eq('text/x', (await typed('a').blob()).type);
    eq('text/x', (await typed(null).blob()).type);
    eq('', (await new Body('a').blob()).type);
  },

  async 'a body is read once, a second read is a TypeError'() {
    for(const first of ['text', 'arrayBuffer']) {
      const b = new Body('x');
      await b[first]();
      let error;
      await b.text().catch(e => (error = e));
      assert(error instanceof TypeError, 'second read after ' + first);
    }

    const empty = new Body(null);
    eq('', await empty.text());
    eq('', await empty.text());
  },

  async 'the stream of a string body yields a Uint8Array'() {
    const { value } = await new Body('abc').body.getReader().read();
    assert(value instanceof Uint8Array, 'chunk type');
    eq(3, value.byteLength);
    eq('é', await new Body('é').text());
  },

  async 'formData() of another content type is a TypeError'() {
    const of = type => Object.assign(new Body('a=1'), { headers: new Headers({ 'content-type': type }) });
    let error;
    await of('text/plain').formData().catch(e => (error = e));
    assert(error instanceof TypeError, 'text/plain');
    eq('1', (await of('application/x-www-form-urlencoded;charset=UTF-8').formData()).get('a'));
  },

  async 'pipeTo() rejects and cancels the source when write() of the sink throws'() {
    let cancelled = false,
      error;
    const source = new ReadableStream({ start: c => c.enqueue(1), cancel: () => void (cancelled = true) });
    const sink = new WritableStream({
      write() {
        throw new Error('sink');
      },
    });
    await source.pipeTo(sink).catch(e => (error = e));
    eq('sink', error?.message);
    eq(true, cancelled);
  },

  async 'a URLSearchParams body is form encoded'() {
    const type = 'application/x-www-form-urlencoded;charset=UTF-8';
    for(const message of [new Request('http://h/', { method: 'POST', body: new URLSearchParams('a=1&b=x y') }), new Response(new URLSearchParams('a=1&b=x y'))]) {
      eq(type, message.headers.get('content-type'));
      eq('a=1&b=x+y', await message.text());
    }
  },

  async 'formData() parses a multipart body, files with their bytes, readable twice'() {
    const bytes = [0, 13, 10, 45, 45, 255];
    const text = s => [...s].map(c => c.charCodeAt(0));
    const body = new Uint8Array([
      ...text('--XX\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--XX\r\n'),
      ...text('Content-Disposition: form-data; name="f"; filename="x.bin"\r\nContent-Type: application/x-test\r\n\r\n'),
      ...bytes,
      ...text('\r\n--XX--\r\n'),
    ]);
    const form = await new Response(body, { headers: { 'content-type': 'multipart/form-data; boundary=XX' } }).formData();
    eq('1', form.get('a'));
    const file = form.get('f');
    eq('x.bin,application/x-test,6', [file.name, file.type, file.size].join());
    eq(bytes.join(), new Uint8Array(await file.arrayBuffer()).join());
    eq(bytes.join(), new Uint8Array(await file.arrayBuffer()).join());
  },

  async 'a FormData body is sent as multipart/form-data and reads back'() {
    const form = new FormData();
    form.append('a"b', 'x\ny');
    form.append('f', { name: 'n', type: 'application/x-test', size: 4, arrayBuffer: async () => new Uint8Array([0, 255, 13, 10]).buffer, stream() {} }, 'o.bin');

    for(const message of [new Request('http://x/', { method: 'POST', body: form }), new Response(form)]) {
      assert(message.headers.get('content-type').startsWith('multipart/form-data; boundary='));
      const copy = message.clone();
      const back = await message.formData();
      eq('x\r\ny', back.get('a%22b'));
      const file = back.get('f');
      eq('o.bin,application/x-test,4', [file.name, file.type, file.size].join());
      eq('0,255,13,10', new Uint8Array(await file.arrayBuffer()).join());
      assert((await copy.arrayBuffer()).byteLength > 4);
    }
  },
});
