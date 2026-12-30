/**
 * site-zai: the site table entry of chat.z.ai (GLM), checked live on a free account. See doc/PROVIDERS.md.
 */

export const ZAI = {
  auto: false /* small daily quota, and it may work in its own sandbox instead of calling the tools */,
  name: 'Z.ai',
  rank: 3,
  host: 'chat.z.ai',
  home: 'https://chat.z.ai/',
  chat: 'https://chat.z.ai/c/{id}',
  input: 'textarea#chat-input',
  reply: '.chat-assistant .chat-markdown:not(.chat-markdown-muted)' /* the muted one is the thinking */,
  user: '.chat-user',
  drop: 'div.absolute:has(~ [class*=language-])' /* the language label above a code block */,
  busy: 'button[aria-label="Stop"]',
  ready: '/api/models' /* the model menu is empty before it */,
  pick: { open: '[id^=model-selector]', press: 'pointerdown', option: '[role=menuitemradio]', default: 'GLM-5.3' },
  /* GLM-5.4 is not used and not listed: its free quota lasts a few messages */
  models: ['GLM-5.3', 'GLM-5.3-Flash'],
  context: null,
  capabilities: { tools: true, vision: false, reasoning: false, stream: true },
};
