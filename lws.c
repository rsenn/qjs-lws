#include "libwebsockets.h"
#include "lws-socket.h"
#include "lws-context.h"
#include "lws-sockaddr46.h"
#include "lws-vhost.h"
#include "lws-tls.h"
#include "lws-crypto.h"
#include "lws-protocol.h"
#include "lws-runtime.h"
#include "lws-buffer.h"
#include "lws.h"
#include "js-utils.h"
#include "quickjs.h"
#include <errno.h>
#include <quickjs-libc.h>

#ifndef _WIN32
#include <termios.h>
#include <sys/ioctl.h>

/* patches/0011: no such option in a stock libwebsockets */
#ifndef LWS_SERVER_OPTION_WS_ANY_SUBPROTOCOL
#define LWS_SERVER_OPTION_WS_ANY_SUBPROTOCOL 0
#endif
#endif

static void lwsjs_callback_log(int, const char*);

static const char* const lwsjs_log_levels[] = {
    "ERR",
    "WARN",
    "NOTICE",
    "INFO",
    "DEBUG",
    "PARSER",
    "HEADER",
    "EXT",
    "CLIENT",
    "LATENCY",
    "USER",
    "THREAD",
};

static const char* const lwsjs_log_colours[] = {
    "\033[48;5;88m",  /* LLL_ERR */
    "\033[48;5;166m", /* LLL_WARN */
    "\033[48;5;208m", /* LLL_NOTICE */
    "\033[48;5;214m", /* LLL_INFO */
    "\033[48;5;220m", /* LLL_DEBUG */
    "\033[48;5;226m", /* LLL_PARSER */
    "\033[48;5;154m", /* LLL_HEADER */
    "\033[48;5;40m",  /* LLL_EXT */
    "\033[48;5;36m",  /* LLL_CLIENT */
    "\033[48;5;74m",  /* LLL_LATENCY */
    "\033[48;5;69m",  /* LLL_USER */
    "\033[48;5;135m", /* LLL_THREAD */
};

size_t
lwsjs_camelize(char* dst, size_t dlen, const char* src) {
  size_t i, j;

  for(i = 0, j = 0; src[i] && j + 1 < dlen; ++i, ++j) {
    if(src[i] == '_') {
      ++i;
      dst[j] = toupper(src[i]);
      continue;
    }

    dst[j] = tolower(src[i]);
  }

  dst[j] = '\0';
  return j;
}

size_t
lwsjs_decamelize(char* dst, size_t dlen, const char* src) {
  size_t i, j;
  const uint8_t* x=(const uint8_t*)src;

  for(i = 0, j = 0; src[i] && j + 1 < dlen; ++i, ++j) {
    if(i > 0 && islower((int)x[i - 1]) && isupper((int)x[i]))
      dst[j++] = '_';

    dst[j] = toupper((int)x[i]);
  }

  dst[j] = '\0';
  return j;
}

/* Base-10 unsigned long -> decimal string, writing at most outsz-1 digits
   plus a NUL terminator into `out` (truncating the least-significant
   digits first if outsz is too small - same truncate-early contract as
   lwsjs_camelize()/lwsjs_decamelize() above). Returns the number of
   digit characters written (excluding the NUL). */
size_t
lwsjs_utoa(char* out, size_t outsz, unsigned long value) {
  char tmp[3 * sizeof(unsigned long)]; /* worst case: ~2.41 decimal digits per byte, rounded up */
  size_t i = 0, j;

  if(outsz == 0)
    return 0;

  do {
    tmp[i++] = '0' + (value % 10);
    value /= 10;
  } while(value && i < sizeof(tmp));

  if(i >= outsz)
    i = outsz - 1;

  for(j = 0; j < i; ++j)
    out[j] = tmp[i - 1 - j];

  out[j] = '\0';
  return j;
}

/* WHATWG Encoding Standard's UTF-8 decoder (non-fatal mode): replaces
   every malformed byte or byte sequence with U+FFFD instead of
   rejecting the input, byte-range boundaries (including the 0xE0/0xED/
   0xF0/0xF4 lead-byte special cases that rule out overlong encodings,
   surrogate halves, and code points past U+10FFFF) taken directly from
   the spec's decoder algorithm. Used by toString()'s noThrow mode. */
static JSValue
lossy_utf8_decode(JSContext* ctx, const uint8_t* p, size_t n) {
  uint8_t* out;
  size_t out_len = 0, i = 0, seen = 0, needed = 0;
  uint32_t cp = 0;
  uint8_t lower = 0x80, upper = 0xbf;
  JSValue ret;

  if(n == 0)
    return JS_NewStringLen(ctx, "", 0);

  if(!(out = js_malloc(ctx, n * UTF8_CHAR_LEN_MAX)))
    return JS_EXCEPTION;

  while(i < n) {
    uint8_t b = p[i];

    if(!needed) {
      if(b < 0x80) {
        out_len += unicode_to_utf8(out + out_len, b);
        ++i;
        continue;
      }

      if(b >= 0xc2 && b <= 0xdf) {
        needed = 1;
        cp = b & 0x1f;
      } else if(b >= 0xe0 && b <= 0xef) {
        if(b == 0xe0)
          lower = 0xa0;
        else if(b == 0xed)
          upper = 0x9f;
        needed = 2;
        cp = b & 0x0f;
      } else if(b >= 0xf0 && b <= 0xf4) {
        if(b == 0xf0)
          lower = 0x90;
        else if(b == 0xf4)
          upper = 0x8f;
        needed = 3;
        cp = b & 0x07;
      } else {
        /* not a valid lead byte: consume it, emit U+FFFD */
        out_len += unicode_to_utf8(out + out_len, 0xfffd);
        ++i;
        continue;
      }

      seen = 0;
      ++i;
      continue;
    }

    if(b < lower || b > upper) {
      /* bad continuation byte: discard the sequence-so-far as a single
         U+FFFD, but don't consume this byte - it's reprocessed as a
         fresh potential lead byte on the next iteration. */
      out_len += unicode_to_utf8(out + out_len, 0xfffd);
      needed = seen = cp = 0;
      lower = 0x80;
      upper = 0xbf;
      continue;
    }

    lower = 0x80;
    upper = 0xbf;
    cp = (cp << 6) | (b & 0x3f);
    ++seen;
    ++i;

    if(seen == needed) {
      out_len += unicode_to_utf8(out + out_len, cp);
      needed = seen = cp = 0;
    }
  }

  if(needed)
    /* truncated multi-byte sequence at end of input */
    out_len += unicode_to_utf8(out + out_len, 0xfffd);

  ret = JS_NewStringLen(ctx, (const char*)out, out_len);
  js_free(ctx, out);
  return ret;
}

enum {
  FUNCTION_GET_LOG_LEVEL_NAME = 0,
  FUNCTION_GET_LOG_LEVEL_COLOUR,
  FUNCTION_GET_CALLBACK_NAME,
  FUNCTION_GET_CALLBACK_NUMBER,
  FUNCTION_GET_TOKEN_NAME,
  FUNCTION_LOG,
  FUNCTION_PARSE_URI,
  FUNCTION_VISIBLE,
  FUNCTION_TO_STRING,
  FUNCTION_TO_POINTER,
  FUNCTION_BYTE_LENGTH,
  FUNCTION_TO_ARRAYBUFFER,
  FUNCTION_LOGLEVEL,
  FUNCTION_WRITE,
  FUNCTION_PARSE_MAC,
  FUNCTION_PARSE_NUMERIC_ADDRESS,
  FUNCTION_WRITE_NUMERIC_ADDRESS,
  FUNCTION_INTERFACE_TO_SA,
  FUNCTION_RUN_EVENT_LOOP,
};

static JSValue
lwsjs_functions(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  JSValue ret = JS_UNDEFINED;

  switch(magic) {
    case FUNCTION_GET_LOG_LEVEL_NAME: {
      size_t level = to_uint32(ctx, argv[0]);

      if(level >= 0 && level < countof(lwsjs_log_levels))
        ret = JS_NewString(ctx, lwsjs_log_levels[level]);

      break;
    }

    case FUNCTION_GET_LOG_LEVEL_COLOUR: {
      size_t level = to_uint32(ctx, argv[0]);

      if(level >= 0 && level < countof(lwsjs_log_colours))
        ret = JS_NewString(ctx, lwsjs_log_colours[level]);

      break;
    }

    case FUNCTION_GET_CALLBACK_NAME: {
      int32_t reason = to_int32(ctx, argv[0]);
      const char* name;

      if((name = lwsjs_callback_name(reason))) {
        char buf[strlen(name) + 1];
        lwsjs_camelize(buf, sizeof(buf), name);
        buf[0] = toupper(buf[0]);

        ret = JS_NewString(ctx, buf);
      }

      break;
    }

    case FUNCTION_GET_CALLBACK_NUMBER: {
      const char* name;

      if((name = JS_ToCString(ctx, argv[0]))) {
        ret = JS_NewInt32(ctx, lwsjs_callback_find(name));
        JS_FreeCString(ctx, name);
      }

      break;
    }

    case FUNCTION_GET_TOKEN_NAME: {
      enum lws_token_indexes ti = to_int32(ctx, argv[0]);

      if(ti >= WSI_TOKEN_GET_URI && ti < WSI_TOKEN_COUNT) {
        const char* str = (const char*)lws_token_to_string(ti);
        size_t i;

        if((str = (const char*)lws_token_to_string(ti))) {
          for(i = 0; str[i]; i++)
            if(str[i] == ' ' || str[i] == ':')
              break;

          ret = JS_NewStringLen(ctx, str, i);
        }
      }

      break;
    }

    case FUNCTION_LOG: {
      const char* msg = NULL;
      int32_t level = -1;
      LWSSocket* ls = NULL;
      LWSContext* lws = NULL;

      for(int i = 0; i < argc; ++i) {
        if(argc > 1 && level == -1 && JS_IsNumber(argv[i]))
          level = to_int32(ctx, argv[i]);
        else if(argc > 1 && ls == NULL && (ls = JS_GetOpaque(argv[i], lwsjs_socket_class_id)))
          continue;
        else if(argc > 1 && lws == NULL && (lws = JS_GetOpaque(argv[i], lwsjs_context_class_id)))
          continue;
        else if(msg == NULL && !(msg = JS_ToCString(ctx, argv[i])))
          return JS_ThrowTypeError(ctx, "argument %d must be string", i + 1);
      }

      if(level == -1)
        level = LLL_USER;

      if(msg) {
        lws_log_cx_t* cx = ls ? lwsl_wsi_get_cx(ls->wsi) : lws ? lwsl_context_get_cx(lws->ctx) : 0;

        if(lwsjs_runtime_owns_cx(cx)) {
          if(ls)
            _lws_log_cx(cx, lws_log_prepend_wsi, ls->wsi, level, NULL, "%s", msg);
          else
            _lws_log_cx(cx, lws_log_prepend_context, lws->ctx, level, NULL, "%s", msg);
        } else {
          /* no socket or context, or a closed one: the caller still says which
             runtime */
          LWSRuntime* lr = lwsjs_runtime_get(JS_GetRuntime(ctx));

          if(lr)
            _lws_log_cx(&lr->log_cx, NULL, NULL, level, NULL, "%s", msg);
        }

        JS_FreeCString(ctx, msg);
      }

      break;
    }

    case FUNCTION_PARSE_URI: {
      char* uri;

      if((uri = to_string(ctx, argv[0]))) {
#ifdef HAVE_LWS_PARSE_URI_CREATE
        lws_parse_uri_t* lpu;

        if((lpu = lws_parse_uri_create(uri))) {
          const char* scheme = lpu->scheme;
          const char* host = lpu->host;
          const char* path = lpu->path;
          int port = lpu->port;
#else
        const char *scheme, *host, *path;
        int port;

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
        int parse_r = lws_parse_uri(uri, &scheme, &host, &port, &path);
#pragma GCC diagnostic pop

        if(!parse_r) {
#endif
          ret = JS_NewObjectProto(ctx, JS_NULL);

          if(scheme && scheme[0])
            JS_SetPropertyStr(ctx, ret, "protocol", JS_NewString(ctx, scheme));

          if(host && host[0])
            JS_SetPropertyStr(ctx, ret, "host", JS_NewString(ctx, host));

          if(port)
            JS_SetPropertyStr(ctx, ret, "port", JS_NewInt32(ctx, port));

          if(path)
            JS_SetPropertyStr(ctx, ret, "path", JS_NewString(ctx, path));

          // if(lpu->unix_skt) JS_SetPropertyStr(ctx, ret, "unix", JS_TRUE);

#ifdef HAVE_LWS_PARSE_URI_CREATE
          lws_parse_uri_destroy(&lpu);
#endif
        }

        js_free(ctx, (char*)uri);
      }

      break;
    }

    case FUNCTION_VISIBLE: {
      int32_t level = to_int32(ctx, argv[0]);
      ret = JS_NewBool(ctx, lwsl_visible(level));
      break;
    }

    case FUNCTION_TO_STRING: {
      size_t n;
      uint8_t* p;
      int no_throw = FALSE, buf_argc = argc;

      /* trailing boolean argument selects WHATWG-style lossy decoding
         (replace invalid UTF-8 with U+FFFD) instead of throwing; not
         part of the buffer/offset/length arguments forwarded below. */
      if(argc > 0 && JS_IsBool(argv[argc - 1])) {
        no_throw = JS_ToBool(ctx, argv[argc - 1]);
        --buf_argc;
      }

      if((p = get_buffer(ctx, buf_argc, argv, &n))) {
        if(no_throw) {
          ret = lossy_utf8_decode(ctx, p, n);
        } else {
          const uint8_t *ptr = p, *end = p + n;

          while(ptr < end) {
            const uint8_t* next;

            if(unicode_from_utf8(ptr, end - ptr, &next) < 0) {
              size_t offset = ptr - p, shown = MIN((size_t)(end - ptr), 4), i;
              char bytes[3 * 4 + 1] = {0};

              for(i = 0; i < shown; i++)
                snprintf(bytes + i * 3, 4, "%02x ", ptr[i]);

              ret = JS_ThrowTypeError(ctx, "invalid UTF-8 at offset %d: %s", (int)offset, bytes);
              break;
            }

            ptr = next;
          }

          if(!JS_IsException(ret))
            ret = JS_NewStringLen(ctx, (const char*)p, n);
        }
      }

      break;
    }

    case FUNCTION_TO_POINTER: {
      uint8_t* p;

      if((p = get_buffer(ctx, argc, argv, NULL)))
        ret = js_new_pointer(ctx, p);
      else
        ret = JS_ThrowTypeError(ctx, "ArrayBuffer | TypedArray | DataView expected");

      break;
    }

    case FUNCTION_BYTE_LENGTH: {
      size_t n;
      const char* s = NULL;

      if(get_buffer(ctx, argc, argv, &n) || (s = JS_ToCStringLen(ctx, &n, argv[0])))
        ret = js_new_uint64(ctx, n);

      if(s)
        JS_FreeCString(ctx, s);

      break;
    }

    case FUNCTION_TO_ARRAYBUFFER: {
      size_t maxlen = SIZE_MAX, ofs = 0, len = 0, buflen;
      const char* s;
      uint8_t* ptr;
      int64_t i;
      JSValue buffer = argc > 0 && JS_IsObject(argv[0]) ? get_typedarray_buffer(ctx, argv[0], &ofs, &maxlen) : JS_UNDEFINED;

      if(argc > 1 && !js_to_pointer(ctx, &ptr, argv[0]) && !JS_ToInt64Ext(ctx, &i, argv[1])) {
        ret = js_arraybuffer_ref(ctx, argc > 2 ? argv[2] : JS_UNDEFINED, ptr, i);
      } else if(JS_IsString(argv[0]) && (s = JS_ToCStringLen(ctx, &maxlen, argv[0]))) {
        ofs = get_offset_length(ctx, argc - 1, argv + 1, maxlen, &len);

        ret = JS_NewArrayBufferCopy(ctx, (const uint8_t*)s + ofs, len);

        JS_FreeCString(ctx, s);
      } else if((ptr = JS_GetArrayBuffer(ctx, &buflen, buffer))) {
        ofs = MIN(buflen, ofs);
        ptr += ofs;

        maxlen = MIN((buflen - ofs), maxlen);

        ofs += get_offset_length(ctx, argc - 1, argv + 1, maxlen, &len);

        if(ofs == 0 && buflen == len)
          ret = JS_DupValue(ctx, buffer);
        else
          ret = js_arraybuffer_view(ctx, buffer, ofs, len);
      }

      JS_FreeValue(ctx, buffer);
      break;
    }

    case FUNCTION_LOGLEVEL: {
      if(argc > 0) {
        uint32_t level = to_uint32(ctx, argv[0]);

        if(lwsjs_runtime_set_log(ctx, argc > 1 ? argv[1] : JS_UNDEFINED))
          return JS_EXCEPTION;

        lwsjs_runtime_set_level(level);
        lws_set_log_level(level, &lwsjs_callback_log);
      } else {
        ret = JS_NewUint32(ctx, lwsjs_runtime_level());
      }

      break;
    }

    case FUNCTION_WRITE: {
      size_t len;
      uint8_t* buf;
      const char* str = 0;

      if(!(buf = get_buffer(ctx, 1, argv, &len)) && !(str = JS_ToCStringLen(ctx, &len, argv[0]))) {
        ret = JS_ThrowTypeError(ctx, "argument 1 must be ArrayBuffer or String");
        break;
      }

      if(str)
        buf = (uint8_t*)str;

      struct lwsjs_view legacy={0,0}, *view = 0;
      uint8_t* dst = 0;
      size_t dlen, n;

      if(argc < 2) {
        ret = JS_ThrowTypeError(ctx, "argument 2 must be struct lwsjs_view | TypedArray | DataView | ArrayBuffer");
      } else if(argc == 2) {
        /* destination is a struct lwsjs_view: p is advanced past what was written */
        if(!(view = lwsjs_view_data2(ctx, argv[1])))
          ret = JS_EXCEPTION;
      } else if((dst = get_buffer(ctx, 1, argv + 1, &dlen))) {
        /* (buf, offset): offset is a number or an array whose [0] is updated */
        int64_t ofs = to_int64free(ctx, JS_IsObject(argv[2]) ? JS_GetPropertyUint32(ctx, argv[2], 0) : JS_DupValue(ctx, argv[2]));

        view = &legacy;
        lwsjs_view_buf(view, dst, dlen);
        view->p += CLAMP(ofs, 0, (int64_t)dlen);
      } else {
        ret = JS_ThrowTypeError(ctx, "argument 2 must be TypedArray | DataView | ArrayBuffer");
      }

      if(JS_IsUndefined(ret)) {
        if(!view->p || view->end < view->p) {
          ret = JS_ThrowRangeError(ctx, "struct lwsjs_view has invalid range");
        } else {
          n = MIN(len, (size_t)(view->end - view->p));
          memcpy(view->p, buf, n);
          view->p += n;

          if(argc > 2 && JS_IsObject(argv[2]))
            JS_SetPropertyUint32(ctx, argv[2], 0, js_new_size(ctx, view->p - (uint8_t*)dst));

          ret = js_new_size(ctx, n);
        }
      }

      if(str)
        JS_FreeCString(ctx, str);

      break;
    }

    case FUNCTION_PARSE_MAC: {
      size_t n;
      uint8_t buf[6], *p = buf;

      if(argc > 1)
        if((p = get_buffer(ctx, argc - 1, argv + 1, &n)))
          if(n < 6)
            return JS_ThrowRangeError(ctx, "ArrayBuffer must be at least 6 bytes");

      const char* mac = JS_ToCString(ctx, argv[0]);
      int r = lws_parse_mac(mac, p);

      if(p == buf)
        ret = JS_NewArrayBufferCopy(ctx, buf, 6);
      else
        ret = JS_NewInt32(ctx, r);

      JS_FreeCString(ctx, mac);
      break;
    }

    case FUNCTION_PARSE_NUMERIC_ADDRESS: {
      size_t n;
      uint8_t buf[16], *p = buf;

      if(argc > 1)
        if((p = get_buffer(ctx, argc - 1, argv + 1, &n)))
          if(n < 16)
            return JS_ThrowRangeError(ctx, "ArrayBuffer must be at least 16 bytes");

      const char* addr = JS_ToCString(ctx, argv[0]);
      int r = lws_parse_numeric_address(addr, p, 16);

      if(p == buf)
        ret = JS_NewArrayBufferCopy(ctx, buf, r);
      else
        ret = JS_NewInt32(ctx, r);

      JS_FreeCString(ctx, addr);
      break;
    }

    case FUNCTION_WRITE_NUMERIC_ADDRESS: {
      size_t len;
      char out[64];
      uint8_t *in;

      if((in = get_buffer(ctx, argc, argv, &len))) {
        if(argc > 1 && JS_IsNumber(argv[1])) {
          len = to_uint32(ctx, argv[1]);

          argc--;
          argv++;
        }
      }

      int r = lws_write_numeric_address(in, len, out, sizeof(out));

      ret = JS_NewStringLen(ctx, out, r);
      break;
    }

    case FUNCTION_INTERFACE_TO_SA: {
      const int ipv6 = to_int32(ctx, argv[0]);
      const size_t size = ipv6 ? sizeof(struct sockaddr_in6) : sizeof(struct sockaddr_in);
      size_t n;
      uint8_t buf[size], *p = buf;

      if(argc > 2)
        if((p = get_buffer(ctx, argc - 2, argv + 2, &n)))
          if(n < size)
            return JS_ThrowRangeError(ctx, "ArrayBuffer must be at least %d bytes", (int)size);

      const char* iface = JS_ToCString(ctx, argv[1]);
      int r = lws_interface_to_sa(ipv6, iface, (void*)p, size);

      if(p == buf)
        ret = JS_NewArrayBufferCopy(ctx, buf, size);
      else
        ret = JS_NewInt32(ctx, r);

      JS_FreeCString(ctx, iface);
      break;
    }

    case FUNCTION_RUN_EVENT_LOOP: {
      /* js_std_loop() (quickjs-libc.c) only returns once every os
         timer/read-handler/write-handler in the whole runtime has drained -
         it doesn't stop early just because one particular caller's
         condition became true (there's no such hook). That's fine for a
         one-shot blocking call made before anything else registers with
         the event loop (e.g. a synchronous fetch driven from a module
         loader hook, run before the main script starts) - see the
         qjs-net minnet_client_next() for the same pattern used
         elsewhere in this codebase family - but calling this while other
         timers/sockets/servers are already running will block until
         those drain too, not just until the caller's own work is done. */
      js_std_loop(ctx);
      break;
    }
  }

  return ret;
}

static const JSCFunctionListEntry lws_funcs[] = {
    JS_CFUNC_MAGIC_DEF("getLogLevelName", 1, lwsjs_functions, FUNCTION_GET_LOG_LEVEL_NAME),
    JS_CFUNC_MAGIC_DEF("getLogLevelColour", 1, lwsjs_functions, FUNCTION_GET_LOG_LEVEL_COLOUR),
    JS_CFUNC_MAGIC_DEF("getCallbackName", 1, lwsjs_functions, FUNCTION_GET_CALLBACK_NAME),
    JS_CFUNC_MAGIC_DEF("getCallbackNumber", 1, lwsjs_functions, FUNCTION_GET_CALLBACK_NUMBER),
    JS_CFUNC_MAGIC_DEF("getTokenName", 1, lwsjs_functions, FUNCTION_GET_TOKEN_NAME),
    JS_CFUNC_MAGIC_DEF("log", 2, lwsjs_functions, FUNCTION_LOG),
    JS_CFUNC_MAGIC_DEF("logLevel", 0, lwsjs_functions, FUNCTION_LOGLEVEL),
    JS_CFUNC_MAGIC_DEF("parseUri", 1, lwsjs_functions, FUNCTION_PARSE_URI),
    JS_CFUNC_MAGIC_DEF("visible", 1, lwsjs_functions, FUNCTION_VISIBLE),
    JS_CFUNC_MAGIC_DEF("toString", 1, lwsjs_functions, FUNCTION_TO_STRING),
    JS_CFUNC_MAGIC_DEF("toArrayBuffer", 1, lwsjs_functions, FUNCTION_TO_ARRAYBUFFER),
    JS_CFUNC_MAGIC_DEF("toPointer", 1, lwsjs_functions, FUNCTION_TO_POINTER),
    JS_CFUNC_MAGIC_DEF("byteLength", 1, lwsjs_functions, FUNCTION_BYTE_LENGTH),
    JS_CFUNC_MAGIC_DEF("write", 2, lwsjs_functions, FUNCTION_WRITE),
    JS_CFUNC_MAGIC_DEF("parseMac", 1, lwsjs_functions, FUNCTION_PARSE_MAC),
    JS_CFUNC_MAGIC_DEF("parseNumericAddress", 1, lwsjs_functions, FUNCTION_PARSE_NUMERIC_ADDRESS),
    JS_CFUNC_MAGIC_DEF("writeNumericAddress", 1, lwsjs_functions, FUNCTION_WRITE_NUMERIC_ADDRESS),
    JS_CFUNC_MAGIC_DEF("interfaceToSa", 1, lwsjs_functions, FUNCTION_INTERFACE_TO_SA),
    JS_CFUNC_MAGIC_DEF("runEventLoop", 0, lwsjs_functions, FUNCTION_RUN_EVENT_LOOP),
    JS_CFUNC_DEF("generateSelfSignedCert", 1, lwsjs_generate_self_signed_cert),
    JS_PROP_INT32_DEF("LWSMPRO_HTTP", LWSMPRO_HTTP, 0),
    JS_PROP_INT32_DEF("LWSMPRO_HTTPS", LWSMPRO_HTTPS, 0),
    JS_PROP_INT32_DEF("LWSMPRO_FILE", LWSMPRO_FILE, 0),
    JS_PROP_INT32_DEF("LWSMPRO_CGI", LWSMPRO_CGI, 0),
    JS_PROP_INT32_DEF("LWSMPRO_REDIR_HTTP", LWSMPRO_REDIR_HTTP, 0),
    JS_PROP_INT32_DEF("LWSMPRO_REDIR_HTTPS", LWSMPRO_REDIR_HTTPS, 0),
    JS_PROP_INT32_DEF("LWSMPRO_CALLBACK", LWSMPRO_CALLBACK, 0),
    JS_PROP_INT32_DEF("LWSMPRO_NO_MOUNT", LWSMPRO_NO_MOUNT, 0),

    JS_CONSTANT(LWS_PRE),

    JS_CONSTANT(LWS_WRITE_TEXT),
    JS_CONSTANT(LWS_WRITE_BINARY),
    JS_CONSTANT(LWS_WRITE_CONTINUATION),
    JS_CONSTANT(LWS_WRITE_HTTP),
    JS_CONSTANT(LWS_WRITE_PING),
    JS_CONSTANT(LWS_WRITE_PONG),
    JS_CONSTANT(LWS_WRITE_HTTP_FINAL),
    JS_CONSTANT(LWS_WRITE_HTTP_HEADERS),
    JS_CONSTANT(LWS_WRITE_HTTP_HEADERS_CONTINUATION),
    JS_CONSTANT(LWS_WRITE_BUFLIST),
    JS_CONSTANT(LWS_WRITE_NO_FIN),
    JS_CONSTANT(LWS_WRITE_H2_STREAM_END),
    JS_CONSTANT(LWS_WRITE_CLIENT_IGNORE_XOR_MASK),
    JS_CONSTANT(LWS_WRITE_RAW),
#ifdef HAVE_LWS_WRITE_QUIC_DATAGRAM
    JS_CONSTANT(LWS_WRITE_QUIC_DATAGRAM),
#endif

    JS_CONSTANT(LWSAHH_FLAG_NO_SERVER_NAME),

    JS_CONSTANT(LLL_ERR),
    JS_CONSTANT(LLL_WARN),
    JS_CONSTANT(LLL_NOTICE),
    JS_CONSTANT(LLL_INFO),
    JS_CONSTANT(LLL_DEBUG),
    JS_CONSTANT(LLL_PARSER),
    JS_CONSTANT(LLL_HEADER),
    JS_CONSTANT(LLL_EXT),
    JS_CONSTANT(LLL_CLIENT),
    JS_CONSTANT(LLL_LATENCY),
    JS_CONSTANT(LLL_USER),
    JS_CONSTANT(LLL_THREAD),
    JS_CONSTANT(LLL_COUNT),

    JS_CONSTANT(CONTEXT_PORT_NO_LISTEN),

    JS_CONSTANT(LWS_SERVER_OPTION_REQUIRE_VALID_OPENSSL_CLIENT_CERT),
    JS_CONSTANT(LWS_SERVER_OPTION_SKIP_SERVER_CANONICAL_NAME),
    JS_CONSTANT(LWS_SERVER_OPTION_ALLOW_NON_SSL_ON_SSL_PORT),
    JS_CONSTANT(LWS_SERVER_OPTION_LIBEV),
    JS_CONSTANT(LWS_SERVER_OPTION_DISABLE_IPV6),
    JS_CONSTANT(LWS_SERVER_OPTION_DISABLE_OS_CA_CERTS),
    JS_CONSTANT(LWS_SERVER_OPTION_PEER_CERT_NOT_REQUIRED),
    JS_CONSTANT(LWS_SERVER_OPTION_VALIDATE_UTF8),
    JS_CONSTANT(LWS_SERVER_OPTION_SSL_ECDH),
    JS_CONSTANT(LWS_SERVER_OPTION_LIBUV),
    JS_CONSTANT(LWS_SERVER_OPTION_REDIRECT_HTTP_TO_HTTPS),
    JS_CONSTANT(LWS_SERVER_OPTION_DO_SSL_GLOBAL_INIT),
    JS_CONSTANT(LWS_SERVER_OPTION_EXPLICIT_VHOSTS),
    JS_CONSTANT(LWS_SERVER_OPTION_UNIX_SOCK),
    JS_CONSTANT(LWS_SERVER_OPTION_STS),
    JS_CONSTANT(LWS_SERVER_OPTION_IPV6_V6ONLY_MODIFY),
    JS_CONSTANT(LWS_SERVER_OPTION_IPV6_V6ONLY_VALUE),
    JS_CONSTANT(LWS_SERVER_OPTION_UV_NO_SIGSEGV_SIGFPE_SPIN),
    JS_CONSTANT(LWS_SERVER_OPTION_JUST_USE_RAW_ORIGIN),
    JS_CONSTANT(LWS_SERVER_OPTION_FALLBACK_TO_RAW),
    JS_CONSTANT(LWS_SERVER_OPTION_FALLBACK_TO_APPLY_LISTEN_ACCEPT_CONFIG),
    JS_CONSTANT(LWS_SERVER_OPTION_LIBEVENT),
    JS_CONSTANT(LWS_SERVER_OPTION_ONLY_RAW),
    JS_CONSTANT(LWS_SERVER_OPTION_ADOPT_APPLY_LISTEN_ACCEPT_CONFIG),
    JS_CONSTANT(LWS_SERVER_OPTION_ALLOW_LISTEN_SHARE),
    JS_CONSTANT(LWS_SERVER_OPTION_WS_ANY_SUBPROTOCOL),
    JS_CONSTANT(LWS_SERVER_OPTION_CREATE_VHOST_SSL_CTX),
    JS_CONSTANT(LWS_SERVER_OPTION_SKIP_PROTOCOL_INIT),
    JS_CONSTANT(LWS_SERVER_OPTION_IGNORE_MISSING_CERT),
    JS_CONSTANT(LWS_SERVER_OPTION_VHOST_UPG_STRICT_HOST_CHECK),
    JS_CONSTANT(LWS_SERVER_OPTION_HTTP_HEADERS_SECURITY_BEST_PRACTICES_ENFORCE),
    JS_CONSTANT(LWS_SERVER_OPTION_ALLOW_HTTP_ON_HTTPS_LISTENER),
    JS_CONSTANT(LWS_SERVER_OPTION_FAIL_UPON_UNABLE_TO_BIND),
    JS_CONSTANT(LWS_SERVER_OPTION_H2_JUST_FIX_WINDOW_UPDATE_OVERFLOW),
    JS_CONSTANT(LWS_SERVER_OPTION_VH_H2_HALF_CLOSED_LONG_POLL),
    JS_CONSTANT(LWS_SERVER_OPTION_GLIB),
    JS_CONSTANT(LWS_SERVER_OPTION_H2_PRIOR_KNOWLEDGE),
    JS_CONSTANT(LWS_SERVER_OPTION_NO_LWS_SYSTEM_STATES),
    JS_CONSTANT(LWS_SERVER_OPTION_SS_PROXY),
    JS_CONSTANT(LWS_SERVER_OPTION_SDEVENT),
    JS_CONSTANT(LWS_SERVER_OPTION_ULOOP),
    JS_CONSTANT(LWS_SERVER_OPTION_DISABLE_TLS_SESSION_CACHE),
    JS_CONSTANT(LWS_ILLEGAL_HTTP_CONTENT_LEN),

    JS_CONSTANT(LWS_ADOPT_RAW_FILE_DESC),
    JS_CONSTANT(LWS_ADOPT_HTTP),
    JS_CONSTANT(LWS_ADOPT_SOCKET),
    JS_CONSTANT(LWS_ADOPT_ALLOW_SSL),
    JS_CONSTANT(LWS_ADOPT_FLAG_UDP),
    JS_CONSTANT(LWS_ADOPT_FLAG_RAW_PROXY),
    JS_CONSTANT(LWS_ADOPT_RAW_SOCKET_UDP),

    JS_CONSTANT(WSI_TOKEN_GET_URI),
    JS_CONSTANT(WSI_TOKEN_POST_URI),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_OPTIONS_URI),
#endif
    JS_CONSTANT(WSI_TOKEN_HOST),
    JS_CONSTANT(WSI_TOKEN_CONNECTION),
    JS_CONSTANT(WSI_TOKEN_UPGRADE),
    JS_CONSTANT(WSI_TOKEN_ORIGIN),
#if defined(LWS_ROLE_WS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_DRAFT),
#endif
    JS_CONSTANT(WSI_TOKEN_CHALLENGE),
#if defined(LWS_ROLE_WS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_EXTENSIONS),
    JS_CONSTANT(WSI_TOKEN_KEY1),
    JS_CONSTANT(WSI_TOKEN_KEY2),
    JS_CONSTANT(WSI_TOKEN_PROTOCOL),
    JS_CONSTANT(WSI_TOKEN_ACCEPT),
    JS_CONSTANT(WSI_TOKEN_NONCE),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP),
#if defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP2_SETTINGS),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCEPT),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_AC_REQUEST_HEADERS),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_IF_MODIFIED_SINCE),
    JS_CONSTANT(WSI_TOKEN_HTTP_IF_NONE_MATCH),
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCEPT_ENCODING),
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCEPT_LANGUAGE),
    JS_CONSTANT(WSI_TOKEN_HTTP_PRAGMA),
    JS_CONSTANT(WSI_TOKEN_HTTP_CACHE_CONTROL),
    JS_CONSTANT(WSI_TOKEN_HTTP_AUTHORIZATION),
    JS_CONSTANT(WSI_TOKEN_HTTP_COOKIE),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_LENGTH),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_TYPE),
    JS_CONSTANT(WSI_TOKEN_HTTP_DATE),
    JS_CONSTANT(WSI_TOKEN_HTTP_RANGE),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_REFERER),
#endif
#if defined(LWS_ROLE_WS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_KEY),
    JS_CONSTANT(WSI_TOKEN_VERSION),
    JS_CONSTANT(WSI_TOKEN_SWORIGIN),
#endif
#if defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_COLON_AUTHORITY),
    JS_CONSTANT(WSI_TOKEN_HTTP_COLON_METHOD),
    JS_CONSTANT(WSI_TOKEN_HTTP_COLON_PATH),
    JS_CONSTANT(WSI_TOKEN_HTTP_COLON_SCHEME),
    JS_CONSTANT(WSI_TOKEN_HTTP_COLON_STATUS),
#endif
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCEPT_CHARSET),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCEPT_RANGES),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_ACCESS_CONTROL_ALLOW_ORIGIN),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_AGE),
    JS_CONSTANT(WSI_TOKEN_HTTP_ALLOW),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_DISPOSITION),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_ENCODING),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_LANGUAGE),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_LOCATION),
    JS_CONSTANT(WSI_TOKEN_HTTP_CONTENT_RANGE),
    JS_CONSTANT(WSI_TOKEN_HTTP_ETAG),
    JS_CONSTANT(WSI_TOKEN_HTTP_EXPECT),
    JS_CONSTANT(WSI_TOKEN_HTTP_EXPIRES),
    JS_CONSTANT(WSI_TOKEN_HTTP_FROM),
    JS_CONSTANT(WSI_TOKEN_HTTP_IF_MATCH),
    JS_CONSTANT(WSI_TOKEN_HTTP_IF_RANGE),
    JS_CONSTANT(WSI_TOKEN_HTTP_IF_UNMODIFIED_SINCE),
    JS_CONSTANT(WSI_TOKEN_HTTP_LAST_MODIFIED),
    JS_CONSTANT(WSI_TOKEN_HTTP_LINK),
    JS_CONSTANT(WSI_TOKEN_HTTP_LOCATION),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_MAX_FORWARDS),
    JS_CONSTANT(WSI_TOKEN_HTTP_PROXY_AUTHENTICATE),
    JS_CONSTANT(WSI_TOKEN_HTTP_PROXY_AUTHORIZATION),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_REFRESH),
    JS_CONSTANT(WSI_TOKEN_HTTP_RETRY_AFTER),
    JS_CONSTANT(WSI_TOKEN_HTTP_SERVER),
    JS_CONSTANT(WSI_TOKEN_HTTP_SET_COOKIE),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_STRICT_TRANSPORT_SECURITY),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_TRANSFER_ENCODING),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_HTTP_USER_AGENT),
    JS_CONSTANT(WSI_TOKEN_HTTP_VARY),
    JS_CONSTANT(WSI_TOKEN_HTTP_VIA),
    JS_CONSTANT(WSI_TOKEN_HTTP_WWW_AUTHENTICATE),
#endif
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_PATCH_URI),
    JS_CONSTANT(WSI_TOKEN_PUT_URI),
    JS_CONSTANT(WSI_TOKEN_DELETE_URI),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP_URI_ARGS),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_PROXY),
    JS_CONSTANT(WSI_TOKEN_HTTP_X_REAL_IP),
#endif
    JS_CONSTANT(WSI_TOKEN_HTTP1_0),
    JS_CONSTANT(WSI_TOKEN_X_FORWARDED_FOR),
    JS_CONSTANT(WSI_TOKEN_CONNECT),
    JS_CONSTANT(WSI_TOKEN_HEAD_URI),
#if defined(LWS_WITH_HTTP_UNCOMMON_HEADERS) || defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_TE),
    JS_CONSTANT(WSI_TOKEN_REPLAY_NONCE),
#endif
#if defined(LWS_ROLE_H2) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_COLON_PROTOCOL),
#endif
    JS_CONSTANT(WSI_TOKEN_X_AUTH_TOKEN),
    JS_CONSTANT(WSI_TOKEN_DSS_SIGNATURE),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_SENT_PROTOCOLS),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_PEER_ADDRESS),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_URI),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_HOST),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_ORIGIN),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_METHOD),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_IFACE),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_LOCALPORT),
    JS_CONSTANT(_WSI_TOKEN_CLIENT_ALPN),
    JS_CONSTANT(WSI_TOKEN_COUNT),
    JS_CONSTANT(WSI_TOKEN_NAME_PART),
#if defined(LWS_WITH_CUSTOM_HEADERS) || defined(LWS_HTTP_HEADERS_ALL)
    JS_CONSTANT(WSI_TOKEN_UNKNOWN_VALUE_PART),
#endif
    JS_CONSTANT(WSI_TOKEN_SKIPPING),
    JS_CONSTANT(WSI_TOKEN_SKIPPING_SAW_CR),
    JS_CONSTANT(WSI_PARSING_COMPLETE),
    JS_CONSTANT(WSI_INIT_TOKEN_MUXURL),

    JS_CONSTANT(LWSHUMETH_GET),
    JS_CONSTANT(LWSHUMETH_POST),
    JS_CONSTANT(LWSHUMETH_OPTIONS),
    JS_CONSTANT(LWSHUMETH_PUT),
    JS_CONSTANT(LWSHUMETH_PATCH),
    JS_CONSTANT(LWSHUMETH_DELETE),
    JS_CONSTANT(LWSHUMETH_CONNECT),
    JS_CONSTANT(LWSHUMETH_HEAD),
    JS_CONSTANT(LWSHUMETH_COLON_PATH),

    JS_CONSTANT(LCCSCF_USE_SSL),
    JS_CONSTANT(LCCSCF_ALLOW_SELFSIGNED),
    JS_CONSTANT(LCCSCF_SKIP_SERVER_CERT_HOSTNAME_CHECK),
    JS_CONSTANT(LCCSCF_ALLOW_EXPIRED),
    JS_CONSTANT(LCCSCF_ALLOW_INSECURE),
    JS_CONSTANT(LCCSCF_H2_QUIRK_NGHTTP2_END_STREAM),
    JS_CONSTANT(LCCSCF_H2_QUIRK_OVERFLOWS_TXCR),
    JS_CONSTANT(LCCSCF_H2_AUTH_BEARER),
    JS_CONSTANT(LCCSCF_H2_HEXIFY_AUTH_TOKEN),
    JS_CONSTANT(LCCSCF_H2_MANUAL_RXFLOW),
    JS_CONSTANT(LCCSCF_HTTP_MULTIPART_MIME),
    JS_CONSTANT(LCCSCF_HTTP_X_WWW_FORM_URLENCODED),
    JS_CONSTANT(LCCSCF_HTTP_NO_FOLLOW_REDIRECT),
    JS_CONSTANT(LCCSCF_HTTP_NO_CACHE_CONTROL),
    JS_CONSTANT(LCCSCF_ALLOW_REUSE_ADDR),
    JS_CONSTANT(LCCSCF_IPV6_PREFER_PUBLIC_ADDR),
    JS_CONSTANT(LCCSCF_PIPELINE),
    JS_CONSTANT(LCCSCF_MUXABLE_STREAM),
    JS_CONSTANT(LCCSCF_H2_PRIOR_KNOWLEDGE),
    JS_CONSTANT(LCCSCF_WAKE_SUSPEND__VALIDITY),
    JS_CONSTANT(LCCSCF_PRIORITIZE_READS),
    JS_CONSTANT(LCCSCF_SECSTREAM_CLIENT),
    JS_CONSTANT(LCCSCF_SECSTREAM_PROXY_LINK),
    JS_CONSTANT(LCCSCF_SECSTREAM_PROXY_ONWARD),
    JS_CONSTANT(LCCSCF_IP_LOW_LATENCY),
    JS_CONSTANT(LCCSCF_IP_HIGH_THROUGHPUT),
    JS_CONSTANT(LCCSCF_IP_HIGH_RELIABILITY),
    JS_CONSTANT(LCCSCF_IP_LOW_COST),
    JS_CONSTANT(LCCSCF_CONMON),
    JS_CONSTANT(LCCSCF_ACCEPT_TLS_DOWNGRADE_REDIRECTS),
    JS_CONSTANT(LCCSCF_CACHE_COOKIES),

    JS_CONSTANT(LWS_ADNS_RECORD_A),
    JS_CONSTANT(LWS_ADNS_RECORD_CNAME),
#ifdef HAVE_LWS_ADNS_RECORD_SOA
    JS_CONSTANT(LWS_ADNS_RECORD_SOA),
#endif
    JS_CONSTANT(LWS_ADNS_RECORD_MX),
#ifdef HAVE_LWS_ADNS_RECORD_TXT
    JS_CONSTANT(LWS_ADNS_RECORD_TXT),
#endif
    JS_CONSTANT(LWS_ADNS_RECORD_AAAA),
    JS_CONSTANT(LWS_ADNS_RECORD_DS),
    JS_CONSTANT(LWS_ADNS_RECORD_RRSIG),
    JS_CONSTANT(LWS_ADNS_RECORD_NSEC),
    JS_CONSTANT(LWS_ADNS_RECORD_DNSKEY),
    JS_CONSTANT(LWS_ADNS_RECORD_NSEC3),
    JS_CONSTANT(LWS_ADNS_RECORD_HTTPS),

};

static void
lwsjs_log_clean(const char* line, DynBuf* dbuf, DynBuf* func) {
  int i = 0;

  while(line[i]) {
    if((i == 0 || line[i - 1] == ' ') && (line[i] == '_' || line[i] == 'l' || line[i] == 'r')) {
      int j = 0;
      for(; line[i + j] == '_'; ++j)
        ;

      if(line[i] == '_' || !strncmp(&line[i + j], "lws", 3) || !strncmp(&line[i + j], "rops", 4)) {
        int k = i + j + 3;

        while(line[k] && line[k] != ':' && line[k] != ' ')
          ++k;

        if(func) {
          dbuf_put(func, (const uint8_t*)&line[i], k - i);
          dbuf_putc(func, '\0');
        }

        if(line[k] == ':')
          ++k;

        while(line[k] == ' ')
          ++k;

        i = k;
        continue;
      }
    }

    dbuf_putc(dbuf, line[i]);
    ++i;
  }
}

/* lwsjs_dispatch_log()'s branch for a runtime with a logLevel(level, fn)
   handler: calls fn(level, message, func) with the trailing whitespace of line
   trimmed, func is the "lws_foo"/"rops_bar" caller prefix or undefined */
static void
lwsjs_callback_log_js(LWSRuntime* lr, int level, const char* line, const char* func) {
  size_t len = strlen(line);

  while(len > 0) {
    if(!isspace((int)((const uint8_t*)line)[len - 1]))
      break;
    --len;
  }

  /* the handler may replace itself, or free the last reference to lr->log_fn */
  JSContext* ctx = JS_DupContext(lr->log_ctx);
  JSValue fn = JS_DupValue(ctx, lr->log_fn);
  JSValueConst args[] = {
      JS_NewUint32(ctx, level),
      JS_NewStringLen(ctx, line, len),
      func ? JS_NewString(ctx, func) : JS_UNDEFINED,
  };
  JSValue ret = JS_Call(ctx, fn, JS_NULL, 3, args);
  JS_FreeValue(ctx, args[2]);
  JS_FreeValue(ctx, args[1]);
  JS_FreeValue(ctx, args[0]);
  JS_FreeValue(ctx, ret);
  JS_FreeValue(ctx, fn);
  JS_FreeContext(ctx);
}

/* lwsjs_dispatch_log()'s branch for when no JS handler takes the line -
   the default fallback: prints the already level-decoded `line` straight to
   the terminal (stderr), colour- and level-tagged, wrapped to the current
   terminal width. */
static void
lwsjs_callback_log_term(int level, const char* line) {
  size_t columns = 0;
#if !defined(_WIN32)
  struct winsize wsz;

  if(ioctl(0, TIOCGWINSZ, &wsz) == 0)
    columns = wsz.ws_col;
#endif

  char lev[9];
  size_t len = strlen(lwsjs_log_levels[level]);
  int i;
  for(i = 0; i < (sizeof(lev) - len) / 2; i++)
    lev[i] = ' ';
  i += snprintf(&lev[i], sizeof(lev) - i, "%s", lwsjs_log_levels[level]);

  while(i < sizeof(lev))
    lev[i++] = ' ';
  lev[sizeof(lev) - 1] = '\0';

  size_t linelen = strlen(line);

  if(columns == 0)
    columns = linelen;

  fprintf(stderr, "\r\x1b[30m%s%s\x1b[0m %.*s%s", lwsjs_log_colours[level], lev, (int)(linelen > columns ? columns - 10 - 3 : linelen), line, linelen > columns ? " ...\n" : "");
  fflush(stderr);
}

static void
lwsjs_dispatch_log(LWSRuntime* lr, int level, const char* line) {
  /* lws logs between a failing call and the caller that reads errno */
  int err = errno;

  /* lws built without log timestamps may have no prefix to skip */
  const char* prefix_end = strstr(line, ": ");

  if(prefix_end)
    line = prefix_end + 2;

  if(!strncmp(line, ": ", 2))
    line += 2;

  while(isspace((int)*(const uint8_t*)line))
    ++line;

  level = 31 - clz(level);

  if(level >= (int)countof(lwsjs_log_levels))
    fprintf(stderr, "level overflow: %i\n", level);

  DynBuf dbuf, func;
  dbuf_init(&dbuf);
  dbuf_init(&func);
  lwsjs_log_clean(line, &dbuf, &func);
  dbuf_putc(&dbuf, '\0');
  line = (const char*)dbuf.buf;

  if(lr && lr->log_ctx && !lr->quiet)
    lwsjs_callback_log_js(lr, level, line, func.size ? (const char*)func.buf : NULL);
  else
    lwsjs_callback_log_term(level, line);

  dbuf_free(&dbuf);
  dbuf_free(&func);

  errno = err;
}

/* emitter of lws's process default: a line without an lws context belongs to
   no runtime, so it goes to stderr */
static void
lwsjs_callback_log(int level, const char* line) {
  lwsjs_dispatch_log(0, level, line);
}

/* Bypasses lws's own logging pipe (lwsl_wsi_user() -> _lws_log_cx() ->
   __lws_logv()) entirely, handing an already fully-built message straight
   to lwsjs_dispatch_log() instead - the same sink function that pipe would
   eventually call, just without going through __lws_logv()'s fixed
   1024-byte internal formatting buffer first (see BUGS:
   lws-log-line-1024-byte-cap - that cap silently truncates a large RX/TX
   log_escape() preview no matter how big a buffer the caller allocated,
   since the truncation happens one layer up from any of that). `buf`
   (`len` bytes, not necessarily NUL-terminated) is expected to already be
   the full message a caller of lwsl_wsi_user(wsi, ...) would normally get
   - starting with the "[wsi tag]: ..." text lws's own lws_wsi_tag()/
   lws_log_prepend_wsi() would have prepended. lwsjs_dispatch_log() itself
   unconditionally strips one leading "<something>: " (normally the
   timestamp/level-name segment __lws_logv() adds ahead of the wsi tag),
   so this prepends a throwaway one of its own first to keep that contract
   intact without eating into the real wsi tag. `wsi` picks the
   runtime that gets the line, `buf` already carries its tag.

   Like lwsl_wsi_user(), it drops the line unless LLL_USER is enabled. */
void
lwsjs_log_user(struct lws* wsi, const char* buf, size_t len) {
  static const char throwaway[] = "USER: ";

  if(!(lwsjs_runtime_level() & LLL_USER))
    return;

  /* on the heap: a line for a megabyte-sized message overflowed the stack */
  char* line = malloc(sizeof(throwaway) - 1 + len + 1);

  if(!line)
    return;

  memcpy(line, throwaway, sizeof(throwaway) - 1);
  memcpy(line + sizeof(throwaway) - 1, buf, len);
  line[sizeof(throwaway) - 1 + len] = '\0';

  lwsjs_dispatch_log(lwsjs_runtime_of_wsi(wsi), LLL_USER, line);
  free(line);
}

/* Shared tail for every lwsjs_log_user() call site (lws-protocol.c's RX
   path, lws-socket.c's socket_flush()/lwsjs_socket_respond() TX paths):
   appends `data` (`len` bytes) after an already-built `prefix` (`plen`
   bytes, NUL-terminated, from lwsjs_log_rx_prefix()/lwsjs_log_tx_prefix()
   in lws.h) into a stack buffer sized for the true worst case, rendering
   it as a single-line, echo -e-compatible escape - backslash and the
   named control chars use their short C-escape spelling (\\ \a \b \e \f
   \n \r \t \v), every other non-printable byte becomes \xHH, anything
   else passes through unchanged - then dispatches the whole line via
   lwsjs_log_user() above. `log_escape()` was this function's only caller,
   so its body lives here directly rather than as a separate function. */
void
lwsjs_log_user_line(struct lws* wsi, const char* prefix, size_t plen, const void* data, size_t len) {
  static const char named_from[] = "\a\b\e\f\n\r\t\v";
  static const char named_to[] = "abefnrtv";
  static const char hex[] = "0123456789abcdef";
  const uint8_t* in = data;

  /* spare the escaping of a line lwsjs_log_user() would drop */
  if(!(lwsjs_runtime_level() & LLL_USER))
    return;

  /* on the heap: 4 bytes per byte of a megabyte-sized message overflowed the stack */
  char* line = malloc(plen + 4 * len + 1);
  size_t i, j = plen;

  if(!line)
    return;

  str_append(line, line + plen + 1, prefix);

  for(i = 0; i < len; ++i) {
    uint8_t c = in[i];
    char buf[4];
    size_t blen;

    if(c == '\\') {
      buf[0] = buf[1] = '\\';
      blen = 2;
    } else if(isprint(c)) {
      buf[0] = (char)c;
      blen = 1;
    } else {
      const char* esc = memchr(named_from, c, sizeof(named_from) - 1);

      if(esc) {
        buf[0] = '\\';
        buf[1] = named_to[esc - named_from];
        blen = 2;
      } else {
        buf[0] = '\\';
        buf[1] = 'x';
        buf[2] = hex[(c >> 4) & 0xf];
        buf[3] = hex[c & 0xf];
        blen = 4;
      }
    }

    memcpy(line + j, buf, blen);
    j += blen;
  }

  line[j] = '\0';

  lwsjs_log_user(wsi, line, j);
  free(line);
}

int
lwsjs_init(JSContext* ctx, JSModuleDef* m) {
  lwsjs_log_emit = lwsjs_dispatch_log;

  if(lwsjs_runtime_class_ids(ctx) || lwsjs_runtime_anchor(ctx))
    return -1;

  lwsjs_context_init(ctx, m);
  lwsjs_vhost_init(ctx, m);
  lwsjs_socket_init(ctx, m);
  lwsjs_spa_init(ctx, m);
  lwsjs_sockaddr46_init(ctx, m);
  lwsjs_buffer_init(ctx, m);
  lwsjs_inflate_init(ctx, m);
#ifdef LWS_WITH_TLS
  lwsjs_tls_certverify_init(ctx, m);
#endif

  if(m) {
    JS_SetModuleExportList(ctx, m, lws_funcs, countof(lws_funcs));
    JS_SetModuleExport(ctx, m, "crypto", lwsjs_crypto_object(ctx));
  }

  return 0;
}

#ifdef JS_SHARED_LIBRARY
#define JS_INIT_MODULE js_init_module
#else
#define JS_INIT_MODULE js_init_module_lws
#endif

VISIBLE JSModuleDef*
JS_INIT_MODULE(JSContext* ctx, const char* module_name) {
  JSModuleDef* m;

  if((m = JS_NewCModule(ctx, module_name, lwsjs_init))) {
    JS_AddModuleExport(ctx, m, "View");
    JS_AddModuleExport(ctx, m, "Buffer");
    JS_AddModuleExport(ctx, m, "LWSContext");
    JS_AddModuleExport(ctx, m, "createServer");
    JS_AddModuleExport(ctx, m, "LWSVhost");
    JS_AddModuleExport(ctx, m, "LWSSocket");
    JS_AddModuleExport(ctx, m, "LWSSPA");
    JS_AddModuleExport(ctx, m, "LWSInflate");
    JS_AddModuleExport(ctx, m, "LWSSockAddr46");
#ifdef LWS_WITH_TLS
    JS_AddModuleExport(ctx, m, "X509Certificate");
#endif
    JS_AddModuleExport(ctx, m, "crypto");
    JS_AddModuleExport(ctx, m, "fetch");
    JS_AddModuleExport(ctx, m, "WebSocketStream");
    JS_AddModuleExportList(ctx, m, lws_funcs, countof(lws_funcs));
  }

  lws_set_log_level(lwsjs_runtime_level(), &lwsjs_callback_log);

  return m;
}
