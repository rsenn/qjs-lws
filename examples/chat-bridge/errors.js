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
  too_fast: { status: 429, type: 'rate_limit_error', code: 'too_fast' },
  too_long: { status: 400, type: 'invalid_request_error', code: 'context_length_exceeded' },
  verification: { status: 403, type: 'permission_error', code: 'verification_required' },
  suspended: { status: 403, type: 'permission_error', code: 'account_suspended' },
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
  too_fast: { status: 429, phase: 'send', type: 'rate_limit_error' },
  confirm_mismatch: { status: 400, phase: 'find', type: 'invalid_request_error' },
  delete_refused: { status: 409, phase: 'verify' },
  delete_unsupported: { status: 501, phase: 'find' },
  delete_failed: { status: 502, phase: 'find' },
  no_browser: { status: 503, phase: 'browser' },
  browser_conflict: { status: 409, phase: 'browser' },
  invalid_request: { status: 400, phase: null, type: 'invalid_request_error' },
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
  const error = { message: e.message, type: d.type ?? 'api_error', code, param: null, phase, prompt_sent: sent, ...(e.retry ? { retry_after: Math.ceil(e.retry) } : {}), chat: ctx.ref ?? null, ...(e.turns ? { turns: e.turns } : {}), ...(e.max_chars ? { max_chars: e.max_chars } : {}), ...(e.reset_at ? { reset_at: e.reset_at } : {}), ...(e.login ? { login: e.login } : {}) };
  return { status: d.status, retry: e.retry, body: { error } };
}

/* a JSON response */
export const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });

/* the OpenAI error shape for a refusing site; clients read the status, `code` and Retry-After */
export function refusalResponse(err, retry = err.retry, extra = {}) {
  const f = failure(err);
  if(retry) f.body.error.retry_after = Math.ceil(retry);
  return json(f.body, f.status, { ...(retry ? { 'retry-after': String(Math.ceil(retry)) } : {}), ...extra });
}

export const badRequest = (message, code = 'invalid_value', status = 400) => json({ error: { message, type: 'invalid_request_error', code, param: null } }, status);
