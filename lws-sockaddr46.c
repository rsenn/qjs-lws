#include "lws-socket.h"
#include "lws-context.h"
#include "lws.h"
#include "js-utils.h"
#include <assert.h>

JSClassID lwsjs_sockaddr46_class_id;

#ifndef HAVE_LWS_SA46_IS_IPV4_MAPPED
/* lws_sa46_is_ipv4_mapped() only exists since libwebsockets' ipv4-dns-over-
   ipv6 commit; reimplemented here to the same ::ffff:0:0/96 check for older
   libwebsockets that lack it. */
static int
lws_sa46_is_ipv4_mapped_fallback(const lws_sockaddr46* sa46) {
  if(sa46 && sa46->sa4.sin_family == AF_INET6) {
    const uint8_t* a = sa46->sa6.sin6_addr.s6_addr;

    return !a[0] && !a[1] && !a[2] && !a[3] && !a[4] && !a[5] && !a[6] && !a[7] && !a[8] && !a[9] && a[10] == 0xff && a[11] == 0xff;
  }

  return 0;
}
#define lws_sa46_is_ipv4_mapped lws_sa46_is_ipv4_mapped_fallback
#endif

/* builds a LWSSockAddr46 with prototype proto, from the constructor arguments */
static JSValue
lwsjs_sockaddr46_create(JSContext* ctx, JSValueConst proto, int argc, JSValueConst argv[]) {
  lws_sockaddr46 sa = {0};
  int i = 0;

  if(i < argc && JS_IsNumber(argv[i])) {
    sa.sa4.sin_family = to_uint32(ctx, argv[i]);
    i++;
  }

  if(i < argc) {
    uint8_t* buf;
    size_t len;
    char* str;

    if((buf = get_buffer(ctx, argc - i, argv + i, &len))) {
      if(len == 4 && (sa.sa4.sin_family == 0 || sa.sa4.sin_family == AF_INET)) {
        sa.sa4.sin_family = AF_INET;
        memcpy(&sa.sa4.sin_addr, buf, len);
        i++;
      } else if(len == 16 && (sa.sa6.sin6_family == 0 || sa.sa6.sin6_family == AF_INET6)) {
        sa.sa6.sin6_family = AF_INET6;
        memcpy(&sa.sa6.sin6_addr, buf, len);
        i++;
      } else if(i == 0) {
        memcpy(&sa, buf, MIN(len, sizeof(sa)));
        i++;
      }
    } else if((str = to_string(ctx, argv[i]))) {
      if(str[0] == '[') {
        const char* p;

        if((p = strchr(str + 1, ']'))) {
          char* s = js_strndup(ctx, str + 1, p - (str + 1));

          if(lws_sa46_parse_numeric_address(s, &sa) == 0) {
            ++p;

            if(*++p)
              sa.sa6.sin6_port = htons(atoi(p));

            i++;
          }

          js_free(ctx, s);
        } else {
          return JS_ThrowSyntaxError(ctx, "missing ending ]");
        }

      } else {
        const char* p = strchr(str, '.') ? strchr(str, ':') : 0;

        char* s = p ? js_strndup(ctx, str, p - str) : js_strdup(ctx, str);

        if(lws_sa46_parse_numeric_address(s, &sa) == 0) {
          i++;

          if(p)
            if(*++p)
              sa.sa4.sin_port = htons(atoi(p));
        }

        js_free(ctx, s);
      }

      js_free(ctx, str);
    }
  }

  if(i < argc) {
    sa.sa4.sin_port = htons(to_uint32(ctx, argv[i]));
    i++;
  }

  JSValue obj = JS_NewArrayBufferCopy(ctx, (uint8_t*)&sa, sizeof(sa));

  if(JS_IsException(obj))
    goto fail;

  JS_SetPrototype(ctx, obj, proto);

  return obj;

fail:
  JS_FreeValue(ctx, obj);
  return JS_EXCEPTION;
}

static JSValue
lwsjs_sockaddr46_constructor(JSContext* ctx, JSValueConst new_target, int argc, JSValueConst argv[]) {
  /* using new_target to get the prototype is necessary when the class is extended. */
  JSValue proto = JS_GetPropertyStr(ctx, new_target, "prototype");
  if(JS_IsException(proto))
    proto = JS_GetClassProto(ctx, lwsjs_sockaddr46_class_id);

  JSValue obj = lwsjs_sockaddr46_create(ctx, proto, argc, argv);
  JS_FreeValue(ctx, proto);

  return obj;
}

enum {
  METHOD_TO_STRING = 0,
  METHOD_COMPARE,
  METHOD_ON_NET,
};

static JSValue
lwsjs_sockaddr46_methods(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  size_t len;
  lws_sockaddr46* sa;
  JSValue ret = JS_UNDEFINED;

  if(!(sa = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len, this_val)))
    return JS_EXCEPTION;

  if(len < sizeof(*sa))
    return JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));

  switch(magic) {
    case METHOD_TO_STRING: {
      char buf[64];
      int r = 0;

      if(sa->sa6.sin6_family == AF_INET6 && sa->sa4.sin_port)
        buf[r++] = '[';

      r += lws_sa46_write_numeric_address(sa, &buf[r], sizeof(buf) - r);

      if(sa->sa4.sin_port) {
        if(sa->sa6.sin6_family == AF_INET6)
          buf[r++] = ']';

        r += snprintf(&buf[r], sizeof(buf) - r, ":%u", ntohs(sa->sa4.sin_port));
      }

      ret = JS_NewStringLen(ctx, buf, r);
      break;
    }

    case METHOD_COMPARE: {
      size_t len2 = 0;
      lws_sockaddr46* sa2;

      if(!(sa2 = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len2, argv[0])))
        return JS_EXCEPTION;

      if(len2 < sizeof(*sa2))
        return JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));

      ret = JS_NewInt32(ctx, lws_sa46_compare_ads(sa, sa2));
      break;
    }

    case METHOD_ON_NET: {
      size_t len2 = 0;
      lws_sockaddr46* sa2;

      if(!(sa2 = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len2, argv[0])))
        return JS_EXCEPTION;

      if(len2 < sizeof(*sa2))
        return JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));

      ret = JS_NewBool(ctx, !lws_sa46_on_net(sa, sa2, to_uint32(ctx, argv[1])));
      break;
    }
  }

  return ret;
}

enum {
  PROP_FAMILY = 0,
  PROP_PORT,
  PROP_ADDRESS,
  PROP_HOST,
  PROP_IS_IPV4_MAPPED,
};

static JSValue
lwsjs_sockaddr46_get(JSContext* ctx, JSValueConst this_val, int magic) {
  size_t len;
  lws_sockaddr46* sa;
  JSValue ret = JS_UNDEFINED;

  if(!(sa = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len, this_val)))
    return JS_EXCEPTION;

  if(len < sizeof(*sa))
    return JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));

  switch(magic) {
    case PROP_FAMILY: {
      ret = JS_NewInt32(ctx, sa->sa4.sin_family);
      break;
    }

    case PROP_PORT: {
      switch(sa->sa4.sin_family) {
        case AF_INET: ret = JS_NewUint32(ctx, ntohs(sa->sa4.sin_port)); break;
        case AF_INET6: ret = JS_NewUint32(ctx, ntohs(sa->sa6.sin6_port)); break;
      }
      break;
    }

    case PROP_ADDRESS: {
      switch(sa->sa4.sin_family) {
        case AF_INET: {
          ret = JS_NewArrayBufferCopy(ctx, (uint8_t*)&sa->sa4.sin_addr, sizeof(sa->sa4.sin_addr));
          break;
        }

        case AF_INET6: {
          ret = JS_NewArrayBufferCopy(ctx, (uint8_t*)&sa->sa6.sin6_addr, sizeof(sa->sa6.sin6_addr));
          break;
        }
      }

      break;
    }

    case PROP_HOST: {
      char buf[64];
      int r = lws_sa46_write_numeric_address(sa, buf, sizeof(buf));

      ret = JS_NewStringLen(ctx, buf, r);
      break;
    }

    case PROP_IS_IPV4_MAPPED: {
      ret = JS_NewBool(ctx, lws_sa46_is_ipv4_mapped(sa));
      break;
    }
  }

  return ret;
}

static JSValue
lwsjs_sockaddr46_set(JSContext* ctx, JSValueConst this_val, JSValueConst value, int magic) {
  size_t len;
  lws_sockaddr46* sa;
  JSValue ret = JS_UNDEFINED;

  if(!(sa = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len, this_val)))
    return JS_EXCEPTION;

  if(len < sizeof(*sa))
    return JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));

  switch(magic) {
    case PROP_PORT: {
      switch(sa->sa4.sin_family) {
        case AF_INET: sa->sa4.sin_port = htons(to_uint32(ctx, value)); break;
        case AF_INET6: sa->sa6.sin6_port = htons(to_uint32(ctx, value)); break;
      }
      break;
    }

    case PROP_ADDRESS: {
      uint8_t* p;
      size_t len;

      if((p = get_buffer(ctx, 1, &value, &len))) {
        if(len == sizeof(sa->sa4.sin_addr)) {
          sa->sa4.sin_family = AF_INET;
          memcpy(&sa->sa4.sin_addr, p, len);
        } else if(len == sizeof(sa->sa6.sin6_addr)) {
          sa->sa6.sin6_family = AF_INET6;
          memcpy(&sa->sa6.sin6_addr, p, len);
        } else {
          ret = JS_ThrowTypeError(ctx, "address must be a buffer of length 4 or 16");
        }
      }

      break;
    }

    case PROP_HOST: {
      char* str;

      if((str = to_string(ctx, value))) {
        lws_sockaddr46 tmp = {0};

        /* Parse into a scratch sockaddr46 and copy over just family+address,
           leaving the existing port untouched - matches PROP_ADDRESS's
           contract and the documented "host" setter (independent of port). */
        if(lws_sa46_parse_numeric_address(str, &tmp) == 0) {
          if(tmp.sa4.sin_family == AF_INET) {
            sa->sa4.sin_family = AF_INET;
            memcpy(&sa->sa4.sin_addr, &tmp.sa4.sin_addr, sizeof(sa->sa4.sin_addr));
          } else if(tmp.sa6.sin6_family == AF_INET6) {
            sa->sa6.sin6_family = AF_INET6;
            memcpy(&sa->sa6.sin6_addr, &tmp.sa6.sin6_addr, sizeof(sa->sa6.sin6_addr));
          }
        } else
          ret = JS_ThrowTypeError(ctx, "can't parse host: '%s'", str);

        js_free(ctx, str);
      }

      break;
    }
  }

  return ret;
}

static const JSClassDef lws_sockaddr46_class = {
    "LWSSockAddr46",
};

static const JSCFunctionListEntry lws_sockaddr46_proto_funcs[] = {
    JS_CGETSET_MAGIC_FLAGS_DEF("family", lwsjs_sockaddr46_get, 0, PROP_FAMILY, JS_PROP_ENUMERABLE),
    JS_CGETSET_MAGIC_FLAGS_DEF("port", lwsjs_sockaddr46_get, lwsjs_sockaddr46_set, PROP_PORT, 0),
    JS_CGETSET_MAGIC_DEF("address", lwsjs_sockaddr46_get, lwsjs_sockaddr46_set, PROP_ADDRESS),
    JS_CGETSET_MAGIC_FLAGS_DEF("host", lwsjs_sockaddr46_get, lwsjs_sockaddr46_set, PROP_HOST, JS_PROP_ENUMERABLE),
    JS_CGETSET_MAGIC_FLAGS_DEF("isIpv4Mapped", lwsjs_sockaddr46_get, 0, PROP_IS_IPV4_MAPPED, JS_PROP_ENUMERABLE),
    JS_CFUNC_MAGIC_DEF("toString", 0, lwsjs_sockaddr46_methods, METHOD_TO_STRING),
    JS_CFUNC_MAGIC_DEF("compare", 1, lwsjs_sockaddr46_methods, METHOD_COMPARE),
    JS_CFUNC_MAGIC_DEF("onNet", 2, lwsjs_sockaddr46_methods, METHOD_ON_NET),
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "LWSSockAddr46", JS_PROP_CONFIGURABLE),
};

static JSValue
js_arraybuffer_prototype(JSContext* ctx) {
  uint8_t buf[4] = {0, 0, 0, 0};
  JSValue obj = JS_NewArrayBufferCopy(ctx, buf, sizeof(buf));
  JSValue proto = JS_GetPrototype(ctx, obj);
  JS_FreeValue(ctx, obj);
  return proto;
}

int
lwsjs_sockaddr46_init(JSContext* ctx, JSModuleDef* m) {
  JS_NewClassID(JS_GetRuntime(ctx), &lwsjs_sockaddr46_class_id);
  JS_NewClass(JS_GetRuntime(ctx), lwsjs_sockaddr46_class_id, &lws_sockaddr46_class);

  JSValue proto = js_arraybuffer_prototype(ctx);
  JSValue sockaddr_proto = JS_NewObjectProto(ctx, proto);
  JS_FreeValue(ctx, proto);

  JS_SetPropertyFunctionList(ctx, sockaddr_proto, lws_sockaddr46_proto_funcs, countof(lws_sockaddr46_proto_funcs));

  JSValue ctor = JS_NewCFunction2(ctx, lwsjs_sockaddr46_constructor, "LWSSockAddr46", 0, JS_CFUNC_constructor, 0);
  JS_SetConstructor(ctx, ctor, sockaddr_proto);
  JS_SetClassProto(ctx, lwsjs_sockaddr46_class_id, sockaddr_proto);

  if(m)
    JS_SetModuleExport(ctx, m, "LWSSockAddr46", ctor);
  else
    JS_FreeValue(ctx, ctor);

  return 0;
}

/* a LWSSockAddr46 is an ArrayBuffer, so only its prototype chain tells */
static BOOL
is_sockaddr46(JSContext* ctx, JSValueConst value) {
  JSValue proto = JS_GetClassProto(ctx, lwsjs_sockaddr46_class_id);
  JSValue ctor = JS_GetPropertyStr(ctx, proto, "constructor");
  BOOL ret = JS_IsInstanceOf(ctx, value, ctor) > 0;

  JS_FreeValue(ctx, ctor);
  JS_FreeValue(ctx, proto);
  return ret;
}

/* lwsjs_sockaddr46_create() with the prototype of this context */
static JSValue
lwsjs_sockaddr46_make(JSContext* ctx, int argc, JSValueConst argv[]) {
  JSValue proto = JS_GetClassProto(ctx, lwsjs_sockaddr46_class_id);
  JSValue obj = lwsjs_sockaddr46_create(ctx, proto, argc, argv);

  JS_FreeValue(ctx, proto);
  return obj;
}

JSValue
lwsjs_sockaddr46_value(JSContext* ctx, JSValueConst value) {
  if(is_sockaddr46(ctx, value))
    return JS_DupValue(ctx, value);

  return lwsjs_sockaddr46_make(ctx, 1, &value);
}

lws_sockaddr46*
lwsjs_sockaddr46_data(JSContext* ctx, JSValueConst value) {
  size_t len;
  lws_sockaddr46* sa;

  if(!is_sockaddr46(ctx, value))
    return 0;

  if((sa = (lws_sockaddr46*)JS_GetArrayBuffer(ctx, &len, value)) && len < sizeof(*sa)) {
    JS_ThrowRangeError(ctx, "SockAddr64 must have length %d", (int)sizeof(*sa));
    return 0;
  }

  return sa;
}

JSValue
lwsjs_sockaddr46_new(JSContext* ctx) {
  return lwsjs_sockaddr46_make(ctx, 0, 0);
}

JSValue
lwsjs_sockaddr46_wrap(JSContext* ctx, lws_sockaddr46 sa) {
  JSValue ret = lwsjs_sockaddr46_new(ctx);
  *lwsjs_sockaddr46_data(ctx, ret) = sa;
  return ret;
}
