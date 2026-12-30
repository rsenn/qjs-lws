/**
 * errors: the failures of the bridge and of a site, and their HTTP shape.
 */


/* a site that will not answer: kind is rate_limit, login or not_accepted.
   `retry` = seconds until it is worth trying again */
export class SiteRefusal extends Error {
  constructor(kind, message, retry) {
    super(message);
    this.kind = kind;
    this.retry = retry;
  }
}

export const REFUSALS = {
  rate_limit: { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded' },
  login: { status: 401, type: 'authentication_error', code: 'login_required' },
  not_accepted: { status: 502, type: 'api_error', code: 'prompt_not_accepted' },
  /* the billing guard: see `billing` in SITES */
  billing: { status: 402, type: 'billing_error', code: 'paid_site_blocked' },
  payment_page: { status: 402, type: 'billing_error', code: 'payment_page_reached' },
};

/* error codes of the bridge itself, see doc/DESIGN.md, "Errors" */
export const ERRORS = {
  browser_unreachable: { status: 503, phase: 'browser' },
  page_changed: { status: 502, phase: 'find' },
  chat_not_found: { status: 404, phase: 'find' },
  chat_mismatch: { status: 409, phase: 'verify' },
  chat_ahead: { status: 409, phase: 'verify' },
  invalid_chat: { status: 400, phase: 'find', type: 'invalid_request_error' },
  context_length_exceeded: { status: 400, phase: 'send', type: 'invalid_request_error' },
  attachments_not_supported: { status: 400, phase: 'send', type: 'invalid_request_error' },
  reply_timeout: { status: 504, phase: 'reply' },
  reply_truncated: { status: 502, phase: 'reply' },
  input_busy: { status: 409, phase: 'send' },
  no_browser: { status: 503, phase: 'browser' },
  bridge_error: { status: 502, phase: null },
};

/* a failure that is not the site refusing; extra = { phase, turns } */
export class BridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}


export const inputBusy = () => new BridgeError('input_busy', 'the input box holds text the bridge did not type, it is left as it is', { phase: 'send', retry: 5 });
export const unreachable = what => new BridgeError('browser_unreachable', `nothing answers on the browser's debugging port (${what})`);

/* any failure as { status, retry, body } of the OpenAI error shape. ctx = { chat (the tab), ref ({ id, url }) } */
export function failure(e, ctx = {}) {
  if(ctx.chat?.cdp.closed && !(e instanceof SiteRefusal)) e = unreachable(e.message);
  const refusal = e instanceof SiteRefusal ? (REFUSALS[e.kind] ?? REFUSALS.not_accepted) : null;
  const code = refusal?.code ?? (ERRORS[e.code] ? e.code : 'bridge_error');
  const d = refusal ?? ERRORS[code];
  const sent = !!ctx.chat?.sent;
  const phase = e.phase ?? (refusal ? (e.kind == 'login' ? 'login' : sent ? 'reply' : 'send') : (ERRORS[code].phase ?? ctx.chat?.phase ?? 'send'));
  const error = { message: e.message, type: d.type ?? 'api_error', code, param: null, phase, prompt_sent: sent, ...(e.retry ? { retry_after: Math.ceil(e.retry) } : {}), chat: ctx.ref ?? null, ...(e.turns ? { turns: e.turns } : {}) };
  return { status: d.status, retry: e.retry, body: { error } };
}

/* a JSON response */
export const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });
