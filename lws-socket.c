#include "lws-socket.h"
#include "lws-context.h"
#include "lws-vhost.h"
#include "lws-sockaddr46.h"
#include "lws.h"
#include "js-utils.h"
#include "lws-tcpinfo.h"
#include <assert.h>
#if !defined(_WIN32)
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <net/if.h>
#endif

#include "libwebsockets/lib/core/private-lib-core.h"
#include "quickjs.h"

JSClassID lwsjs_socket_class_id;

/* lws names only some statuses in the status line it writes ("201 " has no
   phrase, every 3xx but 304 is "Redirect"); Bun sends the standard ones.
   Rewrites the first line in [start, *pp) when the standard phrase is known
   and differs. */
static void
lwsjs_fix_reason_phrase(uint8_t* start, uint8_t** pp, uint8_t* end, unsigned code, const char* own) {
  const char* phrase = 0;

  switch(code) {
    case 201: phrase = "Created"; break;
    case 202: phrase = "Accepted"; break;
    case 203: phrase = "Non-Authoritative Information"; break;
    case 204: phrase = "No Content"; break;
    case 205: phrase = "Reset Content"; break;
    case 206: phrase = "Partial Content"; break;
    case 300: phrase = "Multiple Choices"; break;
    case 301: phrase = "Moved Permanently"; break;
    case 302: phrase = "Found"; break;
    case 303: phrase = "See Other"; break;
    case 307: phrase = "Temporary Redirect"; break;
    case 308: phrase = "Permanent Redirect"; break;
    default: break;
  }

  /* the statusText of the caller, not one that would end the line */
  if(own && *own && !strpbrk(own, "\r\n"))
    phrase = own;

  if(!phrase)
    return;

  uint8_t *p = *pp, *eol = start;

  while(eol + 1 < p && !(eol[0] == '\r' && eol[1] == '\n'))
    eol++;

  if(eol + 1 >= p)
    return;

  /* "HTTP/1.1 201 " -> keep up to and including the code's trailing space */
  uint8_t* sp = eol;

  while(sp > start && sp[-1] != ' ')
    sp--;

  size_t plen = strlen(phrase), old = eol - sp;

  if(p - old + plen > end)
    return;

  memmove(sp + plen, eol, p - eol);
  memcpy(sp, phrase, plen);
  *pp = p - old + plen;
}


static uint32_t socket_id;

/* Per-write queue entry. The payload sits at buf + LWS_PRE so libwebsockets
   has room to fill the WebSocket frame header in place. pos is how many
   payload bytes have already been handed to lws_write(). A callback entry
   (queued by socket_queue_callback(), from wsi.wantWrite(fn)) has buf ==
   NULL instead - fn_obj/call_ctx are only meaningful for such an entry,
   letting a pending wantWrite() handler take its turn in FIFO order among
   whatever data chunks are already queued ahead of or behind it, instead
   of firing out of order relative to writes issued around the same time. */
typedef struct {
  struct list_head link;
  uint8_t* buf;
  size_t len, pos;
  enum lws_write_protocol proto;
  lws_sockaddr46 addr;
  BOOL has_addr;
  JSValue fn_obj;
  JSContext* call_ctx;
} WriteChunk;

static WriteChunk*
write_chunk_new(const void* data, size_t len, enum lws_write_protocol proto) {
  WriteChunk* wc = malloc(sizeof(*wc));

  if(!wc)
    return NULL;

  wc->buf = malloc(LWS_PRE + len);

  if(!wc->buf) {
    free(wc);
    return NULL;
  }

  if(len)
    memcpy(wc->buf + LWS_PRE, data, len);

  wc->len = len;
  wc->pos = 0;
  wc->proto = proto;
  wc->has_addr = FALSE;
  wc->fn_obj = JS_UNDEFINED;
  wc->call_ctx = NULL;
  return wc;
}

/* Queues `fn` as a pending writeable-callback entry, in FIFO order with
   whatever WriteChunks are already queued - see the WriteChunk comment
   above. Returns NULL (nothing queued) only on allocation failure. */
static WriteChunk*
socket_queue_callback(LWSSocket* s, JSContext* ctx, JSValueConst fn) {
  WriteChunk* wc = malloc(sizeof(*wc));

  if(!wc)
    return NULL;

  wc->buf = NULL;
  wc->len = 0;
  wc->pos = 0;
  wc->has_addr = FALSE;
  wc->fn_obj = JS_DupValue(ctx, fn);
  wc->call_ctx = ctx;

  list_add_tail(&wc->link, &s->write_queue);

  return wc;
}

static void
write_chunk_free(WriteChunk* wc) {
  if(wc->buf)
    free(wc->buf);
  else
    JS_FreeValue(wc->call_ctx, wc->fn_obj);

  free(wc);
}

/* Builds a WriteChunk for `data` (`len` bytes, `proto`, optional `sa`) and
   appends it to `s->write_queue`, bumping s->write_buffered - the common
   core of every "queue this for later/eventual sending" call site
   (lwsjs_socket_write()'s normal path and its dispatching fast path's
   partial-write leftover, lwsjs_socket_respond()'s optional body). Doesn't
   flush or re-arm anything itself, doesn't touch JS exception state -
   callers that want either do it themselves, since what's appropriate
   differs per call site (see each one). Returns NULL (nothing queued) only
   on allocation failure. */
static WriteChunk*
socket_queue_write(LWSSocket* s, const void* data, size_t len, enum lws_write_protocol proto, const lws_sockaddr46* sa) {
  WriteChunk* wc = write_chunk_new(data, len, proto);

  if(!wc)
    return NULL;

  if(sa) {
    wc->addr = *sa;
    wc->has_addr = TRUE;
  }

  list_add_tail(&wc->link, &s->write_queue);
  s->write_buffered += len;

  return wc;
}

static void
socket_write_queue_clear(LWSSocket* s) {
  while(!list_empty(&s->write_queue)) {
    WriteChunk* wc = list_entry(s->write_queue.next, WriteChunk, link);

    list_del(&wc->link);
    write_chunk_free(wc);
  }

  s->write_buffered = 0;
}

/* 0x4000/16384 - HTTP/2's own default SETTINGS_MAX_FRAME_SIZE (RFC 7540
   §6.5.2), which every connection starts at whether or not the peer later
   raises it. A single lws_write() call for an HTTP body write bigger than
   this reliably closed the connection before a response ever arrived
   instead of lws's own partial-write retry machinery (the loop below)
   picking up where it left off, the way it does for a partial *plain* TCP
   write over HTTP/1.1 - confirmed directly, deterministically, right at
   this exact boundary, against a real HTTPS endpoint that negotiated h2
   via ALPN (see BUGS: tls-client-large-body-closes-above-16kb). Read as
   "TLS record size" at first (a single wsi.write() call above this size
   over a *plain* TLS/h1 connection was never actually confirmed broken,
   only assumed to be the same issue) - the debug log at the time this was
   pinned down showed an h2 mux substream, not a bare TLS wsi, which is
   what actually points at h2's own DATA-frame size cap instead: this
   project's own h2 write path apparently doesn't split a body larger than
   one frame's worth across multiple DATA frames itself, so a body over
   the limit becomes a single frame the peer sees as invalid framing and
   drops. Splitting it into separate wsi.write() calls no bigger than this
   sidesteps that without needing to fix the h2 write path directly (or
   nail down whether it's really that, versus something else specific to
   this size - `lwsi_role_h2(wsi)` would let this check apply only to an
   h2 connection, but requires including the h2 role's private header;
   capping *any* HTTP body write's per-call size this way costs nothing on
   plain HTTP/1.1, which already writes bodies far smaller than this in
   practice, so the extra include isn't worth it just to narrow the
   check). */
#define HTTP_WRITE_CHUNK_MAX 16384

/* Largest websocket frame written at once, bigger messages go out as
   fragments: lws keeps what the socket does not take and refuses to keep
   more than LWS_BUFLIST_OOM_LIMIT (2 MiB), the message was lost then. */
#define WS_WRITE_FRAGMENT_MAX (512 * 1024)

/* enum lws_write_protocol's low nibble (LWS_WRITE_TEXT..LWS_WRITE_H2_STREAM_END)
   as names, for TX traffic logging (socket_flush(), lwsjs_socket_write()'s
   dispatching fast path below). */
static const char* const lwsjs_write_proto_names[] = {
    "TEXT",
    "BINARY",
    "CONTINUATION",
    "HTTP",
    0,
    "PING",
    "PONG",
    "HTTP_FINAL",
    "HTTP_HEADERS",
    "HTTP_HEADERS_CONTINUATION",
    "BUFLIST",
    "NO_FIN",
    "H2_STREAM_END",
};

/* ends the transaction of a server connection: TRUE when it closes now,
   otherwise it is kept and idle until the next request */
BOOL
socket_transaction_completed(LWSSocket* s) {
  /* set first: a next request dispatched inside the call clears it again */
  if(!s->client)
    s->http_idle = TRUE;

  if(lws_http_transaction_completed(s->wsi)) {
    s->completed = TRUE;
    s->http_idle = FALSE;
    return TRUE;
  }

  return FALSE;
}

/* lws_write() for a socket. An h2 stream of a server gets nothing after its
   END_STREAM: a client closes the whole connection for the extra DATA frame,
   which an empty final write after the body would be */
static int
socket_lws_write(LWSSocket* s, uint8_t* buf, size_t len, enum lws_write_protocol wp) {
  if(s->h2_ended && len == 0 && wp == LWS_WRITE_HTTP_FINAL)
    return 0;

  int n = lws_write(s->wsi, buf, len, wp);

  if(n >= 0 && (size_t)n >= len && wp == LWS_WRITE_HTTP_FINAL && !s->client && s->wsi->mux_substream)
    s->h2_ended = TRUE;

  return n;
}

/* how much of an HTTP body an h2 or h3 stream may take now: the peer resets a
   stream sent more than its window, and lws_write() does not check */
static size_t
socket_tx_allowance(LWSSocket* s) {
  int n = s->wsi->mux_substream ? (int)lws_get_peer_write_allowance(s->wsi) : -1;

  return n < 0 ? SIZE_MAX : (size_t)n;
}

/* after a handler returned: ends an h2 response that respond() left open and
   the handler neither wrote a body for nor asked to write one */
void
socket_h2_end_headers(LWSSocket* s) {
  if(!s->h2_end_due)
    return;

  s->h2_end_due = FALSE;

  if(s->wsi && !s->want_write && list_empty(&s->write_queue)) {
    uint8_t buf[LWS_PRE];

    socket_lws_write(s, buf + LWS_PRE, 0, LWS_WRITE_HTTP_FINAL);
  }
}

/* Drain as many queued data chunks as libwebsockets is willing to accept,
   stopping (without consuming it) at a queued callback entry (buf == NULL,
   from wsi.wantWrite(fn) - see the WriteChunk comment above) rather than
   running past it, so a callback queued after some writes only fires once
   those writes actually went out. If any data remains after that (partial
   write, lws holding a partial internally, or a callback entry now at the
   front), re-arm the writeable callback so we get called back to try
   again. Returns how many chunks were fully written out this call, so the
   caller (lwsjs_callback_protocol(), lws-protocol.c) can tell "drained
   nothing" from "drained something" when deciding whether to also invoke a
   callback entry now at the front of the queue. */
int
socket_flush(LWSSocket* s) {
  int n_written = 0;
  BOOL no_credit = FALSE;

  if(!s || !s->wsi)
    return 0;

  while(!list_empty(&s->write_queue)) {
    WriteChunk* wc = list_entry(s->write_queue.next, WriteChunk, link);

    if(!wc->buf)
      break;

    if(lws_partial_buffered(s->wsi))
      break;

    size_t remaining = wc->len - wc->pos;
    enum lws_write_protocol wp = wc->proto;

    /* See the "HTTP body writes have no such per-message-boundary concept"
       comment below - a WS message must never be split like this, only an
       HTTP body write (LWS_WRITE_HTTP/LWS_WRITE_HTTP_FINAL) can be. */
    BOOL is_ws_message = wc->proto != LWS_WRITE_HTTP && wc->proto != LWS_WRITE_HTTP_FINAL;

    size_t allowance = is_ws_message ? SIZE_MAX : socket_tx_allowance(s);
    size_t max = allowance < HTTP_WRITE_CHUNK_MAX ? allowance : HTTP_WRITE_CHUNK_MAX;

    if(remaining && !max) {
      no_credit = TRUE;
      break;
    }

    if(!is_ws_message && remaining > max) {
      remaining = max;

      /* This call won't reach the end of the chunk, so it isn't the FINAL
         write yet even if the chunk as a whole is - only the call that
         actually drains the last byte (wc->pos >= wc->len below) may carry
         LWS_WRITE_HTTP_FINAL; an earlier, truncated call claiming FINAL
         would tell lws the HTTP request body is complete before it is. */
      if(wp == LWS_WRITE_HTTP_FINAL)
        wp = LWS_WRITE_HTTP;
    }

    BOOL is_fragment = FALSE;

    /* one message, several frames: the first has the opcode, all but the
       last have no FIN */
    if(is_ws_message && lwsi_role_ws(s->wsi) && (wc->proto & 0xf) <= LWS_WRITE_CONTINUATION && remaining > WS_WRITE_FRAGMENT_MAX) {
      remaining = WS_WRITE_FRAGMENT_MAX;
      is_fragment = TRUE;
      wp |= LWS_WRITE_NO_FIN;
    }

    if(is_ws_message && wc->pos > 0)
      wp = (wp & ~0xf) | LWS_WRITE_CONTINUATION;

    if(lws_wsi_is_udp(s->wsi)) {
      struct lws_udp* udp;

      if(wc->has_addr && (udp = (struct lws_udp*)lws_get_udp(s->wsi)))
        udp->sa46 = udp->sa46_pending = wc->addr;
    }

    int n;

    if((n = socket_lws_write(s, wc->buf + LWS_PRE + wc->pos, remaining, wp)) < 0) {
      /* Connection is dead — drop everything so we don't keep re-arming. */
      socket_write_queue_clear(s);
      return n_written;
    }

    /* lws_write() can count bytes of its own, past the ones given */
    if((size_t)n > remaining)
      n = remaining;

    if(n > 0) {
      /* Bypasses lwsl_wsi_user()'s fixed 1024-byte formatting buffer (see
         BUGS: lws-log-line-1024-byte-cap) via lwsjs_log_user_line() (lws.h). */
      char prefix[256];
      size_t plen = lwsjs_log_tx_prefix(prefix, sizeof(prefix), s->wsi, (unsigned long)n, lwsjs_write_proto_names[wp & 0xf]);

      lwsjs_log_user_line(s->wsi, prefix, plen, wc->buf + LWS_PRE + wc->pos, (size_t)n);
    }

    /* One lws_write() takes all of a WS frame: what the socket does not
       accept, lws buffers and sends itself (see "Truncated Writes" in
       lws-write.h), writing it again would send it twice. An HTTP body
       write has no frames, the rest of it is written again, with the same
       wp, until the chunk is out. */
    size_t taken = is_ws_message ? remaining : (size_t)n;

    wc->pos += taken;
    s->write_buffered -= taken;

    if(wc->pos >= wc->len) {
      if(!s->client && wc->proto == LWS_WRITE_HTTP_FINAL)
        socket_transaction_completed(s);

      list_del(&wc->link);
      write_chunk_free(wc);
      n_written++;
      continue;
    }

    /* the next fragment waits for the next writable callback, as does a
       write that made no progress */
    if(is_fragment || n == 0)
      break;
  }

  /* without credit the peer's WINDOW_UPDATE asks for the writable callback,
     asking here would call it over and over */
  if(!list_empty(&s->write_queue) && !no_credit)
    lws_callback_on_writable(s->wsi);

  return n_written;
}

/* TRUE while data given to wsi.write() waits in s->write_queue */
BOOL
socket_write_pending(LWSSocket* s) {
  struct list_head* el;

  list_for_each(el, &s->write_queue) if(list_entry(el, WriteChunk, link)->buf) return TRUE;

  return FALSE;
}

/* hands lws the code and reason of wsi.close() for its close frame */
void
socket_send_close_reason(LWSSocket* s) {
  lws_close_reason(s->wsi, s->close_code, (unsigned char*)s->close_reason, s->close_reason_len);
}

/* TRUE if s->write_queue is non-empty and its front entry is a pending
   wsi.wantWrite(fn) callback (buf == NULL) rather than data - i.e. the
   caller (lwsjs_callback_protocol(), lws-protocol.c) should invoke it via
   socket_pop_callback() below instead of expecting socket_flush() to have
   consumed it. */
BOOL
socket_write_queue_front_is_callback(LWSSocket* s) {
  if(list_empty(&s->write_queue))
    return FALSE;

  WriteChunk* wc = list_entry(s->write_queue.next, WriteChunk, link);

  return wc->buf == NULL;
}

/* Pops the pending wsi.wantWrite(fn) callback entry at the front of
   s->write_queue (only valid when socket_write_queue_front_is_callback()
   just returned TRUE) and returns its function, via *pctx its JSContext.
   If anything is still queued behind it (more data, or another callback),
   re-arms the writeable callback so it gets its own turn too - the same
   way socket_flush()'s own tail does for leftover data. */
JSValue
socket_pop_callback(LWSSocket* s, JSContext** pctx) {
  WriteChunk* wc = list_entry(s->write_queue.next, WriteChunk, link);
  JSContext* ctx = wc->call_ctx;
  JSValue fn = JS_DupValue(ctx, wc->fn_obj);

  list_del(&wc->link);
  write_chunk_free(wc);

  if(!list_empty(&s->write_queue))
    lws_callback_on_writable(s->wsi);

  *pctx = ctx;
  return fn;
}

static const enum lws_token_indexes lwsjs_method_tokens[] = {
    WSI_TOKEN_GET_URI,
    WSI_TOKEN_POST_URI,
#ifdef LWS_WITH_HTTP_UNCOMMON_HEADERS
    WSI_TOKEN_OPTIONS_URI,
    WSI_TOKEN_PUT_URI,
    WSI_TOKEN_PATCH_URI,
    WSI_TOKEN_DELETE_URI,
#endif
    WSI_TOKEN_CONNECT,
    WSI_TOKEN_HEAD_URI,
#ifdef LWS_WITH_HTTP2
    WSI_TOKEN_HTTP_COLON_PATH,
#endif
};

static const char* const lwsjs_method_names[] = {
    "GET",
    "POST",
#ifdef LWS_WITH_HTTP_UNCOMMON_HEADERS
    "OPTIONS",
    "PUT",
    "PATCH",
    "DELETE",
#endif
    "CONNECT",
    "HEAD",
#ifdef LWS_WITH_HTTP2
    "COLON_PATH",
#endif
};

static BOOL
is_uri(enum lws_token_indexes ti) {
  for(size_t i = 0; i < countof(lwsjs_method_tokens); i++)
    if(lwsjs_method_tokens[i] == ti)
      return TRUE;

  return FALSE;
}

int
lwsjs_method_index(const char* method) {
  for(int i = 0; i < (int)countof(lwsjs_method_names); ++i)
    if(lwsjs_method_names[i] && !strcasecmp(method, lwsjs_method_names[i]))
      return i;

  return -1;
}

const char*
lwsjs_method_name(int i) {
  if(i >= 0 && i < (int)countof(lwsjs_method_names))
    return lwsjs_method_names[i];

  return 0;
}

LWSSocket*
socket_dup(LWSSocket* s) {
  ++s->ref_count;
  return s;
}

LWSSocket*
socket_alloc(JSContext* ctx, LWSContext* lws) {
  LWSSocket* sock;

  if(!(sock = js_mallocz(ctx, sizeof(LWSSocket))))
    return 0;

  if(lws)
    list_add(&sock->link, &lws->sockets);

  sock->ref_count = 1;
  sock->headers = JS_UNDEFINED;
  /* process wide, so ids stay unique across threads */
  sock->id = __atomic_add_fetch(&socket_id, 1, __ATOMIC_RELAXED);
  sock->method = -1;
  sock->dispatching = FALSE;
  sock->dispatch_reason = -1;

  init_list_head(&sock->write_queue);

  return sock;
}

static LWSSocketType
socket_type(struct lws* wsi) {
  if(lwsi_role_ws(wsi))
    return SOCKET_WS;

  if(lwsi_role_h1(wsi))
    return SOCKET_HTTP;

  if(lwsi_role_h2(wsi))
    return SOCKET_HTTP;

  return SOCKET_RAW;
}

int
socket_getid(struct lws* wsi) {
  LWSSocket* sock;

  if((sock = socket_get(wsi)))
    return sock->id;

  return -1;
}

LWSSocket*
socket_get(struct lws* wsi) {
  void* obj;

  if((obj = lws_get_opaque_user_data(wsi)))
    return lwsjs_socket_data(JS_MKPTR(JS_TAG_OBJECT, obj));

  return 0;
}

static LWSSocket*
socket_get_by_id(JSContext* ctx, int id) {
  return lwsjs_context_socket_by_id(JS_GetRuntime(ctx), id);
}

static void
socket_free(LWSSocket* sock, JSRuntime* rt) {
  DEBUG("free LWSSocket: %p (ref_count = %d)", sock, sock->ref_count);

  if(--sock->ref_count == 0) {
    JS_FreeValueRT(rt, sock->headers);
    sock->headers = JS_UNDEFINED;

    if(sock->write_queue.next)
      socket_write_queue_clear(sock);

    if(sock->raw_uri) {
      js_free_rt(rt, sock->raw_uri);
      sock->raw_uri = 0;
    }

    if(sock->uri) {
      js_free_rt(rt, sock->uri);
      sock->uri = 0;
    }

    if(sock->proto) {
      js_free_rt(rt, sock->proto);
      sock->proto = 0;
    }

    if(sock->close_reason) {
      js_free_rt(rt, sock->close_reason);
      sock->close_reason = 0;
    }

    if(sock->retry) {
      /* struct lws_retry_bo's retry_ms_table is a separate allocation -
         see retry_bo_fromobj(), lws-context.c. */
      if(((const lws_retry_bo_t*)sock->retry)->retry_ms_table)
        js_free_rt(rt, (void*)((const lws_retry_bo_t*)sock->retry)->retry_ms_table);

      js_free_rt(rt, sock->retry);
      sock->retry = 0;
    }

    js_free_rt(rt, sock);
  }
}

static void
socket_delete(LWSSocket* sock, JSRuntime* rt) {
  if(sock->link.next)
    list_del(&sock->link);

  DEBUG("delete LWSSocket: %p (wsi = %p, n = %d, ref_count = %d)", sock, sock->wsi, 0, sock->ref_count);

  if(sock->obj) {
    obj_free(rt, sock->obj);
    sock->obj = 0;
  }

  socket_free(sock, rt);
}

static JSValue
socket_obj2(LWSSocket* sock, JSContext* ctx) {
  return sock ? JS_DupValue(ctx, ptr_obj(ctx, sock->obj)) : JS_NULL;
}

JSValue
lwsjs_socket_fromwsi(JSContext* ctx, struct lws* wsi) {
  void* obj;

  if((obj = lws_get_opaque_user_data(wsi)))
    return JS_DupValue(ctx, JS_MKPTR(JS_TAG_OBJECT, obj));

  return JS_UNDEFINED;
}

struct lws*
lwsjs_socket_wsi(JSValueConst value) {
  LWSSocket* sock;

  if((sock = lwsjs_socket_data(value)))
    return sock->wsi;

  return 0;
}

JSValue
lwsjs_socket_wrap(JSContext* ctx, LWSSocket* sock) {
  JSValue proto = JS_GetClassProto(ctx, lwsjs_socket_class_id);
  JSValue obj = JS_NewObjectProtoClass(ctx, proto, lwsjs_socket_class_id);

  JS_FreeValue(ctx, proto);
  JS_SetOpaque(obj, socket_dup(sock));

  sock->obj = obj_ptr(ctx, obj);

  return obj;
}

JSValue
lwsjs_socket_create(JSContext* ctx, struct lws* wsi) {
  JSValue ret = JS_UNDEFINED;
  LWSSocket* sock;

  struct lws_context* lc = lws_get_context(wsi);

  if((sock = socket_alloc(ctx, lc ? lwsjs_context_fromlws(lc) : NULL))) {
    sock->wsi = wsi;
    ret = lwsjs_socket_wrap(ctx, sock);

    /* lws never attaches opaque_user_data itself for server-accepted wsi's
       (only our own METHOD_CLIENT_CONNECT does, via info.opaque_user_data) -
       so without this, lwsjs_socket_fromwsi()/socket_get() never find a wrapper
       for an accepted connection and lwsjs_socket_get_or_create() mints a
       brand new one on every single callback, breaking wsi identity
       (Map/Set keying, wsi.foo = x, etc.) across calls for HTTP/WS/raw
       server connections. sock->obj already holds a dup'd reference to
       `ret` for the wsi's whole lifetime, so this pointer never dangles. */
    lws_set_opaque_user_data(wsi, JS_VALUE_GET_PTR(ret));
  }

  return ret;
}

void
lwsjs_socket_destroy(JSContext* ctx, struct lws* wsi) {
  LWSSocket* sock;

  /* a wrapper already detached has no wsi, and one of a client wsi that fails
     inside clientConnect() none yet */
  if((sock = socket_get(wsi)) && sock->wsi == wsi) {
    sock->wsi = 0;
    lws_set_opaque_user_data(wsi, 0);

    socket_delete(sock, JS_GetRuntime(ctx));
  }
}

JSValue
lwsjs_socket_get_or_create(JSContext* ctx, struct lws* wsi) {
  JSValue ret = lwsjs_socket_fromwsi(ctx, wsi);
  BOOL create;

  if((create = JS_IsUndefined(ret))) {
    ret = lwsjs_socket_create(ctx, wsi);
  } else {
    /* lws_client_connect_via_info() attaches opaque_user_data (what
       socket_get()/lwsjs_socket_fromwsi() look the wrapper up by, via
       lws_get_opaque_user_data()) to a new client wsi before it fills in
       *info.pwsi (what originally set sock->wsi) - so a callback firing
       in between sees a wrapper whose ->wsi is still stale/NULL. Since
       we were just handed the real, current wsi, correct it here. */
    LWSSocket* sock;

    if((sock = lwsjs_socket_data(ret)) && sock->wsi != wsi)
      sock->wsi = wsi;
  }

  /*DEBUG("%s LWSSocket (wsi = %p, id = %d, ref_count = %d, obj = %p) = %p",
        create ? "create" : "get",
        wsi,
        lwsjs_socket_data(ret)->id,
        lwsjs_socket_data(ret)->ref_count,
        JS_VALUE_GET_OBJ(ret),
        lwsjs_socket_data(ret));*/

  return ret;
}

typedef struct {
  JSValue obj;
  JSContext* ctx;
  struct lws* wsi;
} CustomHeaders;

static void
set_property(JSContext* ctx, JSValueConst obj, const char* name, int nlen, const char* value, int vlen) {
  JSAtom prop = JS_NewAtomLen(ctx, name, nlen);

  JS_SetProperty(ctx, obj, prop, JS_NewStringLen(ctx, value, vlen));
  JS_FreeAtom(ctx, prop);
}

static void
custom_headers_callback(const char* name, int nlen, void* opaque) {
  CustomHeaders* ch = opaque;
  int len = lws_hdr_custom_length(ch->wsi, name, nlen);
  char buf[len + 1];
  int i = 0, j, r = lws_hdr_custom_copy(ch->wsi, buf, len + 1, name, nlen);

  while((j = findb_charset(&name[i], nlen - i, ": ", 2)) < (nlen - i - 1)) {
    int k = i + j;

    while(name[k] == ':' || name[k] == ' ')
      ++k;

    int n = findb_charset(&name[k], nlen - k, "\r\n", 2);
    int end = k + n;

    while(name[end] == '\r' || name[end] == '\n')
      ++end;

    if(n < (nlen - k))
      set_property(ch->ctx, ch->obj, &name[i], j, &name[k], n);

    i = end;

    if(n >= (nlen - k))
      break;
  }

  set_property(ch->ctx, ch->obj, &name[i], findb_charset(&name[i], nlen - i, ": ", 2), buf, r);
}

/* lws hands out the query's arguments urldecoded, one fragment each: encode
   what would read as something else once they are joined into a url again */
static JSValue
uri_args_string(JSContext* ctx, struct lws* wsi, size_t total) {
  static const char hex[] = "0123456789ABCDEF";
  char arg[total + 1], out[total * 3 + 1];
  size_t n = 0;
  int len;

  for(int f = 0; (len = lws_hdr_fragment_length(wsi, WSI_TOKEN_HTTP_URI_ARGS, f)) > 0 || f == 0; f++) {
    if(lws_hdr_copy_fragment(wsi, arg, total + 1, WSI_TOKEN_HTTP_URI_ARGS, f) < 0)
      break;

    if(f)
      out[n++] = '&';

    for(int i = 0; i < len; i++) {
      uint8_t c = arg[i];

      if(c <= 0x20 || c >= 0x7f || strchr("\"#%&+<>", c)) {
        out[n++] = '%';
        out[n++] = hex[c >> 4];
        out[n++] = hex[c & 15];
      } else
        out[n++] = c;
    }
  }

  return JS_NewStringLen(ctx, out, n);
}

/* one string per line of a header sent more than once */
static JSValue
header_fragments(JSContext* ctx, struct lws* wsi, int token, size_t total) {
  JSValue ret = JS_NewArray(ctx);
  char buf[total + 1];
  int len;

  for(int f = 0; (len = lws_hdr_fragment_length(wsi, token, f)) > 0; f++) {
    if(lws_hdr_copy_fragment(wsi, buf, total + 1, token, f) < 0)
      break;

    JS_SetPropertyUint32(ctx, ret, f, JS_NewStringLen(ctx, buf, len));
  }

  return ret;
}

JSValue
lwsjs_socket_headers(JSContext* ctx, struct lws* wsi, char** pproto) {
  JSValue ret = JS_NewObjectProto(ctx, JS_NULL);

  for(int i = WSI_TOKEN_GET_URI; i < WSI_TOKEN_COUNT; i++) {
    if(is_uri(i))
      continue;

    if(i == WSI_TOKEN_HTTP)
      continue;

    size_t len;

    if((len = lws_hdr_total_length(wsi, i)) <= 0)
      continue;

    const char* name;

    if(!(name = (const char*)lws_token_to_string(i)))
      continue;

    size_t namelen = find_charset(name, ": ", 2);
    JSAtom prop = JS_NewAtomLen(ctx, name, namelen);
    char buf[len + 1];
    int r = lws_hdr_copy(wsi, buf, len + 1, i);

    if(namelen == 0) {
      if(*pproto)
        js_free(ctx, *pproto);

      *pproto = js_strndup(ctx, buf, r);
    } else if(i == WSI_TOKEN_HTTP_URI_ARGS) {
      JS_SetProperty(ctx, ret, prop, uri_args_string(ctx, wsi, len));
    } else if(i == WSI_TOKEN_HTTP_SET_COOKIE && lws_hdr_fragment_length(wsi, i, 1) > 0) {
      /* an array then: a value may hold ',' and '; ', they cannot be joined */
      JS_SetProperty(ctx, ret, prop, header_fragments(ctx, wsi, i, len));
    } else {
      JS_SetProperty(ctx, ret, prop, JS_NewStringLen(ctx, buf, r));
    }

    JS_FreeAtom(ctx, prop);
  }

  CustomHeaders ch = {ret, ctx, wsi};

  lws_hdr_custom_name_foreach(wsi, custom_headers_callback, &ch);

  return ret;
}

/* wsi.wantWrite([fn]) - with a callback `fn`, queues it as its own entry in
   s->write_queue (socket_queue_callback() above) so it fires in FIFO order
   relative to whatever wsi.write() calls were already queued, instead of
   replacing a single pending handler slot the way this used to work.
   Without a callback, this is just the old "ask lws for a WRITEABLE
   callback" no-op-if-already-pending behavior (s->want_write), for the
   common case of a plain onWriteable()/onRawWriteable() protocol handler
   driving its own writes. */
static JSValue
lwsjs_socket_want_write(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* lwsjs_socket_destroy() zeroes s->wsi when the connection closes */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if(argc > 0) {
    if(!socket_queue_callback(s, ctx, argv[0]))
      return JS_ThrowOutOfMemory(ctx);

    lws_callback_on_writable(s->wsi);

    return JS_NewBool(ctx, TRUE);
  }

  if(!s->want_write) {
    lws_callback_on_writable(s->wsi);

    s->want_write = TRUE;

    return JS_NewBool(ctx, TRUE);
  }

  return JS_UNDEFINED;
}

/* an established TCP or UNIX stream of the raw role */
static BOOL
socket_writes_anytime(LWSSocket* s) {
  return lwsi_state(s->wsi) == LRS_ESTABLISHED && !strcmp(s->wsi->role_ops->name, "raw-skt") && !lws_wsi_is_udp(s->wsi) && !lws_partial_buffered(s->wsi);
}

static JSValue
lwsjs_socket_write(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  const void* buf = NULL;
  BOOL text = FALSE, have_len = FALSE, have_proto = FALSE;
  int i = 0;
  enum lws_write_protocol proto = -1;
  size_t size = 0, len = 0;
  lws_sockaddr46* sa = 0;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the connection may be gone already (see lwsjs_socket_destroy()) */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if(JS_IsString(argv[i])) {
    text = TRUE;
  }

  if(!(buf = text ? (const void*)JS_ToCStringLen(ctx, &size, argv[i]) : (const void*)JS_GetArrayBuffer(ctx, &size, argv[i])))
    return JS_ThrowTypeError(ctx, "wsi.write: expected string or ArrayBuffer");

  len = size;
  i++;

  /* nothing follows a close() */
  if(s->close_pending) {
    if(text)
      JS_FreeCString(ctx, (const char*)buf);

    return JS_NewInt32(ctx, 0);
  }

  while(i < argc) {
    if(!have_len && i + 1 < argc && JS_IsNumber(argv[i])) {
      len = to_int32(ctx, argv[i++]);
      have_len = TRUE;
    } else if(!have_proto && JS_IsNumber(argv[i])) {
      proto = to_int32(ctx, argv[i++]);
      have_proto = TRUE;
    } else if(!sa && (sa = lwsjs_sockaddr46_data(ctx, argv[i]))) {
      i++;
    } else {
      break;
    }
  }

  if(!have_proto)
    proto = lwsi_role_ws(s->wsi) ? text ? LWS_WRITE_TEXT : LWS_WRITE_BINARY : LWS_WRITE_HTTP;

  if(len > size)
    len = size;

  BOOL is_ws_message = proto != LWS_WRITE_HTTP && proto != LWS_WRITE_HTTP_FINAL;

  /* We're synchronously inside this wsi's own ..._WRITEABLE callback
     dispatch (lws-protocol.c sets s->dispatching/s->dispatch_reason around
     that JS_Call) with nothing already ahead of us in write_queue - lws has
     *just* told us we may write right now, so go straight to lws_write()
     instead of round-tripping through write_chunk_new()/the write_queue/
     socket_flush(), which exist to handle writing outside that window
     (queued for a future WRITEABLE, or a chunk over HTTP_WRITE_CHUNK_MAX
     that needs splitting across several - this fast path only takes over
     the common single-call case; anything bigger falls through to the
     normal queued path below, same as always). Capped to
     HTTP_WRITE_CHUNK_MAX even for a WS message (which is otherwise never
     split - see is_ws_message's use further down): unlike write_chunk_new()
     this uses a stack buffer, so an unbounded single WS write here would
     risk a stack overflow instead of just a large heap allocation. */
  if(s->dispatching && is_writeable_reason(s->dispatch_reason) && list_empty(&s->write_queue) && len <= HTTP_WRITE_CHUNK_MAX && (is_ws_message || len <= socket_tx_allowance(s))) {
    uint8_t stackbuf[LWS_PRE + len];

    if(len)
      memcpy(stackbuf + LWS_PRE, buf, len);

    if(text)
      JS_FreeCString(ctx, (const char*)buf);

    if(sa && lws_wsi_is_udp(s->wsi)) {
      struct lws_udp* udp;

      if((udp = (struct lws_udp*)lws_get_udp(s->wsi)))
        udp->sa46 = udp->sa46_pending = *sa;
    }

    int n = socket_lws_write(s, stackbuf + LWS_PRE, len, proto);

    if(n > 0 && (size_t)n > len)
      n = len;

    if(n > 0) {
      /* Bypasses lwsl_wsi_user()'s fixed 1024-byte formatting buffer (see
         BUGS: lws-log-line-1024-byte-cap) via lwsjs_log_user_line() (lws.h). */
      char prefix[256];
      size_t plen = lwsjs_log_tx_prefix(prefix, sizeof(prefix), s->wsi, (unsigned long)n, lwsjs_write_proto_names[proto & 0xf]);

      lwsjs_log_user_line(s->wsi, prefix, plen, stackbuf + LWS_PRE, (size_t)n);
    }

    /* Same "a WS message is never split, an HTTP body write can be" rule
       as socket_flush() (see its own comment on is_ws_message) - a
       partial HTTP write's leftover still needs to go out, but we won't
       get another synchronous invitation to write until the next real
       WRITEABLE, so queue it and re-arm exactly like socket_flush()'s own
       tail does. */
    if(n >= 0 && !is_ws_message && (size_t)n < len) {
      if(socket_queue_write(s, stackbuf + LWS_PRE + n, len - (size_t)n, proto, NULL))
        lws_callback_on_writable(s->wsi);
    } else if(n >= 0 && !s->client && proto == LWS_WRITE_HTTP_FINAL) {
      socket_transaction_completed(s);
    }

    DEBUG_WSI(s->wsi, "direct-wrote %d/%d bytes (dispatching, proto=%d)", n, (int)len, proto);

    return JS_NewInt32(ctx, (int)len);
  }

  WriteChunk* wc = socket_queue_write(s, buf, len, proto, sa);

  if(text)
    JS_FreeCString(ctx, (const char*)buf);

  if(!wc)
    return JS_ThrowOutOfMemory(ctx);

  /* Request a WRITEABLE callback rather than flushing right here: an
     eager, synchronous socket_flush() from a wsi.write() called outside of
     any writeable dispatch (the common case - a WS/TCP send() from
     arbitrary JS code, or an HTTP wsi.write() before wsi.respond() has
     ever run for this transaction) has no way to know whether it's even
     legal to put bytes on the wire right now - for an HTTP response in
     particular, calling it before respond() has written the status line/
     headers sent this chunk straight out first, corrupting the framing
     (confirmed directly: curl got an unparseable response). Draining now
     happens only from the real ..._WRITEABLE dispatch (lws-protocol.c,
     unconditionally calls socket_flush() there) - or from this same
     function's own dispatching fast path above, when we already know
     it's our turn to write. A raw stream has no framing to get wrong, its
     bytes go out now: they must survive an exit in the same tick. */
  if(socket_writes_anytime(s))
    socket_flush(s);

  if(!list_empty(&s->write_queue))
    lws_callback_on_writable(s->wsi);

  DEBUG_WSI(s->wsi, "queued %d bytes, %d buffered, partial=%d", (int)len, (int)s->write_buffered, (int)lws_partial_buffered(s->wsi));

  return JS_NewInt32(ctx, (int)len);
}

/* bytes the header lines of a headers object need, name + value + ": " and
   the line end, so respond() can size its buffer to the real headers (Bun
   sends any amount of headers, a fixed buffer silently lost the rest) */
static size_t
lwsjs_headers_size(JSContext* ctx, JSValueConst obj) {
  JSPropertyEnum* tab = 0;
  uint32_t tab_len;
  size_t total = 0;

  if(JS_GetOwnPropertyNames(ctx, &tab, &tab_len, obj, JS_GPN_STRING_MASK | JS_GPN_SET_ENUM))
    return 0;

  for(uint32_t j = 0; j < tab_len; j++) {
    size_t nlen = 0, vlen;
    const char* name = JS_AtomToCStringLen(ctx, &nlen, tab[j].atom);
    JSValue value = JS_GetProperty(ctx, obj, tab[j].atom);
    uint32_t nelem = 0;

    if(js_array_length(ctx, value, &nelem)) {
      for(uint32_t k = 0; k < nelem; k++) {
        JSValue elem = JS_GetPropertyUint32(ctx, value, k);
        const char* v = JS_ToCStringLen(ctx, &vlen, elem);

        if(v) {
          total += nlen + vlen + 4;
          JS_FreeCString(ctx, v);
        }

        JS_FreeValue(ctx, elem);
      }
    } else {
      const char* v = JS_ToCStringLen(ctx, &vlen, value);

      if(v) {
        total += nlen + vlen + 4;
        JS_FreeCString(ctx, v);
      }
    }

    JS_FreeValue(ctx, value);

    if(name)
      JS_FreeCString(ctx, name);

    JS_FreeAtom(ctx, tab[j].atom);
  }

  js_free(ctx, tab);
  return total;
}

static JSValue
lwsjs_socket_respond(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  uint8_t* ptr = NULL;
  size_t tmp_len, body_size = 0, written = 0;
  int64_t len = -1;
  int code = -1, header_arg = -1;
  BOOL is_str = FALSE;
  struct lwsjs_view local, *view = NULL;
  uint8_t* vstart = NULL;
  int dst_arg = -1;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the client may have hung up while the handler was still working:
     lwsjs_socket_destroy() zeroes s->wsi, and lws_add_http_common_headers()
     below writes through it */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  for(int i = 0; i < argc; ++i) {
    if(code == -1 && header_arg == -1 && ptr == NULL && JS_IsNumber(argv[i])) {
      code = to_int32(ctx, argv[i]);
      continue;
    }

    if(len == -1 && (JS_IsNumber(argv[i]) || JS_IsBigInt(ctx, argv[i]))) {
      len = to_int64(ctx, argv[i]);
      continue;
    }

    if(!ptr && header_arg == -1) {
      if(JS_IsObject(argv[i]) && (ptr = get_buffer(ctx, 1, &argv[i], &tmp_len))) {
        len = len == -1 ? (int64_t)tmp_len : len;
        body_size = tmp_len;
        continue;
      }

      if(JS_IsString(argv[i]) && (ptr = (uint8_t*)JS_ToCStringLen(ctx, &tmp_len, argv[i]))) {
        len = len == -1 ? (int64_t)tmp_len : len;
        body_size = tmp_len;
        is_str = TRUE;
        continue;
      }
    }

    if(JS_IsObject(argv[i])) {
      /* the output range comes last: a wrapped View | Buffer, or an ArrayBuffer and its offset
         (an ArrayBuffer is only the body when no body was seen yet, see above) */
      if(lwsjs_view_data(ctx, argv[i]) || ((ptr || header_arg != -1) && get_buffer(ctx, 1, &argv[i], &tmp_len))) {
        dst_arg = i;
        break;
      }

      if(header_arg == -1) {
        header_arg = i;
        continue;
      }
    }

    break;
  }

  if(dst_arg != -1 && !(vstart = lwsjs_view_args(ctx, &view, &local, argc - dst_arg, argv + dst_arg))) {
    if(is_str)
      JS_FreeCString(ctx, (const char*)ptr);

    return JS_EXCEPTION;
  }

  /* the header block of a response has to fit in here: with the 2 KB lws
     recommends, a response with more headers than that silently lost the
     ones that did not fit */
  size_t space = LWS_RECOMMENDED_MIN_HEADER_SPACE + 32 + 512; /* 512 for a statusText */
  uint8_t* hbuf = NULL; /* heap buffer when the headers do not fit the stack one */

  if(!view && header_arg != -1)
    space += lwsjs_headers_size(ctx, argv[header_arg]);

  uint8_t* start;

  if(view)
    start = vstart;
  else if(space <= 8 * LWS_RECOMMENDED_MIN_HEADER_SPACE) {
    start = alloca(LWS_PRE + space) + LWS_PRE;
  } else {
    if(!(hbuf = js_malloc(ctx, LWS_PRE + space))) {
      if(is_str)
        JS_FreeCString(ctx, (const char*)ptr);

      return JS_ThrowOutOfMemory(ctx);
    }

    start = hbuf + LWS_PRE;
  }

  uint8_t *const end = view ? view->end : start + space, *p = start;

#define RESPOND_RETURN(x) \
  do { \
    JSValue r_ = (x); \
    js_free(ctx, hbuf); \
    return r_; \
  } while(0)

  /* lws_add_http_common_headers() answers `connection: close` whenever there
   * is no content-length, which is wrong for a chunked response (the chunk
   * framing delimits the body) and for a status that has no body at all
   * (204, 304, 1xx; they must not carry a content-length either). h1 only:
   * leave the connection alive when the request allowed it, like Bun. */
  BOOL delimited = FALSE;

  if(!s->wsi->mux_substream && len <= 0) {
    if(code == 204 || code == 304 || (code >= 100 && code < 200))
      delimited = TRUE;
    else if(header_arg != -1) {
      JSValue te = JS_GetPropertyStr(ctx, argv[header_arg], "transfer-encoding");
      const char* tes = JS_IsString(te) ? JS_ToCString(ctx, te) : NULL;

      if(tes && !strcasecmp(tes, "chunked"))
        delimited = TRUE;

      if(tes)
        JS_FreeCString(ctx, tes);

      JS_FreeValue(ctx, te);
    }
  }

  if(delimited ? (lws_add_http_header_status(s->wsi, code, &p, end) ||
                  (s->wsi->http.conn_type != HTTP_CONNECTION_KEEP_ALIVE && lws_add_http_header_by_token(s->wsi, WSI_TOKEN_CONNECTION, (const unsigned char*)"close", 5, &p, end)))
               : lws_add_http_common_headers(s->wsi, code, NULL, len > 0 ? (uint64_t)len : LWS_ILLEGAL_HTTP_CONTENT_LEN, &p, end)) {
    if(is_str)
      JS_FreeCString(ctx, (const char*)ptr);

    RESPOND_RETURN(JS_ThrowInternalError(ctx, "lws_add_http_common_headers failed"));
  }

  JSValue text = JS_GetPropertyStr(ctx, this_val, "statusText");
  const char* own = JS_IsString(text) && !s->wsi->mux_substream ? JS_ToCString(ctx, text) : NULL;

  lwsjs_fix_reason_phrase(start, &p, end, code, own);

  if(own)
    JS_FreeCString(ctx, own);

  JS_FreeValue(ctx, text);

  JSPropertyEnum* tab = 0;
  uint32_t tab_len;
  int hdr_err = 0;

  if(header_arg != -1 && !JS_GetOwnPropertyNames(ctx, &tab, &tab_len, argv[header_arg], JS_GPN_STRING_MASK | JS_GPN_SET_ENUM)) {
    for(uint32_t j = 0; j < tab_len; j++) {
      const void* name = JS_AtomToCString(ctx, tab[j].atom);
      JSValue value = JS_GetProperty(ctx, argv[header_arg], tab[j].atom);

      /* Array values emit one header line per element. Needed for
         Set-Cookie (RFC 6265 forbids comma-folding) and accepted
         generally so callers can pass a list under any name. */
      uint32_t nelem = 0;
      size_t vlen;
      const void* vstr;

      if(js_array_length(ctx, value, &nelem)) {
        for(uint32_t k = 0; k < nelem; k++) {
          JSValue elem = JS_GetPropertyUint32(ctx, value, k);

          if((vstr = JS_ToCStringLen(ctx, &vlen, elem))) {
            if(lws_add_http_header_by_name(s->wsi, name, vstr, vlen, &p, end)) {
              JS_ThrowInternalError(ctx, "lws_add_http_header_by_name");
              hdr_err = 1;
            }

            JS_FreeCString(ctx, vstr);
          }

          JS_FreeValue(ctx, elem);
        }
      } else if((vstr = JS_ToCStringLen(ctx, &vlen, value))) {
        if(lws_add_http_header_by_name(s->wsi, name, vstr, vlen, &p, end)) {
          JS_ThrowInternalError(ctx, "lws_add_http_header_by_name");
          hdr_err = 1;
        }

        JS_FreeCString(ctx, vstr);
      }

      JS_FreeValue(ctx, value);
      JS_FreeCString(ctx, name);
      JS_FreeAtom(ctx, tab[j].atom);
    }

    js_free(ctx, tab);
  }

  /* a header that did not fit is an error, not something to drop silently */
  if(hdr_err) {
    if(is_str)
      JS_FreeCString(ctx, (const char*)ptr);

    RESPOND_RETURN(JS_EXCEPTION);
  }

  int err;

  if(view) {
    err = lws_finalize_http_header(s->wsi, &p, end);
  } else {
    /* A response that will never have a body (no body argument here, and
       nothing already queued via a prior wsi.write() for this transaction)
       MUST be finalized with LWS_WRITE_H2_STREAM_END, or under h2/h3 the
       HEADERS frame goes out without END_STREAM: the stream never
       completes, the client waits forever for a body that's never coming,
       and lws has no timeout watching for it (see lws-write.h's own doc
       comment on lws_finalize_write_http_header_flags()). h1 is unaffected
       either way - the flag only matters to the h2/h3 write path. */

#ifdef HAVE_LWS_FINALIZE_WRITE_HTTP_HEADER_FLAGS
    BOOL will_have_body = (ptr && len > 0) || !list_empty(&s->write_queue);
    /* a handler may still write after this, see socket_h2_end_headers() */
    BOOL end_later = !will_have_body && s->wsi->mux_substream && s->dispatching && len != 0 && !(code == 204 || code == 304 || (code >= 100 && code < 200));

    err = lws_finalize_write_http_header_flags(s->wsi, start, &p, end, LWS_WRITE_HTTP_HEADERS | (will_have_body || end_later ? 0 : LWS_WRITE_H2_STREAM_END)) ? -1 : 0;

    if(end_later)
      s->h2_end_due = TRUE;
    else if(!will_have_body && s->wsi->mux_substream)
      s->h2_ended = TRUE;
#else
    /* No flags control on this libwebsockets - a bodyless response under
       h2/h3 won't carry END_STREAM and the client will hang waiting for a
       body that never comes (see the comment above); h1 is unaffected. */
    err = lws_finalize_write_http_header(s->wsi, start, &p, end) ? -1 : 0;
#endif
  }

  if(err) {
    if(is_str)
      JS_FreeCString(ctx, (const char*)ptr);

    RESPOND_RETURN(JS_ThrowInternalError(ctx, "lws_finalize_http_header returned %d", err));
  }

  written = lws_ptr_diff_size_t(p, start);
  DEBUG_WSI(s->wsi, "wrote headers (%d)", written);

  /* No explicit lws_http_transaction_completed() call here for the
     headers-only case, on purpose: respond() is always called synchronously
     from within whatever reason is still handling the *request* (HTTP,
     HTTP_BODY_COMPLETION, ...), never from a WRITEABLE dispatch - calling
     it from inside that same still-in-progress dispatch confirmed
     reproducibly wrong (an immediate, tight HTTP/FILTER_HTTP_CONNECTION/
     HTTP_DROP_PROTOCOL loop, never reaching the client) rather than just
     resetting for the next transaction once this dispatch actually
     returns, which is what lws's own examples rely on instead (see
     minimal-http-server-form-post-file.c's lws_http_redirect() call,
     which never calls lws_http_transaction_completed() either). Simply
     returning from the HTTP handler is enough for lws to reset/complete
     the transaction itself. */

  if(ptr && len > 0) {
    /* the length given is the content-length of the headers, the body may be
       shorter: nothing past its end goes out */
    int64_t copy = MIN(len, (int64_t)body_size);

    if(view) {
      if((copy = MIN(copy, (int64_t)lws_ptr_diff_size_t(end, p))) > 0) {
        memcpy(p, ptr, copy);
        p += copy;
        written += copy;
      }
    } else {
      /* Queued rather than lws_write()'d directly: this must not jump ahead
         of anything the caller already queued via wsi.write() before calling
         respond() (see BUGS-adjacent discussion - a premature wsi.write()
         used to leave its chunk stranded in write_queue forever, since
         nothing here ever drained it), and reusing socket_queue_write()/
         socket_flush() gets the same partial-write retry and
         HTTP_WRITE_CHUNK_MAX splitting every other body write already has,
         instead of this one single unbounded, unretried lws_write() call.
         socket_flush() does its own TX traffic logging for whatever it
         actually sends, so there's nothing to log here directly. */
      WriteChunk* wc = socket_queue_write(s, ptr, (size_t)copy, LWS_WRITE_HTTP_FINAL, NULL);

      if(is_str) {
        JS_FreeCString(ctx, (const char*)ptr);
        is_str = FALSE;
      }

      if(!wc)
        RESPOND_RETURN(JS_ThrowOutOfMemory(ctx));

      written += (size_t)copy;

      /* flush now only when lws just invited a write, else wait for WRITEABLE */
      if(s->dispatching && is_writeable_reason(s->dispatch_reason))
        socket_flush(s);
      else
        lws_callback_on_writable(s->wsi);
    }

    DEBUG_WSI(s->wsi, "wrote body (%" PRId64 ")", len);
  }

  if(is_str)
    JS_FreeCString(ctx, (const char*)ptr);

  /* into a View | Buffer: its cursor moves past what was written, into (ArrayBuffer, [offset]):
     the new offset goes back to the array */
  if(view) {
    view->p = p;

    if(argc - dst_arg >= 2)
      lwsjs_view_commit(ctx, argv + dst_arg, view);
  }

  RESPOND_RETURN(js_new_size(ctx, written));
}

/* wsi.transactionCompleted() - manual escape hatch for a handler that
   wrote its own response bytes directly (bypassing respond()/write()
   entirely) and needs lws to decide "close now" vs "reset for the next
   keep-alive transaction" itself, the same way respond()'s headers-only
   path and socket_flush()/lwsjs_socket_write()'s dispatching fast path
   already do automatically for the common cases. Returns true if the
   connection will now close, false if it reset for a new transaction. */
static JSValue
lwsjs_socket_transaction_completed(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the connection may be gone already (see lwsjs_socket_destroy()) */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  return JS_NewBool(ctx, socket_transaction_completed(s));
}

/* wsi.longPollRxOnly() - h2 client stream only: half-closes the stream
   (sends an END_STREAM-flagged zero-length DATA frame) and marks it
   immortal/read-only, for a server that supports an immortal long-poll
   stream the client just wants to keep reading from indefinitely.
   Returns false if this wasn't an h2 client stream. */
static JSValue
lwsjs_socket_long_poll_rxonly(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the connection may be gone already (see lwsjs_socket_destroy()) */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  return JS_NewBool(ctx, lws_h2_client_stream_long_poll_rxonly(s->wsi) == 0);
}

static JSValue
lwsjs_socket_set_timeout(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  int32_t secs;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->wsi)
    return JS_UNDEFINED;

  secs = argc > 0 ? to_int32(ctx, argv[0]) : 0;

  /* PENDING_TIMEOUT_USER_OK is lws's generic "app-defined timeout, no
     specific internal meaning" reason - secs <= 0 cancels any pending
     timeout the same way lws itself does internally (NO_PENDING_TIMEOUT). */
  lws_set_timeout(s->wsi, secs > 0 ? PENDING_TIMEOUT_USER_OK : NO_PENDING_TIMEOUT, secs);

  return JS_UNDEFINED;
}

static JSValue
lwsjs_socket_close(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  uint32_t reason = 1000;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(s->wsi == NULL)
    return JS_UNDEFINED;

  if(argc > 0 && !JS_IsUndefined(argv[0]))
    reason = to_uint32(ctx, argv[0]);

  /* a wsi still shutting down is not idle any more */
  s->http_idle = FALSE;

  /* A synchronous close() from inside one of these client "connection
     established" callbacks would force this dispatch's return value to
     -1 below (see the s->dispatching comment further down) - but each of
     them reads a nonzero return from *that specific* callback as "the
     connection was rejected", not "close it gracefully", routing to
     CLIENT_CONNECTION_ERROR instead of a graceful close:
       - LWS_CALLBACK_RAW_CONNECTED: ops-raw-skt.c's lws_raw_skt_connect()
         -> lws_inform_client_conn_fail() (formerly BUGS:
         raw-client-immediate-close-fires-error-not-close)
       - LWS_CALLBACK_CLIENT_ESTABLISHED (ws): client-ws.c -> cce = "HS:
         Rejected at CLIENT_ESTABLISHED" (BUGS:
         test-websocket-hs-rejected-on-sync-close)
     Deliberately NOT LWS_CALLBACK_ESTABLISHED_CLIENT_HTTP, which has the
     same "nonzero return = rejected" semantics in client-http.c but
     deferring the close there was tried and reproducibly hung the whole
     process (not even a JS-level setTimeout fallback fired) - needs
     separate investigation before it's safe to add here.
     Server-side counterparts (RAW_ADOPT, ESTABLISHED) don't need this: a
     nonzero return there goes straight to a real close
     (lws_close_free_wsi()/lws_wsi_close()), since there's no "client
     connection failed" concept for a server accepting a connection.
     Defer the actual close a microtask past the callback's own return
     instead, so the establishment callback reports success normally and
     the deferred close() call (now outside dispatch) produces a real
     CLOSE/RAW_CLOSE. */
  if(s->dispatching) {
    switch(s->dispatch_reason) {
      case LWS_CALLBACK_RAW_CONNECTED:
      case LWS_CALLBACK_CLIENT_ESTABLISHED: {
        JS_FreeValue(ctx, js_invoke_deferred(ctx, this_val, "close", argc, argv));
        return JS_UNDEFINED;
      }
    }
  }

  if(socket_type(s->wsi) == SOCKET_WS) {
    size_t n = 0;
    uint8_t* p = NULL;
    const char* str = 0;

    if(argc > 1 && !JS_IsUndefined(argv[1])) {
      if(!(p = get_buffer(ctx, argc - 1, argv + 1, &n)))
        p = (uint8_t*)(str = JS_ToCStringLen(ctx, &n, argv[1]));
    }

    /* Stash our own copy of code+reason before lws_close_reason() below:
       see the close_code/close_reason comment in lws-socket.h for why
       lwsjs_callback_protocol() reads back from here rather than from
       lws_get_close_length()/lws_get_close_payload() at CLOSED time. */
    s->close_code = (uint16_t)reason;
    s->close_code_set = TRUE;

    if(s->close_reason) {
      js_free(ctx, s->close_reason);
      s->close_reason = NULL;
    }

    s->close_reason_len = (uint32_t)n;

    if(p && n > 0 && (s->close_reason = js_malloc(ctx, n)))
      memcpy(s->close_reason, p, n);
    else
      s->close_reason_len = 0;

    if(str)
      JS_FreeCString(ctx, str);

    /* messages still queued go out first, lwsjs_callback_protocol() closes
       once they did; the timeout covers a peer that takes nothing */
    if(socket_write_pending(s) && reason != LWS_CLOSE_STATUS_ABNORMAL_CLOSE) {
      s->close_pending = TRUE;
      lws_set_timeout(s->wsi, PENDING_TIMEOUT_USER_REASON_BASE, 30);
      lws_callback_on_writable(s->wsi);
      return JS_UNDEFINED;
    }

    socket_send_close_reason(s);
  }

  /* Freeing the wsi here is only safe when we're not still inside the
     protocol callback dispatch for this same wsi (lwsjs_callback_protocol(),
     lws-context.c). Some reasons (LWS_CALLBACK_RAW_ADOPT/RAW_CONNECTED
     in particular) keep using the wsi right after the callback returns
     (lws_role_call_adoption_bind(), etc. - see libwebsockets/lib/core-
     net/adopt.c), so freeing it synchronously from inside that same
     callback is a use-after-free/segfault. When dispatching, just mark
     the socket closed - lwsjs_callback_protocol() already turns that into a
     `return -1` for the in-progress callback, and lws's own state
     machine (which is what invoked us) frees the wsi safely once its
     callback call actually returns. */
  if(s->dispatching)
    s->closed = TRUE;
  else
    lws_close_free_wsi(s->wsi, reason, __func__);

  return JS_UNDEFINED;
}

static JSValue
lwsjs_socket_http_client_read(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  JSValue ret = JS_UNDEFINED;
  size_t n;
  uint8_t *p, *q;
  int l, result;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the connection may be gone already (see lwsjs_socket_destroy()) */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if((q = p = get_buffer(ctx, argc, argv, &n))) {
    l = n;
    result = lws_http_client_read(s->wsi, (char**)&p, &l);

    if(result != -1)
      ret = JS_NewInt32(ctx, l);
  }

  return ret;
}

static JSValue
lwsjs_socket_add_header(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  const void *name = 0, *value;
  size_t vlen;
  enum lws_token_indexes token = -1;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if(argc > 0 && JS_IsNumber(argv[0])) {
    token = to_int32(ctx, argv[0]);
  } else if(argc == 0 || !(name = JS_ToCString(ctx, argv[0]))) {
    return JS_ThrowTypeError(ctx, "argument 1 must be name");
  }

  if(argc < 2 || !(value = JS_ToCStringLen(ctx, &vlen, argv[1]))) {
    JS_FreeCString(ctx, name);
    return JS_ThrowTypeError(ctx, "argument 2 must be value");
  }

  struct lwsjs_view local, *v;
  uint8_t* start;

  if(!(start = lwsjs_view_args(ctx, &v, &local, argc - 2, argv + 2))) {
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, value);
    return JS_EXCEPTION;
  }

  int r = name ? lws_add_http_header_by_name(s->wsi, name, value, vlen, &v->p, v->end) : lws_add_http_header_by_token(s->wsi, token, value, vlen, &v->p, v->end);

  JS_FreeCString(ctx, name);
  JS_FreeCString(ctx, value);

  if(r)
    return JS_ThrowInternalError(ctx, "lws_add_http_header_by_* failed");

  if(argc > 3)
    lwsjs_view_commit(ctx, argv + 2, v);

  return js_new_size(ctx, lwsjs_view_len(v, start));
}

static JSValue
lwsjs_socket_client_http_multipart(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  JSValue ret = JS_UNDEFINED;
  const char *name = 0, *filename = 0, *content_type = 0;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  /* the connection may be gone already (see lwsjs_socket_destroy()) */
  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if(!s->wsi->http.multipart)
    return ret;

  if(argc > 0 && !is_nullish(argv[0]))
    name = JS_ToCString(ctx, argv[0]);

  if(argc > 1 && !is_nullish(argv[1]))
    filename = JS_ToCString(ctx, argv[1]);

  if(argc > 2 && !is_nullish(argv[2]))
    content_type = JS_ToCString(ctx, argv[2]);

  struct lwsjs_view local, *v;
  uint8_t* start;

  if(!(start = lwsjs_view_args(ctx, &v, &local, argc - 3, argv + 3))) {
    ret = JS_EXCEPTION;
  } else {
    size_t room = v->end - v->p;
    char* cp = (char*)v->p;

    if(lws_client_http_multipart(s->wsi, name, filename, content_type, &cp, (char*)v->end)) {
      ret = JS_ThrowRangeError(ctx, "lws_client_http_multipart: does not fit into buffer of len %d", (int)room);
    } else {
      v->p = (uint8_t*)cp;

      if(argc > 4)
        lwsjs_view_commit(ctx, argv + 3, v);

      ret = js_new_size(ctx, lwsjs_view_len(v, start));
    }
  }

  if(name)
    JS_FreeCString(ctx, name);
  if(filename)
    JS_FreeCString(ctx, filename);
  if(content_type)
    JS_FreeCString(ctx, content_type);

  return ret;
}

enum {
  FUNCTION_LIST,
  FUNCTION_GET,
};

static JSValue
lwsjs_socket_functions(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  JSValue ret = JS_UNDEFINED;

  switch(magic) {
    case FUNCTION_LIST: {
      ret = lwsjs_context_sockets(ctx, NULL);
      break;
    }

    case FUNCTION_GET: {
      ret = socket_obj2(socket_get_by_id(ctx, to_int32(ctx, argv[0])), ctx);
      break;
    }
  }

  return ret;
}

enum {
  PROP_HEADERS,
  PROP_ID,
  PROP_CLIENT,
  PROP_RESPONSE_CODE,
  PROP_FD,
  PROP_METHOD,
  PROP_URI,
  PROP_RAW_URI,
  PROP_BODY_PENDING,
  PROP_DISPATCHING,
  PROP_DISPATCH_REASON,
  PROP_REDIRECTED_TO_GET,
  PROP_BUFFERED_AMOUNT,
  PROP_PROTOCOL,
  PROP_REASON_PHRASE,
  PROP_VHOST,
  PROP_TAG,
  PROP_TLS,
  PROP_PEER,
  PROP_LOCAL,
  PROP_UDP,
  PROP_CONTEXT,
  PROP_PEER_WRITE_ALLOWANCE,
  PROP_PARENT,
  PROP_CHILD,
  PROP_NETWORK,
  PROP_EXTENSIONS,
  PROP_H2,
  PROP_UNFRAMED_BODY,
  PROP_HTTP_IDLE,
  PROP_PIPELINE_LEADER,
  PROP_IS_PIPELINE_LEADER,
  PROP_PIPELINE_QUEUE_DEPTH,
  PROP_SEND_PIPE_CHOKED,
  PROP_PEER_CERTIFICATE,
  PROP_TLS_SESSION_REUSED,
  PROP_TCP_INFO,
#ifdef LWS_WITH_CONMON
  PROP_CONMON,
#endif
};

static JSValue
lwsjs_socket_set(JSContext* ctx, JSValueConst this_val, JSValueConst value, int magic) {
  LWSSocket* s;
  JSValue ret = JS_UNDEFINED;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "LWSSocket has no wsi yet");

  switch(magic) {
    case PROP_BODY_PENDING: {
      lws_client_http_body_pending(s->wsi, (s->body_pending = to_int32(ctx, value)));
      break;
    }
  }

  return ret;
}

/* Scratch buffer sizing for lws_tls_peer_cert_info() - same oversized-buffer
   trick as lws-tls.c's X509_INFO_BUF_SIZE (see its own comment for why the
   `len` argument has to be computed this way). */
#define WSI_CERT_INFO_BUF_SIZE 8192

static BOOL
wsi_cert_info(struct lws* wsi, enum lws_tls_cert_info type, uint8_t* buf) {
  union lws_tls_cert_info_results* r = (union lws_tls_cert_info_results*)buf;

  return lws_tls_peer_cert_info(wsi, type, r, WSI_CERT_INFO_BUF_SIZE - sizeof(*r) + sizeof(r->ns.name)) == 0;
}

static JSValue
wsi_cert_info_string(struct lws* wsi, JSContext* ctx, enum lws_tls_cert_info type) {
  uint8_t buf[WSI_CERT_INFO_BUF_SIZE];
  union lws_tls_cert_info_results* r = (union lws_tls_cert_info_results*)buf;

  if(!wsi_cert_info(wsi, type, buf))
    return JS_UNDEFINED;

  return JS_NewStringLen(ctx, r->ns.name, (size_t)r->ns.len);
}

static JSValue
wsi_cert_info_date(struct lws* wsi, JSContext* ctx, enum lws_tls_cert_info type) {
  uint8_t buf[WSI_CERT_INFO_BUF_SIZE];
  union lws_tls_cert_info_results* r = (union lws_tls_cert_info_results*)buf;
  JSValue global, ctor, ret, arg;

  if(!wsi_cert_info(wsi, type, buf))
    return JS_UNDEFINED;

  global = JS_GetGlobalObject(ctx);
  ctor = JS_GetPropertyStr(ctx, global, "Date");
  JS_FreeValue(ctx, global);

  arg = JS_NewFloat64(ctx, (double)r->time * 1000.0);
  ret = JS_CallConstructor(ctx, ctor, 1, &arg);
  JS_FreeValue(ctx, ctor);

  return ret;
}

static JSValue
lwsjs_socket_get(JSContext* ctx, JSValueConst this_val, int magic) {
  LWSSocket* s;
  JSValue ret = JS_UNDEFINED;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->wsi && magic > PROP_PROTOCOL)
    return JS_UNDEFINED;

  switch(magic) {
    case PROP_HEADERS: {
      ret = JS_DupValue(ctx, s->headers);
      break;
    }

    case PROP_ID: {
      ret = JS_NewUint32(ctx, s->id);
      break;
    }

    case PROP_CLIENT: {
      ret = JS_NewBool(ctx, s->client);
      break;
    }

    case PROP_RESPONSE_CODE: {
      if(s->response_code != 0)
        ret = JS_NewInt32(ctx, s->response_code);

      break;
    }

    case PROP_FD: {
      int32_t fd = s->wsi ? (int32_t)lws_get_socket_fd(s->wsi) : -1;
      ret = JS_NewInt32(ctx, fd);
      break;
    }

    case PROP_REASON_PHRASE: {
      char line[256];
      const char* sp;

      /* the status line without the version, as in "299 Custom Thing" */
      if(lws_hdr_copy(s->wsi, line, sizeof(line), WSI_TOKEN_HTTP) > 0)
        ret = JS_NewString(ctx, (sp = strchr(line, ' ')) ? sp + 1 : "");

      break;
    }

    case PROP_METHOD: {
      const char* method;

      if((method = lwsjs_method_name(s->method)))
        ret = JS_NewString(ctx, method);

      break;
    }

    case PROP_URI: {
      ret = s->uri ? JS_NewString(ctx, s->uri) : JS_NULL;
      break;
    }

    case PROP_RAW_URI: {
      ret = s->raw_uri ? JS_NewString(ctx, s->raw_uri) : JS_NULL;
      break;
    }

    case PROP_BODY_PENDING: {
      ret = JS_NewInt32(ctx, s->body_pending);
      break;
    }

    case PROP_REDIRECTED_TO_GET: {
      ret = JS_NewBool(ctx, s->redirected_to_get);
      break;
    }

    case PROP_BUFFERED_AMOUNT: {
      ret = JS_NewInt64(ctx, (int64_t)s->write_buffered);
      break;
    }

    case PROP_PROTOCOL: {
      ret = s->proto ? JS_NewString(ctx, s->proto) : JS_NULL;
      break;
    }

    case PROP_VHOST: {
      struct lws_vhost* vho;

      if((vho = lws_get_vhost(s->wsi)))
        ret = lws_vhost_object(ctx, vho);

      break;
    }

    case PROP_TAG: {
      const char* tag;

      if((tag = lws_wsi_tag(s->wsi)))
        ret = JS_NewString(ctx, tag);

      break;
    }

    case PROP_TLS: {
      ret = JS_NewBool(ctx, lws_is_ssl(s->wsi));
      break;
    }

    case PROP_PEER: {
      /* an h2 stream has no fd, its peer is the one of the connection */
      lws_sockfd_type fd = lws_get_socket_fd(lws_get_network_wsi(s->wsi));

      if(fd == -1) {
        ret = JS_NULL;
        break;
      }

      ret = lwsjs_sockaddr46_new(ctx);
      lws_sockaddr46* sa = lwsjs_sockaddr46_data(ctx, ret);
      socklen_t len = sizeof(*sa);

      if(getpeername(fd, (struct sockaddr*)sa, &len) == -1) {
        JS_FreeValue(ctx, ret);
        /* a listening or not yet connected socket has no peer, nor has one that is
           no socket (a pipe, or its descriptor reused) */
        if(errno == EBADF || errno == ENOTCONN || errno == ENOTSOCK)
          ret = JS_NULL;
        else
          ret = JS_ThrowInternalError(ctx, "getpeername(%d) returned -1: %s", (int)fd, strerror(errno));
      }

      break;
    }

    case PROP_LOCAL: {
      lws_sockfd_type fd = lws_get_socket_fd(lws_get_network_wsi(s->wsi));

      if(fd == -1) {
        ret = JS_NULL;
        break;
      }

      ret = lwsjs_sockaddr46_new(ctx);
      lws_sockaddr46* sa = lwsjs_sockaddr46_data(ctx, ret);
      socklen_t len = sizeof(*sa);

      if(getsockname(fd, (struct sockaddr*)sa, &len) == -1) {
        JS_FreeValue(ctx, ret);
        if(errno == EBADF)
          ret = JS_NULL;
        else
          ret = JS_ThrowInternalError(ctx, "getsockname(%d) returned -1: %s", (int)fd, strerror(errno));
      }

      break;
    }

    case PROP_UDP: {
      const struct lws_udp* udp;

      if(lws_wsi_is_udp(s->wsi) && (udp = lws_get_udp(s->wsi))) {
        ret = JS_NewObjectProto(ctx, JS_NULL);

        JS_SetPropertyStr(ctx, ret, "peer", lwsjs_sockaddr46_wrap(ctx, udp->sa46));
        JS_SetPropertyStr(ctx, ret, "pending", lwsjs_sockaddr46_wrap(ctx, udp->sa46_pending));
        JS_SetPropertyStr(ctx, ret, "connected", JS_NewBool(ctx, udp->connected));
      } else {
        ret = JS_NULL;
      }

      break;
    }

#ifdef LWS_WITH_CONMON
    case PROP_CONMON: {
      /* Only meaningful for a client connection made with `conmon: true`
         (tls_connect_info_fromobj(), lws-tls.c, sets LCCSCF_CONMON) - lws
         only actually collects this data when that flag was set. Taken
         (not just read) here: lws_conmon_wsi_take() hands over ownership
         of the dns_results_copy allocation, which lws_conmon_release()
         then frees once we're done reading it a few lines down - the
         whole take+read+release happens synchronously in this one getter
         call, so there's no lifetime to manage past it. */
      struct lws_conmon conmon;

      lws_conmon_wsi_take(s->wsi, &conmon);

      ret = JS_NewObjectProto(ctx, JS_NULL);

      JS_SetPropertyStr(ctx, ret, "peer", lwsjs_sockaddr46_wrap(ctx, conmon.peer46));
      JS_SetPropertyStr(ctx, ret, "dnsUs", JS_NewUint32(ctx, conmon.ciu_dns));
      JS_SetPropertyStr(ctx, ret, "connectUs", JS_NewUint32(ctx, conmon.ciu_sockconn));
      JS_SetPropertyStr(ctx, ret, "tlsUs", JS_NewUint32(ctx, conmon.ciu_tls));
      JS_SetPropertyStr(ctx, ret, "firstByteUs", JS_NewUint32(ctx, conmon.ciu_txn_resp));
      JS_SetPropertyStr(ctx, ret, "dnsDisposition", JS_NewInt32(ctx, conmon.dns_disposition));

      if(conmon.pcol == LWSCONMON_PCOL_HTTP)
        JS_SetPropertyStr(ctx, ret, "httpResponse", JS_NewInt32(ctx, conmon.protocol_specific.http.response));

      lws_conmon_release(&conmon);
      break;
    }
#endif

    case PROP_CONTEXT: {
      struct lws_context* lws;

      if((lws = lws_get_context(s->wsi)))
        ret = ptr_obj(ctx, lws_context_user(lws));

      break;
    }

    case PROP_PEER_WRITE_ALLOWANCE: {
      /* a queued, pipelined client wsi has no role yet, and
         lws_get_peer_write_allowance() dereferences wsi->role_ops */
      ret = JS_NewInt32(ctx, s->wsi->role_ops ? lws_get_peer_write_allowance(s->wsi) : -1);
      break;
    }

    case PROP_PARENT: {
      struct lws* wsi = lws_get_parent(s->wsi);

      if(wsi)
        ret = wsi == s->wsi ? JS_DupValue(ctx, this_val) : lwsjs_socket_get_or_create(ctx, wsi);

      break;
    }

    case PROP_CHILD: {
      struct lws* wsi = lws_get_child(s->wsi);

      if(wsi)
        ret = wsi == s->wsi ? JS_DupValue(ctx, this_val) : lwsjs_socket_get_or_create(ctx, wsi);

      break;
    }

    case PROP_NETWORK: {
      struct lws* wsi = lws_get_network_wsi(s->wsi);

      if(wsi)
        ret = wsi == s->wsi ? JS_DupValue(ctx, this_val) : lwsjs_socket_get_or_create(ctx, wsi);

      break;
    }

    case PROP_EXTENSIONS: {
      LWSContext* lws;

      if((lws = lwsjs_wsi_context(s->wsi)) && lws->info.extensions) {
        ret = JS_NewArray(ctx);

        for(int i = 0; lws->info.extensions[i].name; i++)
          JS_SetPropertyUint32(ctx, ret, i, JS_NewString(ctx, lws->info.extensions[i].name));
      }

      break;
    }

    case PROP_HTTP_IDLE: {
      /* lws defers a completion while part of the answer or of the request body is left,
         only these two states follow a completed one */
      ret = JS_NewBool(ctx, s->http_idle && s->wsi && !socket_write_pending(s) && (lwsi_state(s->wsi) == LRS_HEADERS || lwsi_state(s->wsi) == LRS_TXN_COMPLETED));
      break;
    }

    case PROP_H2: {
      if(s->wsi)
        ret = JS_NewBool(ctx, lws_wsi_is_h2(s->wsi));

      break;
    }

    /* a request body of unknown length is coming: an h2 stream that did not end with its headers. lws gives
       one that did a length of 0 */
    case PROP_UNFRAMED_BODY: {
      if(s->wsi)
        ret = JS_NewBool(ctx, s->wsi->mux_substream && !s->wsi->http.content_length_given);

      break;
    }

#ifdef HAVE_LWS_TXN_QUEUE_INTROSPECTION
    case PROP_PIPELINE_LEADER: {
      struct lws* wsi = s->wsi ? lws_get_txn_queue_leader(s->wsi) : NULL;

      if(wsi)
        ret = lwsjs_socket_get_or_create(ctx, wsi);

      break;
    }

    case PROP_IS_PIPELINE_LEADER: {
      if(s->wsi)
        ret = JS_NewBool(ctx, lws_wsi_is_txn_queue_leader(s->wsi));

      break;
    }

    case PROP_PIPELINE_QUEUE_DEPTH: {
      if(s->wsi)
        ret = JS_NewInt32(ctx, lws_get_txn_queue_depth(s->wsi));

      break;
    }
#endif /* HAVE_LWS_TXN_QUEUE_INTROSPECTION */

    case PROP_SEND_PIPE_CHOKED: {
      ret = JS_NewBool(ctx, lws_send_pipe_choked(s->wsi));
      break;
    }

    case PROP_TLS_SESSION_REUSED: {
      ret = JS_NewBool(ctx, lws_tls_session_is_reused(s->wsi));
      break;
    }

    case PROP_TCP_INFO: {
      /* kernel counters, undefined where there are none (doc/DESIGN.md
         "Socket metering") */
      struct lwsjs_tcpinfo ti;
      lws_sockfd_type fd = s->wsi ? lws_get_socket_fd(s->wsi) : -1;

      if(fd == -1 || lwsjs_tcpinfo((int)fd, &ti) == -1)
        break;

      ret = JS_NewObject(ctx);

      JS_SetPropertyStr(ctx, ret, "state", JS_NewString(ctx, ti.state));
      JS_SetPropertyStr(ctx, ret, "bytesSent", JS_NewFloat64(ctx, (double)ti.bytes_sent));
      JS_SetPropertyStr(ctx, ret, "bytesReceived", JS_NewFloat64(ctx, (double)ti.bytes_received));
      JS_SetPropertyStr(ctx, ret, "rtt", JS_NewFloat64(ctx, ti.rtt_ms));
      JS_SetPropertyStr(ctx, ret, "bufferedAmount", JS_NewInt64(ctx, (int64_t)s->write_buffered));
      break;
    }

    case PROP_PEER_CERTIFICATE: {
      uint8_t buf[WSI_CERT_INFO_BUF_SIZE];
      union lws_tls_cert_info_results* r = (union lws_tls_cert_info_results*)buf;

      if(!lws_is_ssl(s->wsi) || !wsi_cert_info(s->wsi, LWS_TLS_CERT_INFO_VERIFIED, buf)) {
        ret = JS_NULL;
        break;
      }

      ret = JS_NewObjectProto(ctx, JS_NULL);

      JS_SetPropertyStr(ctx, ret, "verified", JS_NewBool(ctx, r->verified));
      JS_SetPropertyStr(ctx, ret, "subjectCN", wsi_cert_info_string(s->wsi, ctx, LWS_TLS_CERT_INFO_COMMON_NAME));
      JS_SetPropertyStr(ctx, ret, "issuerCN", wsi_cert_info_string(s->wsi, ctx, LWS_TLS_CERT_INFO_ISSUER_NAME));
      JS_SetPropertyStr(ctx, ret, "validFrom", wsi_cert_info_date(s->wsi, ctx, LWS_TLS_CERT_INFO_VALIDITY_FROM));
      JS_SetPropertyStr(ctx, ret, "validTo", wsi_cert_info_date(s->wsi, ctx, LWS_TLS_CERT_INFO_VALIDITY_TO));

      break;
    }

    case PROP_DISPATCHING: {
      ret = JS_NewBool(ctx, s->dispatching);
      break;
    }

    case PROP_DISPATCH_REASON: {
      ret = JS_NewInt32(ctx, s->dispatch_reason);
      break;
    }
  }

  return ret;
}

static void
lwsjs_socket_finalizer(JSRuntime* rt, JSValue val) {
  LWSSocket* s;

  if((s = lwsjs_socket_data(val)))
    socket_free(s, rt);
}

enum {
  SOCKOPT_BROADCAST = 0,
  SOCKOPT_TTL,
  SOCKOPT_MULTICAST_TTL,
  SOCKOPT_MULTICAST_LOOPBACK,
  SOCKOPT_MULTICAST_INTERFACE,
  SOCKOPT_ADD_MEMBERSHIP,
  SOCKOPT_DROP_MEMBERSHIP,
  SOCKOPT_ADD_SOURCE_MEMBERSHIP,
  SOCKOPT_DROP_SOURCE_MEMBERSHIP,
};

static const char* const socket_option_names[] = {
    "broadcast",
    "ttl",
    "multicastTTL",
    "multicastLoopback",
    "multicastInterface",
    "addMembership",
    "dropMembership",
    "addSourceSpecificMembership",
    "dropSourceSpecificMembership",
};

/* the interface of an IPv6 membership: a name, with or without '%' in front,
   0 (any) without one */
static int
ipv6_interface(const char* iface, unsigned* index) {
  const char* percent;

  *index = 0;

  if(!iface || !*iface)
    return 0;

  if((percent = strchr(iface, '%')))
    iface = percent + 1;

  if((*index = if_nametoindex(iface)))
    return 0;

  errno = ENODEV;
  return -1;
}

/* joins or leaves (join) the multicast group for datagrams of one source,
   iface as for the plain membership */
static int
source_membership(int fd, BOOL join, const char* source, const char* group, const char* iface) {
#if defined(IP_ADD_SOURCE_MEMBERSHIP) && defined(MCAST_JOIN_SOURCE_GROUP)
  struct ip_mreq_source mreq = {0};

  if(inet_pton(AF_INET, group, &mreq.imr_multiaddr) == 1) {
    if(inet_pton(AF_INET, source, &mreq.imr_sourceaddr) != 1 || (iface && *iface && inet_pton(AF_INET, iface, &mreq.imr_interface) != 1)) {
      errno = EINVAL;
      return -1;
    }

    return setsockopt(fd, IPPROTO_IP, join ? IP_ADD_SOURCE_MEMBERSHIP : IP_DROP_SOURCE_MEMBERSHIP, (const void*)&mreq, sizeof(mreq));
  }

  struct group_source_req req = {0};
  struct sockaddr_in6 *g = (struct sockaddr_in6*)&req.gsr_group, *s = (struct sockaddr_in6*)&req.gsr_source;
  unsigned index;

  if(inet_pton(AF_INET6, group, &g->sin6_addr) != 1 || inet_pton(AF_INET6, source, &s->sin6_addr) != 1) {
    errno = EINVAL;
    return -1;
  }

  if(ipv6_interface(iface, &index))
    return -1;

  g->sin6_family = s->sin6_family = AF_INET6;
  req.gsr_interface = index;

  return setsockopt(fd, IPPROTO_IPV6, join ? MCAST_JOIN_SOURCE_GROUP : MCAST_LEAVE_SOURCE_GROUP, (const void*)&req, sizeof(req));
#else
  errno = ENOSYS;
  return -1;
#endif
}

/* one option on fd of the given address family, -1 and errno on failure.
   value is the number or flag, addr and iface the strings of the multicast
   options. */
static int
socket_set_option(int fd, int family, int option, int value, const char* addr, const char* iface) {
  BOOL v6 = family == AF_INET6;

  switch(option) {
    case SOCKOPT_BROADCAST: return setsockopt(fd, SOL_SOCKET, SO_BROADCAST, (const void*)&value, sizeof(value));

    case SOCKOPT_TTL: return setsockopt(fd, v6 ? IPPROTO_IPV6 : IPPROTO_IP, v6 ? IPV6_UNICAST_HOPS : IP_TTL, (const void*)&value, sizeof(value));

    case SOCKOPT_MULTICAST_TTL: return setsockopt(fd, v6 ? IPPROTO_IPV6 : IPPROTO_IP, v6 ? IPV6_MULTICAST_HOPS : IP_MULTICAST_TTL, (const void*)&value, sizeof(value));

    case SOCKOPT_MULTICAST_LOOPBACK: return setsockopt(fd, v6 ? IPPROTO_IPV6 : IPPROTO_IP, v6 ? IPV6_MULTICAST_LOOP : IP_MULTICAST_LOOP, (const void*)&value, sizeof(value));

    case SOCKOPT_MULTICAST_INTERFACE: {
      struct in_addr in;
      unsigned index;

      if(inet_pton(AF_INET, addr, &in) == 1)
        return setsockopt(fd, IPPROTO_IP, IP_MULTICAST_IF, (const void*)&in, sizeof(in));

      if(!v6) {
        errno = EINVAL;
        return -1;
      }

      if(ipv6_interface(addr, &index))
        return -1;

      return setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, (const void*)&index, sizeof(index));
    }

    case SOCKOPT_ADD_MEMBERSHIP:
    case SOCKOPT_DROP_MEMBERSHIP: {
      struct ip_mreq mreq = {0};
      struct ipv6_mreq mreq6 = {0};

      /* the group's family decides, an IPv6 socket takes IPv4 groups too */
      if(inet_pton(AF_INET, addr, &mreq.imr_multiaddr) == 1) {
        if(iface && *iface && inet_pton(AF_INET, iface, &mreq.imr_interface) != 1) {
          errno = EINVAL;
          return -1;
        }

        return setsockopt(fd, IPPROTO_IP, option == SOCKOPT_ADD_MEMBERSHIP ? IP_ADD_MEMBERSHIP : IP_DROP_MEMBERSHIP, (const void*)&mreq, sizeof(mreq));
      }

      if(inet_pton(AF_INET6, addr, &mreq6.ipv6mr_multiaddr) != 1) {
        errno = EINVAL;
        return -1;
      }

      unsigned index;

      if(ipv6_interface(iface, &index))
        return -1;

      mreq6.ipv6mr_interface = index;
      return setsockopt(fd, IPPROTO_IPV6, option == SOCKOPT_ADD_MEMBERSHIP ? IPV6_JOIN_GROUP : IPV6_LEAVE_GROUP, (const void*)&mreq6, sizeof(mreq6));
    }
  }

  errno = EINVAL;
  return -1;
}

/* wsi.setSocketOption(name, value [, interface]), for source membership
   (name, source, group [, interface]) */
static JSValue
lwsjs_socket_set_option(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[]) {
  LWSSocket* s;
  struct sockaddr_storage local;
  socklen_t len = sizeof(local);
  const char *name, *addr = 0, *group = 0, *iface = 0;
  int option = -1, value = 0, fd, ret = -1;

  if(!(s = lwsjs_socket_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->wsi)
    return JS_ThrowInternalError(ctx, "socket is closed");

  if(!(name = JS_ToCString(ctx, argv[0])))
    return JS_EXCEPTION;

  for(size_t i = 0; i < countof(socket_option_names); i++)
    if(!strcmp(name, socket_option_names[i]))
      option = i;

  JS_FreeCString(ctx, name);

  if(option == -1)
    return JS_ThrowRangeError(ctx, "setSocketOption: unknown option");

  if(option >= SOCKOPT_MULTICAST_INTERFACE) {
    BOOL with_source = option >= SOCKOPT_ADD_SOURCE_MEMBERSHIP;
    int i = with_source ? 3 : 2;

    if(argc < (with_source ? 3 : 2))
      return JS_ThrowTypeError(ctx, "setSocketOption(%s): missing argument", socket_option_names[option]);

    if(!(addr = JS_ToCString(ctx, argv[1])))
      return JS_EXCEPTION;

    if(with_source && !(group = JS_ToCString(ctx, argv[2]))) {
      JS_FreeCString(ctx, addr);
      return JS_EXCEPTION;
    }

    if(argc > i && !is_nullish(argv[i]) && !(iface = JS_ToCString(ctx, argv[i]))) {
      JS_FreeCString(ctx, addr);
      if(group)
        JS_FreeCString(ctx, group);
      return JS_EXCEPTION;
    }
  } else if(option == SOCKOPT_BROADCAST || option == SOCKOPT_MULTICAST_LOOPBACK) {
    value = JS_ToBool(ctx, argv[1]);
  } else if(JS_ToInt32(ctx, &value, argv[1])) {
    return JS_EXCEPTION;
  }

  fd = lws_get_socket_fd(s->wsi);

  if(!getsockname(fd, (struct sockaddr*)&local, &len))
    ret = group ? source_membership(fd, option == SOCKOPT_ADD_SOURCE_MEMBERSHIP, addr, group, iface) : socket_set_option(fd, local.ss_family, option, value, addr, iface);

  int err = errno;

  if(addr)
    JS_FreeCString(ctx, addr);
  if(group)
    JS_FreeCString(ctx, group);
  if(iface)
    JS_FreeCString(ctx, iface);

  if(ret)
    return JS_ThrowInternalError(ctx, "setSocketOption(%s): %s", socket_option_names[option], strerror(err));

  return JS_UNDEFINED;
}

static const JSClassDef lws_socket_class = {
    "LWSSocket",
    .finalizer = lwsjs_socket_finalizer,
};

static const JSCFunctionListEntry lws_socket_proto_funcs[] = {
    JS_CFUNC_DEF("wantWrite", 0, lwsjs_socket_want_write),
    JS_CFUNC_DEF("write", 1, lwsjs_socket_write),
    JS_ALIAS_DEF("send", "write"),
    JS_CFUNC_DEF("respond", 1, lwsjs_socket_respond),
    JS_CFUNC_DEF("transactionCompleted", 0, lwsjs_socket_transaction_completed),
    JS_CFUNC_DEF("longPollRxOnly", 0, lwsjs_socket_long_poll_rxonly),
    JS_CFUNC_DEF("close", 0, lwsjs_socket_close),
    JS_CFUNC_DEF("httpClientRead", 1, lwsjs_socket_http_client_read),
    JS_CFUNC_DEF("addHeader", 4, lwsjs_socket_add_header),
    JS_CFUNC_DEF("clientHttpMultipart", 4, lwsjs_socket_client_http_multipart),
    JS_CFUNC_DEF("setTimeout", 1, lwsjs_socket_set_timeout),
    JS_CFUNC_DEF("setSocketOption", 2, lwsjs_socket_set_option),
    JS_CGETSET_MAGIC_FLAGS_DEF("id", lwsjs_socket_get, 0, PROP_ID, 0),
    JS_CGETSET_MAGIC_FLAGS_DEF("tag", lwsjs_socket_get, 0, PROP_TAG, JS_PROP_CONFIGURABLE),
    JS_CGETSET_MAGIC_DEF("vhost", lwsjs_socket_get, 0, PROP_VHOST),
    JS_CGETSET_MAGIC_DEF("headers", lwsjs_socket_get, 0, PROP_HEADERS),
    JS_CGETSET_MAGIC_DEF("tls", lwsjs_socket_get, 0, PROP_TLS),
    JS_CGETSET_MAGIC_DEF("peer", lwsjs_socket_get, 0, PROP_PEER),
    JS_CGETSET_MAGIC_DEF("local", lwsjs_socket_get, 0, PROP_LOCAL),
    JS_CGETSET_MAGIC_DEF("udp", lwsjs_socket_get, 0, PROP_UDP),
    JS_CGETSET_MAGIC_FLAGS_DEF("fd", lwsjs_socket_get, 0, PROP_FD, JS_PROP_ENUMERABLE),
    JS_CGETSET_MAGIC_DEF("parent", lwsjs_socket_get, 0, PROP_PARENT),
    JS_CGETSET_MAGIC_DEF("child", lwsjs_socket_get, 0, PROP_CHILD),
    JS_CGETSET_MAGIC_DEF("network", lwsjs_socket_get, 0, PROP_NETWORK),
    JS_CGETSET_MAGIC_DEF("context", lwsjs_socket_get, 0, PROP_CONTEXT),
    JS_CGETSET_MAGIC_DEF("peerWriteAllowance", lwsjs_socket_get, 0, PROP_PEER_WRITE_ALLOWANCE),
    JS_CGETSET_MAGIC_DEF("protocol", lwsjs_socket_get, 0, PROP_PROTOCOL),
    JS_CGETSET_MAGIC_DEF("method", lwsjs_socket_get, 0, PROP_METHOD),
    JS_CGETSET_MAGIC_DEF("reasonPhrase", lwsjs_socket_get, 0, PROP_REASON_PHRASE),
    JS_CGETSET_MAGIC_DEF("uri", lwsjs_socket_get, 0, PROP_URI),
    JS_CGETSET_MAGIC_DEF("rawUri", lwsjs_socket_get, 0, PROP_RAW_URI),
    JS_CGETSET_MAGIC_DEF("client", lwsjs_socket_get, 0, PROP_CLIENT),
    JS_CGETSET_MAGIC_DEF("response", lwsjs_socket_get, 0, PROP_RESPONSE_CODE),
    JS_CGETSET_MAGIC_DEF("bodyPending", lwsjs_socket_get, lwsjs_socket_set, PROP_BODY_PENDING),
    JS_CGETSET_MAGIC_DEF("dispatching", lwsjs_socket_get, 0, PROP_DISPATCHING),
    JS_CGETSET_MAGIC_DEF("dispatchReason", lwsjs_socket_get, 0, PROP_DISPATCH_REASON),
    JS_CGETSET_MAGIC_DEF("redirectedToGet", lwsjs_socket_get, 0, PROP_REDIRECTED_TO_GET),
    JS_CGETSET_MAGIC_DEF("extensions", lwsjs_socket_get, 0, PROP_EXTENSIONS),
    JS_CGETSET_MAGIC_DEF("h2", lwsjs_socket_get, 0, PROP_H2),
    JS_CGETSET_MAGIC_DEF("unframedBody", lwsjs_socket_get, 0, PROP_UNFRAMED_BODY),
    JS_CGETSET_MAGIC_DEF("httpIdle", lwsjs_socket_get, 0, PROP_HTTP_IDLE),
    JS_CGETSET_MAGIC_DEF("bufferedAmount", lwsjs_socket_get, 0, PROP_BUFFERED_AMOUNT),
    JS_CGETSET_MAGIC_DEF("pipelineLeader", lwsjs_socket_get, 0, PROP_PIPELINE_LEADER),
    JS_CGETSET_MAGIC_DEF("isPipelineLeader", lwsjs_socket_get, 0, PROP_IS_PIPELINE_LEADER),
    JS_CGETSET_MAGIC_DEF("pipelineQueueDepth", lwsjs_socket_get, 0, PROP_PIPELINE_QUEUE_DEPTH),
    JS_CGETSET_MAGIC_DEF("sendPipeChoked", lwsjs_socket_get, 0, PROP_SEND_PIPE_CHOKED),
    JS_CGETSET_MAGIC_DEF("tlsSessionReused", lwsjs_socket_get, 0, PROP_TLS_SESSION_REUSED),
    JS_CGETSET_MAGIC_DEF("peerCertificate", lwsjs_socket_get, 0, PROP_PEER_CERTIFICATE),
    JS_CGETSET_MAGIC_DEF("tcpInfo", lwsjs_socket_get, 0, PROP_TCP_INFO),
#ifdef LWS_WITH_CONMON
    JS_CGETSET_MAGIC_DEF("conmon", lwsjs_socket_get, 0, PROP_CONMON),
#endif
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "LWSSocket", JS_PROP_CONFIGURABLE),
};

static const JSCFunctionListEntry lws_socket_static_funcs[] = {
    JS_CFUNC_MAGIC_DEF("list", 0, lwsjs_socket_functions, FUNCTION_LIST),
    JS_CFUNC_MAGIC_DEF("get", 1, lwsjs_socket_functions, FUNCTION_GET),
};

int
lwsjs_socket_init(JSContext* ctx, JSModuleDef* m) {
  JS_NewClassID(JS_GetRuntime(ctx), &lwsjs_socket_class_id);
  JS_NewClass(JS_GetRuntime(ctx), lwsjs_socket_class_id, &lws_socket_class);
  /* the prototype lives in the runtime (class proto), not in a static, so
     that a second JSRuntime (an os.Worker) loading lws.so cannot replace it */
  JSValue proto = JS_NewObjectProto(ctx, JS_NULL);
  JS_SetPropertyFunctionList(ctx, proto, lws_socket_proto_funcs, countof(lws_socket_proto_funcs));

  JSValue ctor = JS_NewObjectProto(ctx, JS_NULL);
  JS_SetPropertyFunctionList(ctx, ctor, lws_socket_static_funcs, countof(lws_socket_static_funcs));
  JS_SetConstructor(ctx, ctor, proto);
  JS_SetClassProto(ctx, lwsjs_socket_class_id, proto);

  if(m)
    JS_SetModuleExport(ctx, m, "LWSSocket", ctor);
  else
    JS_FreeValue(ctx, ctor);

  return 0;
}
