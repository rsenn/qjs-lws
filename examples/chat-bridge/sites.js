/* the sites the bridge knows, and which one a request's `model` names */
import { getenv, loadFile } from 'std';
import { QWEN_LOGIN } from './logins.js';
import { ZAI } from './site-zai.js';

/* selectors verified live (2026-11) for deepseek, qwen, gemini, kimi,
   chatgpt (logged out layout), duck, deepai and openrouter. mistral logged in (2026-12).
   a `skip` reason marks a site that was looked at and deliberately not
   adopted (see ACTIVE below). input = prompt box, reply = assistant messages (the
   last one is read), drop = parts of one that are not said, busy = on the page
   while the site still answers */
export const SITES = {
  deepseek: { name: 'DeepSeek', rank: 1, rename: true, fileBlocks: true, chat: 'https://chat.deepseek.com/a/chat/s/{id}', host: 'chat.deepseek.com', home: 'https://chat.deepseek.com/', sendFailed: 'Send failed. Try again later', input: 'textarea', reply: '.ds-markdown', user: '.ds-message:not(:has(.ds-markdown))', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  qwen: { name: 'Qwen', rank: 2, login: QWEN_LOGIN, rename: {
      entry: '.chat-item-drag-active',
      more: 'button[aria-label="Chat Menu"]',
      field: '.qwen-chat-comp-item-rename-modal textarea:not([aria-hidden=true])',
      confirm: '.qwen-chat-comp-item-rename-modal .qwen-chat-v2-btn-black',
    }, chat: 'https://chat.qwen.ai/c/{id}', host: 'chat.qwen.ai', home: 'https://chat.qwen.ai/', input: 'textarea.message-input-textarea, textarea:not(.ime-text-area)', ready: '/api/v2/chats/?page=', pick: { open: '.header-left .ant-dropdown-trigger', option: '.wms-list__item', default: 'Qwen3.8-Max', fallback: ['Qwen3.7-Plus'] }, attachOpen: ['.mode-select-open', '[role=menuitem].mode-select-common-item'], attached: { card: '.file-card-list > *', busy: '[class*=uploading], [class*=loading-icon]', remove: '.close-button' }, reply: '.qwen-markdown:not([class*=modal], [class*=modal] *)', busy: 'button.stop-button', user: '.chat-user-message .user-message-content', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  gemini: { name: 'Gemini', rank: 3, keeps: true, accounts: true, limitBox: '[class*=ai-credits-input-plate-indicator-title], [class*=ai-credits-input-plate-indicator-subtitle]', rename: { entry: 'a[href*="/app/{id}"]', more: 'button[aria-label^="More options for"]' }, drop: 'elicitations, .cdk-visually-hidden', chat: 'https://gemini.google.com/app/{id}', host: 'gemini.google.com', home: 'https://gemini.google.com/app', attached: { card: 'uploader-file-preview', busy: '.loading, mat-spinner', remove: 'button[aria-label="Remove attachment"]' }, input: 'rich-textarea .ql-editor, div[contenteditable="true"]', reply: 'message-content, .model-response-text', user: 'user-query .query-text', context: null, capabilities: { tools: true, vision: true, audio: true, files: true, reasoning: false, stream: true } },
  kimi: { name: 'Kimi', rank: 4, rename: true, chat: 'https://www.kimi.ai/chat/{id}', host: 'www.kimi.ai', home: 'https://www.kimi.ai/chat/', attached: { card: '[data-testid="input-attachment-list"] :is(.image-thumbnail, .file-card-container)', busy: '.uploading, .error', remove: '.image-delete-icon, .file-card-delete' }, input: 'div[contenteditable="true"], textarea', reply: '.segment-assistant', drop: '.process-flow__header, .process-flow__entry:not(.is-body-text)', busy: '.send-button-container.stop, .process-flow[data-process-phase=thinking]', user: '.user-content', context: null, capabilities: { tools: true, vision: true, files: true, reasoning: false, stream: true } },
  mistral: { name: 'Mistral', rank: 5, rename: { entry: 'a[data-sidebar="menu-button"][href*="{id}"]' }, chat: 'https://chat.mistral.ai/work/{id}', host: 'chat.mistral.ai', home: 'https://chat.mistral.ai/work', input: 'textarea, div[contenteditable="true"]', attachOpen: 'button[data-coachmark-target=chat-input-settings]', attached: { card: 'div:has(> button[aria-label="Remove file"])', busy: '[role=progressbar]', remove: 'button[aria-label="Remove file"]' }, reply: '[data-message-part-type="answer"]', user: '[data-message-author-role="user"] .ProseMirror', context: null, capabilities: { tools: true, vision: true, files: true, reasoning: false, stream: true } },
  zai: ZAI,
  chatgpt: { name: 'ChatGPT', rank: 6, chat: 'https://chatgpt.com/c/{id}', host: 'chatgpt.com', home: 'https://chatgpt.com/', attached: { card: 'figure[data-composer-image-attachment]', busy: '[data-composer-image-upload-status]', remove: '[data-composer-remove-image]' }, input: '#prompt-textarea, #mobile-composer-prompt, div.ProseMirror[contenteditable="true"]', reply: '[data-message-author-role="assistant"], li[data-message-role="assistant"], [data-markdown-text-style="assistant-message"]', user: '[data-user-message-bubble="true"]', busy: 'button[data-composer-primary-action][aria-label="Stop"]', context: null, capabilities: { tools: false, vision: false, reasoning: false, stream: true } },
  /* auto: false until it has passed the tool-call and coding tests, see doc/PROVIDERS.md */
  grok: { name: 'Grok', rank: 10, auto: false, chat: 'https://grok.com/c/{id}', host: 'grok.com', home: 'https://grok.com/', input: '[data-query-bar-editor]', reply: '[data-testid="assistant-message"] [data-response-markdown]', user: '[data-testid="user-message"] [data-bubble-text]' /* without the hidden "You" heading */, busy: '[data-testid="composer-stop"]', context: null, toolFormat: 'json', capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  /* the local FreeLLMAPI playground; the model is the one picked on the page. a reload restores the last chat,
     so `reset` presses New chat; the + button is disabled while an answer loads */
  freellm: { name: 'FreeLLM', auto: false, host: 'localhost:3001', home: 'http://localhost:3001/playground', input: '[data-testid="liquid-composer"] textarea', reply: '.justify-start .group > div.text-sm.leading-relaxed', user: '.justify-end .group .whitespace-pre-wrap', busy: '[data-testid="liquid-composer"] button[aria-haspopup][disabled]', reset: `(async () => {
    const wait = () => new Promise(r => setTimeout(r, 200)), shown = () => document.querySelector('.justify-end .group, .justify-start .group');
    for(let i = 0; i < 25 && localStorage.getItem('playground.conversationId') && !shown(); i++) await wait();
    for(let i = 0; i < 25; i++) {
      document.querySelector('button:has(> svg.lucide-square-pen)')?.click();
      await wait();
      if(!shown() && !localStorage.getItem('playground.conversationId')) break;
    }
  })()`, context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  venice: { host: 'venice.ai', home: 'https://venice.ai/chat', input: 'textarea', reply: '.prose', skip: 'no reply read in a test (anonymous use is rate-limited and gated), so not worth the fragility' },
  duck: { name: 'Duck', rank: 8, chat: 'https://duck.ai/chat?chatID={id}', host: 'duck.ai', home: 'https://duck.ai/chat', maxPrompt: 16000, attached: { card: 'li:has(button[aria-label^="Remove "])', busy: '[data-loading], [data-invalid]', remove: 'button[aria-label^="Remove "]' }, input: 'textarea', reply: 'div.space-y-4.whitespace-normal', context: Math.floor(16000/3.5), capabilities: { tools: false, vision: false, reasoning: false, stream: true } },
  deepai: { name: 'DeepAI', rank: 9, rename: { entry: '[data-session-id="{id}"]', more: '.chat-history-dots' }, chat: 'https://deepai.org/chat#{id}', host: 'deepai.org', home: 'https://deepai.org/chat', attached: { card: '.upload-preview-container', busy: '.uploading', remove: '.close-button' }, input: '#persistentChatbox', reply: '.markdownContainer', user: '.chatbox-wrapper textarea.chatbox', context: null, capabilities: { tools: false, vision: true, files: true, reasoning: false, stream: true } },
  openrouter: { name: 'OpenRouter', rank: 7, host: 'openrouter.ai', home: 'https://openrouter.ai/chat', input: 'textarea', reply: '[data-message-bubble="assistant"]', billing: 'metered', context: null, capabilities: { tools: true, vision: false, reasoning: false, stream: true } },
  aistudio: { host: 'aistudio.google.com', home: 'https://aistudio.google.com/prompts/new_chat', input: 'textarea', reply: 'ms-text-chunk', billing: 'metered', skip: 'free Gemini API key exists, and gemini is already covered by the gemini site' },
  groq: { host: 'console.groq.com', home: 'https://console.groq.com/playground', input: 'textarea', reply: '.prose', billing: 'metered', skip: 'API playground behind a login, not a chat, and groq has an OpenAI-compatible API' },
};

/* every site has a billing class, default 'free': a consumer chat that can
   only cost money if a human clicks Upgrade (the bridge never clicks
   anything but the prompt box). 'metered' = pay-as-you-go credits or an
   API-style account that charges by use: refused unless the bridge was
   started with --allow-paid (or CHAT_BRIDGE_ALLOW_PAID=1) */

/* extra sites (tests, private deployments): $CHAT_BRIDGE_SITES names a JSON
   file { name: { host, home, input, reply, ... } } merged over SITES (with
   "$replace": true they replace the built-in sites) */
if(getenv('CHAT_BRIDGE_SITES')) {
  const extra = JSON.parse(loadFile(getenv('CHAT_BRIDGE_SITES')) ?? '{}');
  /* "$replace": true drops the built-in sites first (a test that must not route to a real one) */
  if(extra.$replace) for(const k of Object.keys(SITES)) delete SITES[k];
  delete extra.$replace;
  Object.assign(SITES, extra);
}

/* sites with a `skip` reason were looked at and deliberately not adopted:
   kept here so they are not evaluated again, but never served or matched */
export const ACTIVE = Object.fromEntries(Object.entries(SITES).filter(([, s]) => !s.skip));

/* the request's `model`: a site name, or `site/model` (split at the first slash: openrouter/anthropic/claude-sonnet-4
   is site openrouter, model anthropic/claude-sonnet-4). A name that is no site is not guessed from a substring.
   Returns { site, pick } (pick null = the site's default), or { error } with the HTTP status and message */
export function resolveModel(model) {
  const names = Object.keys(ACTIVE);
  const i = model.indexOf('/');
  const site = ACTIVE[model] ? model : i > 0 && ACTIVE[model.slice(0, i)] ? model.slice(0, i) : null;
  if(!site) return { error: { status: 404, code: 'model_not_found', message: `unknown model "${model}", use auto, a site (${names.join(', ')}) or site/model` } };

  const pick = site == model ? null : model.slice(i + 1) || null;
  if(pick && !ACTIVE[site].pick) return { error: { status: 400, code: 'model_selection_unsupported', message: `${site} has no model selection, use the plain name "${site}"` } };
  return { site, pick };
}
