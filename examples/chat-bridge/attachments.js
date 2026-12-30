/**
 * attachments: the image, audio and file parts of OpenAI messages, as { name, mime, b64 } ready to be put into a
 * page's file input. See doc/SPEC.md, "Attachments".
 */
import { fetch } from '../../lib/fetch.js';

export const MAX_FILES = 5;
export const MAX_BYTES = 20 * 1024 * 1024;

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'application/pdf': 'pdf' };
const AUDIO = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac', m4a: 'audio/mp4' };

/* a data: URL -> { mime, b64 }, null if it is not a base64 one */
export function parseDataUrl(u) {
  const m = /^data:([^;,]*)((?:;[^;,]*)*?);base64,(.*)$/s.exec(u ?? '');
  return m ? { mime: m[1] || 'application/octet-stream', b64: m[3] } : null;
}

export function toBase64(buf) {
  const a = new Uint8Array(buf);
  let s = '';
  for(let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
  return btoa(s);
}

/* the attachment parts of messages in order; url parts that are not data: URLs are marked { url } for fetching */
export function attachmentParts(messages) {
  const out = [];
  for(const m of messages)
    for(const p of Array.isArray(m.content) ? m.content : []) {
      const n = out.length + 1;
      if(p.type == 'image_url') {
        const url = typeof p.image_url == 'string' ? p.image_url : p.image_url?.url;
        const d = parseDataUrl(url);
        out.push(d ? { name: `image${n}.${EXT[d.mime] ?? 'png'}`, ...d } : { name: `image${n}`, url });
      } else if(p.type == 'input_audio' && p.input_audio?.data) {
        const f = p.input_audio.format ?? 'wav';
        out.push({ name: `audio${n}.${f}`, mime: AUDIO[f] ?? `audio/${f}`, b64: p.input_audio.data });
      } else if(p.type == 'file' && p.file?.file_data) {
        const d = parseDataUrl(p.file.file_data);
        if(d) out.push({ name: p.file.filename ?? `file${n}.${EXT[d.mime] ?? 'bin'}`, ...d });
      }
    }
  return out;
}

/* the capability each attachment needs: images vision, audio audio, else files. A url not yet fetched has no
   mime and counts as the image it was given as */
export const attachmentNeeds = files => [...new Set(files.map(f => (f.url || f.mime.startsWith('image/') ? 'vision' : f.mime.startsWith('audio/') ? 'audio' : 'files')))];

/* the needed capabilities a site's `capabilities` lack */
export const missingCapabilities = (files, capabilities) => attachmentNeeds(files).filter(k => !capabilities?.[k]);

/** all attachments of the messages with their data; throws an Error with `.code` when over the limits or unreadable */
export async function loadAttachments(messages) {
  const parts = attachmentParts(messages);
  const bad = (code, message) => Object.assign(new Error(message), { code });
  if(parts.length > MAX_FILES) throw bad('too_many_attachments', `${parts.length} attachments, at most ${MAX_FILES}`);
  let bytes = 0;
  for(const p of parts) {
    if(p.url) {
      if(!/^https?:\/\//i.test(p.url)) throw bad('invalid_attachment', `unsupported attachment url (data: or http(s) only)`);
      const r = await fetch(p.url);
      if(!r.ok) throw bad('invalid_attachment', `${p.url}: HTTP ${r.status}`);
      p.mime = (r.headers.get('content-type') ?? 'application/octet-stream').split(';')[0];
      p.b64 = toBase64(await r.arrayBuffer());
      p.name += `.${EXT[p.mime] ?? 'bin'}`;
      delete p.url;
    }
    bytes += (p.b64.length * 3) / 4;
    if(bytes > MAX_BYTES) throw bad('attachments_too_large', `attachments exceed ${MAX_BYTES >> 20} MB`);
  }
  return parts;
}
