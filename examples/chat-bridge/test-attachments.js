/* test-attachments.js: parsing of attachment parts (qjsm test-attachments.js) */
import { attachmentParts, attachmentNeeds, missingCapabilities, parseDataUrl, loadAttachments } from './attachments.js';
let fail = 0;
const t = (l, g, w) => { if(g !== w) { fail++; console.log('FAIL', l, g, '!=', w); } else console.log('ok  ', l); };
const png = 'data:image/png;base64,iVBORw0KGgo=';
t('data url', parseDataUrl(png).mime, 'image/png');
t('not base64', parseDataUrl('data:text/plain,hi'), null);
const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: png } }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'mp3' } }, { type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBERg==' } }] }, { role: 'user', content: 'plain' }];
const p = attachmentParts(msgs);
t('count', p.length, 3);
t('image name', p[0].name, 'image1.png');
t('audio mime', p[1].mime, 'audio/mpeg');
t('file name', p[2].name, 'a.pdf');
t('text only', attachmentParts([{ role: 'user', content: 'x' }]).length, 0);
let code = null;
try { await loadAttachments(Array(6).fill(msgs[0]).map((m, i) => ({ ...m, content: [m.content[1]] }))); } catch(e) { code = e.code; }
t('too many', code, 'too_many_attachments');
t('load ok', (await loadAttachments([msgs[0]])).length, 3);
t('needs', attachmentNeeds(p).join(), 'vision,audio,files');
t('needs, remote image url', attachmentNeeds(attachmentParts([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y' } }] }])).join(), 'vision');
t('images only site', missingCapabilities(p, { vision: true }).join(), 'audio,files');
t('nothing attached', missingCapabilities([], undefined).length, 0);
console.log(fail ? `${fail} FAILED` : 'all ok');
