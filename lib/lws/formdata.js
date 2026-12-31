import { ReadableStream } from './streams.js';
import { toArrayBuffer } from 'lws.so';

/**
 * WHATWG FormData implementation
 *
 * A collection of key/value pairs representing form fields and their values.
 * Supports both string values and File objects (for multipart/form-data).
 *
 * @see https://xhr.spec.whatwg.org/#interface-formdata
 */

/* the Blob under another filename. a spread would drop its methods */
const named = (blob, filename) => ({
  name: String(filename),
  type: blob.type,
  size: blob.size,
  lastModified: blob.lastModified,
  arrayBuffer: () => blob.arrayBuffer(),
  bytes: async () => new Uint8Array(await blob.arrayBuffer()),
  text: () => blob.text(),
  stream: () => blob.stream(),
});

export class FormData {
  #entries = [];

  /**
   * Creates a new FormData object
   *
   * @param {HTMLFormElement} [form] - Not supported in this implementation (server-side)
   */
  constructor(form) {
    if(form !== undefined && form !== null) {
      throw new TypeError('FormData constructor does not support form element parameter in server-side environment');
    }
  }

  /**
   * Appends a new value onto an existing key, or adds the key if it doesn't exist
   *
   * @param {string} name - The name of the field
   * @param {string|Blob|File} value - The value (string or File/Blob)
   * @param {string} [filename] - Optional filename for File values
   */
  append(name, value, filename) {
    name = String(name);

    if(typeof value !== 'string') {
      // If it's a Blob/File-like object
      if(value && typeof value === 'object') {
        if(filename !== undefined) {
          value = named(value, filename);
        }
      } else {
        value = String(value);
      }
    }

    this.#entries.push([name, value]);
  }

  /**
   * Deletes a key and its value(s)
   *
   * @param {string} name - The name of the field to delete
   */
  delete(name) {
    name = String(name);
    this.#entries = this.#entries.filter(([key]) => key !== name);
  }

  /**
   * Returns the first value associated with a given key
   *
   * @param {string} name - The name of the field
   * @returns {string|File|null} The first value, or null if not found
   */
  get(name) {
    name = String(name);
    const entry = this.#entries.find(([key]) => key === name);
    return entry ? entry[1] : null;
  }

  /**
   * Returns all values associated with a given key
   *
   * @param {string} name - The name of the field
   * @returns {Array<string|File>} Array of values
   */
  getAll(name) {
    name = String(name);
    return this.#entries.filter(([key]) => key === name).map(([, value]) => value);
  }

  /**
   * Returns whether a FormData object contains a certain key
   *
   * @param {string} name - The name of the field
   * @returns {boolean} True if the key exists
   */
  has(name) {
    name = String(name);
    return this.#entries.some(([key]) => key === name);
  }

  /**
   * Sets a new value for an existing key, or adds the key/value if it doesn't exist
   *
   * @param {string} name - The name of the field
   * @param {string|Blob|File} value - The value
   * @param {string} [filename] - Optional filename for File values
   */
  set(name, value, filename) {
    name = String(name);

    if(typeof value !== 'string') {
      if(value && typeof value === 'object') {
        if(filename !== undefined) {
          value = named(value, filename);
        }
      } else {
        value = String(value);
      }
    }

    // Remove all existing entries with this name
    this.#entries = this.#entries.filter(([key]) => key !== name);

    // Add the new entry
    this.#entries.push([name, value]);
  }

  /**
   * Returns an iterator allowing to go through all key/value pairs
   *
   * @returns {Iterator} Iterator of [name, value] pairs
   */
  entries() {
    return this.#entries[Symbol.iterator]();
  }

  /**
   * Returns an iterator allowing to go through all keys
   *
   * @returns {Iterator} Iterator of keys
   */
  keys() {
    return this.#entries.map(([key]) => key)[Symbol.iterator]();
  }

  /**
   * Returns an iterator allowing to go through all values
   *
   * @returns {Iterator} Iterator of values
   */
  values() {
    return this.#entries.map(([, value]) => value)[Symbol.iterator]();
  }

  /**
   * Executes a provided function once for each key/value pair
   *
   * @param {Function} callback - Function to execute for each entry
   * @param {*} [thisArg] - Value to use as this when executing callback
   */
  forEach(callback, thisArg) {
    for(const [name, value] of this.#entries) {
      callback.call(thisArg, value, name, this);
    }
  }

  /**
   * Default iterator - same as entries()
   *
   * @returns {Iterator} Iterator of [name, value] pairs
   */
  [Symbol.iterator]() {
    return this.entries();
  }
}

Object.defineProperty(FormData.prototype, Symbol.toStringTag, {
  value: 'FormData',
  configurable: true,
});

/* by tag: the class of another copy of this module counts too */
export const isFormData = body => Object.prototype.toString.call(body) === '[object FormData]';

const escapeName = s => s.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
const encode = s => new Uint8Array(toArrayBuffer(s));

/**
 * FORM as a multipart/form-data body (RFC 7578). Blob-like, so Body streams it
 * and can read it again for a clone. The entries are taken at the call.
 *
 * @param  {FormData} form
 * @return {object}         {contentType, size, stream(), arrayBuffer()}
 */
export function multipartBody(form) {
  const boundary = '----lws' + Math.random().toString(16).slice(2) + Date.now().toString(16);
  const parts = [];

  for(let [name, value] of form) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${escapeName(name)}"`;

    if(typeof value == 'string') {
      value = encode(value.replace(/\r\n|\r|\n/g, '\r\n'));
    } else {
      head += `; filename="${escapeName(String(value.name ?? 'blob'))}"\r\nContent-Type: ${value.type || 'application/octet-stream'}`;
    }

    parts.push(encode(head + '\r\n\r\n'), value, encode('\r\n'));
  }

  parts.push(encode(`--${boundary}--\r\n`));

  const size = parts.reduce((n, p) => n + (p.byteLength ?? p.size), 0);
  const bytes = async p => (p.byteLength !== undefined ? p : new Uint8Array(await p.arrayBuffer()));

  async function arrayBuffer() {
    const out = new Uint8Array(size);
    let pos = 0;

    for(const part of parts) {
      const chunk = await bytes(part);

      out.set(chunk, pos);
      pos += chunk.byteLength;
    }

    return out.buffer;
  }

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    size,
    arrayBuffer,
    stream: () =>
      new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array(await arrayBuffer()));
          controller.close();
        },
      }),
  };
}
