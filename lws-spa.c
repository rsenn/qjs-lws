#include "js-utils.h"
#include "lws.h"
#include "lws-socket.h"
#include <cutils.h>
#include <libwebsockets.h>
#include <assert.h>

JSClassID lwsjs_spa_class_id;

typedef struct {
  struct {
    JSValue content, finalcontent, open, close;
  } on;
  JSContext* ctx;
  JSValue this_obj;
} SPACallbacks;

typedef struct {
  struct lws_spa* spa;
  SPACallbacks callbacks;
  JSValue name, filename;
  struct lws_spa_create_info info;
  struct lwsac* sac;
} LWSSPA;

static const char* const lws_spa_callback_names[] = {
    "onContent",
    "onFinalContent",
    "onOpen",
    "onClose",
};

static inline LWSSPA*
lwsjs_spa_data2(JSContext* ctx, JSValueConst value) {
  return JS_GetOpaque2(ctx, value, lwsjs_spa_class_id);
}

static int
lwsjs_callback_spa(void* data, const char* name, const char* filename, char* buf, int len, enum lws_spa_fileupload_states state) {
  LWSSPA* s = data;
  SPACallbacks* cb = &s->callbacks;

  /* lws_spa_destroy() reports an unfinished upload, from the finalizer */
  if(!cb->ctx)
    return 0;

  if(state == LWS_UFS_OPEN) {
    JS_FreeValue(cb->ctx, s->name);
    s->name = JS_NewString(cb->ctx, name);

    JS_FreeValue(cb->ctx, s->filename);
    s->filename = JS_NewString(cb->ctx, filename);
  }

  JSValue args[] = {
      s->name,
      s->filename,
      (buf && len) ? JS_NewArrayBufferCopy(cb->ctx, (const uint8_t*)buf, len) : JS_NULL,
  };

  JSValue* fn = &((JSValue*)cb)[state - LWS_UFS_CONTENT];
  JSValue result = JS_Call(cb->ctx, *fn, cb->this_obj, (buf && len) ? 3 : 2, args);

  int32_t ret = JS_IsException(result) ? -1 : to_int32(cb->ctx, result);

  JS_FreeValue(cb->ctx, result);
  JS_FreeValue(cb->ctx, args[2]);

  if(state == LWS_UFS_CLOSE) {
    JS_FreeValue(cb->ctx, s->name);
    s->name = JS_NULL;

    JS_FreeValue(cb->ctx, s->filename);
    s->filename = JS_NULL;
  }

  return ret;
}

static JSValue
lwsjs_spa_constructor(JSContext* ctx, JSValueConst new_target, int argc, JSValueConst argv[]) {
  LWSSPA* s;
  LWSSocket* sock;

  if(!(sock = lwsjs_socket_data(argv[0])))
    return JS_ThrowTypeError(ctx, "argument 1 must be an LWSSocket");

  if(!(s = js_mallocz(ctx, sizeof(LWSSPA))))
    return JS_EXCEPTION;

  /* using new_target to get the prototype is necessary when the class is extended. */
  JSValue proto = JS_GetPropertyStr(ctx, new_target, "prototype");
  if(JS_IsException(proto))
    proto = JS_GetClassProto(ctx, lwsjs_spa_class_id);

  JSValue obj = JS_NewObjectProtoClass(ctx, proto, lwsjs_spa_class_id);
  JS_FreeValue(ctx, proto);
  if(JS_IsException(obj))
    goto fail;

  JSValue this_val = argc > 1 && JS_IsObject(argv[1]) ? JS_DupValue(ctx, argv[1]) : JS_UNDEFINED;

  s->callbacks = (SPACallbacks){
      .on =
          {
              .content = JS_NULL,
              .finalcontent = JS_NULL,
              .open = JS_NULL,
              .close = JS_NULL,
          },
      .ctx = ctx,
      .this_obj = this_val,
  };

  if(!JS_IsUndefined(this_val))
    for(size_t i = 0; i < countof(lws_spa_callback_names); ++i)
      ((JSValue*)&s->callbacks)[i] = JS_GetPropertyStr(ctx, this_val, lws_spa_callback_names[i]);

  if(!JS_IsFunction(ctx, s->callbacks.on.finalcontent) && JS_IsFunction(ctx, s->callbacks.on.content))
    s->callbacks.on.finalcontent = JS_DupValue(ctx, s->callbacks.on.content);

  /* `param_names`/`paramNames`: an (optional) array/iterable of expected
     form field names, e.g. ['username', 'email'] - populates the same
     array lws_spa_create_via_info() itself reads field names from, and is
     what lwsjs_spa_get_property() below matches a string property lookup
     against. Without it, param_names entries stay NULL ("arbitrary POST
     items" mode per lws-spa.h), and name-based/`.length` lookups have
     nothing to match. `count_params` defaults to the given array's length
     when one is given (was always 1024 before), so the allocation isn't
     needlessly oversized for the common "I know my field names" case. */
  JSValue param_names_val = js_get_property(ctx, this_val, "param_names");
  size_t param_names_len = 0;
  JSValue* param_names_arr = to_valuearray(ctx, param_names_val, &param_names_len);
  JS_FreeValue(ctx, param_names_val);

  uint32_t count_params = to_uint32free_default(ctx, js_get_property(ctx, this_val, "count_params"), param_names_arr ? (uint32_t)param_names_len : 1024);

  char** param_names = count_params ? js_mallocz(ctx, sizeof(char*) * (count_params + 1)) : 0;

  uint32_t chunk_size = to_uint32free(ctx, js_get_property(ctx, this_val, "ac_chunk_size"));

  if(param_names_arr) {
    for(size_t i = 0; i < param_names_len; i++) {
      if(param_names && i < count_params) {
        size_t len;
        const char* str = JS_ToCStringLen(ctx, &len, param_names_arr[i]);
        param_names[i] = lwsac_use(&s->sac, len + 1, chunk_size);
        memcpy(param_names[i], str, len + 1);
        JS_FreeCString(ctx, str);
        JS_FreeValue(ctx, param_names_arr[i]);
      }
    }

    js_free(ctx, param_names_arr);
  }

  s->info = (struct lws_spa_create_info){
      .param_names = (const char* const*)param_names,
      .count_params = count_params,
      .max_storage = to_uint32free_default(ctx, js_get_property(ctx, this_val, "max_storage"), 512) + 1,
      .opt_cb = &lwsjs_callback_spa,
      .opt_data = s,
      .ac_chunk_size = chunk_size,
      .ac = &s->sac,
  };

  JS_SetOpaque(obj, s);

  if(!(s->spa = lws_spa_create_via_info(sock->wsi, &s->info))) {
    JS_FreeValue(ctx, obj);
    return JS_ThrowInternalError(ctx, "lws_spa_create_via_info failed");
  }

  return obj;

fail:
  js_free(ctx, s);
  JS_FreeValue(ctx, obj);
  return JS_EXCEPTION;
}

enum {
  METHOD_PROCESS = 0,
  METHOD_FINALIZE,
};

static JSValue
lwsjs_spa_methods(JSContext* ctx, JSValueConst this_val, int argc, JSValueConst argv[], int magic) {
  LWSSPA* s;
  JSValue ret = JS_UNDEFINED;

  if(!(s = lwsjs_spa_data2(ctx, this_val)))
    return JS_EXCEPTION;

  if(!s->spa)
    return JS_ThrowInternalError(ctx, "LWSSPA is not initialized");

  switch(magic) {
    case METHOD_PROCESS: {
      size_t n;
      uint8_t* p;

      if(!(p = get_buffer(ctx, argc, argv, &n)))
        return JS_ThrowTypeError(ctx, "argument 1 must be ArrayBuffer");

      ret = JS_NewInt32(ctx, lws_spa_process(s->spa, (const char*)p, n));
      break;
    }

    case METHOD_FINALIZE: {
      ret = JS_NewInt32(ctx, lws_spa_finalize(s->spa));
      break;
    }
  }

  return ret;
}
enum {
  PROP_PARAMNAMES,
  PROP_LENGTH,
};

static JSValue
lwsjs_spa_get(JSContext* ctx, JSValueConst this_val, int magic) {
  LWSSPA* s;
  JSValue ret = JS_UNDEFINED;

  if(!(s = lwsjs_spa_data2(ctx, this_val)))
    return JS_EXCEPTION;

  switch(magic) {
    case PROP_PARAMNAMES: {
      uint32_t i;

      /* declared names, then the ones lws discovered for open (NULL) slots */
      ret = JS_NewArray(ctx);

      for(i = 0; i < s->info.count_params; i++) {
        const char* name = lws_spa_get_name(s->spa, i);

        if(!name)
          break;

        JS_SetPropertyUint32(ctx, ret, i, JS_NewString(ctx, name));
      }

      break;
    }

    case PROP_LENGTH: {
      uint32_t i;

      /* lws_spa_get_name() also gives the names lws discovered for open (NULL) slots */
      for(i = 0; i < s->info.count_params; i++)
        if(lws_spa_get_name(s->spa, i) == NULL)
          break;

      ret = JS_NewUint32(ctx, i);
      break;
    }
  }

  return ret;
}

static JSValue
lwsjs_spa_get_property(JSContext* ctx, JSValueConst this_val, JSAtom prop, JSValueConst receiver) {
  JSValue value = JS_UNDEFINED;

  if(prop > JS_ATOM_MAX_INT) {
    LWSSPA* s;
    const char* str;

    if(!(s = lwsjs_spa_data2(ctx, this_val)))
      return JS_EXCEPTION;

    if((str = lws_spa_get_string(s->spa, prop & JS_ATOM_MAX_INT)))
      value = JS_NewStringLen(ctx, str, lws_spa_get_length(s->spa, prop & JS_ATOM_MAX_INT));
  } else {
    LWSSPA* s;
    const char* name;
    BOOL found = FALSE;

    if(!(s = lwsjs_spa_data2(ctx, this_val)))
      return JS_EXCEPTION;

    if((name = JS_AtomToCString(ctx, prop))) {
      if(strcmp(name, "length")) {
        for(int i = 0; i < s->info.count_params; i++) {
          const char* pn = lws_spa_get_name(s->spa, i); /* declared, or discovered for an open slot */

          if(pn && !strcmp(pn, name)) {
            const char* str = lws_spa_get_string(s->spa, i);

            if(str)
              value = JS_NewStringLen(ctx, str, lws_spa_get_length(s->spa, i));

            found = TRUE;
            break;
          }
        }
      }

      JS_FreeCString(ctx, name);
    } else {
      /* JS_AtomToCString() fails for e.g. a Symbol-valued prop (Symbol.
         toStringTag, Symbol.iterator, ...) - not a param-name match either
         way, just clear whatever it threw and fall through to the proto
         lookup below like any other miss. */
      JS_FreeValue(ctx, JS_GetException(ctx));
    }

    if(!found) {
      JSValue proto = JS_GetPrototype(ctx, this_val);

      if(!JS_IsObject(proto))
        proto = JS_GetClassProto(ctx, lwsjs_spa_class_id);

      value = JS_GetPropertyInternal(ctx, proto, prop, this_val, 0);

      JS_FreeValue(ctx, proto);
    }
  }

  return value;
}

static void
lwsjs_spa_finalizer(JSRuntime* rt, JSValue val) {
  LWSSPA* s;

  if((s = JS_GetOpaque(val, lwsjs_spa_class_id))) {
    s->callbacks.ctx = NULL;

    /* frees the lwsac arena the spa itself lives in */
    if(s->spa)
      lws_spa_destroy(s->spa);

    lwsac_free(&s->sac);

    for(size_t i = 0; i < (sizeof(s->callbacks.on) / sizeof(JSValue)); i++)
      JS_FreeValueRT(rt, ((JSValue*)&s->callbacks)[i]);

    JS_FreeValueRT(rt, s->callbacks.this_obj);
    JS_FreeValueRT(rt, s->name);
    JS_FreeValueRT(rt, s->filename);
    js_free_rt(rt, (void*)s->info.param_names);

    js_free_rt(rt, s);
  }
}

static JSClassExoticMethods lws_spa_exotic_methods = {
    .get_property = lwsjs_spa_get_property,
};

static const JSClassDef lws_spa_class = {
    "LWSSPA",
    .finalizer = lwsjs_spa_finalizer,
    .exotic = &lws_spa_exotic_methods,
};

static const JSCFunctionListEntry lws_spa_proto_funcs[] = {
    JS_CFUNC_MAGIC_DEF("process", 1, lwsjs_spa_methods, METHOD_PROCESS),
    JS_CFUNC_MAGIC_DEF("finalize", 0, lwsjs_spa_methods, METHOD_FINALIZE),
    JS_CGETSET_MAGIC_DEF("paramNames", lwsjs_spa_get, 0, PROP_PARAMNAMES),
    JS_CGETSET_MAGIC_DEF("length", lwsjs_spa_get, 0, PROP_LENGTH),
    JS_PROP_STRING_DEF("[Symbol.toStringTag]", "LWSSPA", JS_PROP_CONFIGURABLE),
};

int
lwsjs_spa_init(JSContext* ctx, JSModuleDef* m) {
  JS_NewClassID(JS_GetRuntime(ctx), &lwsjs_spa_class_id);
  JS_NewClass(JS_GetRuntime(ctx), lwsjs_spa_class_id, &lws_spa_class);

  JSValue proto = JS_NewObjectProto(ctx, JS_NULL);
  JS_SetPropertyFunctionList(ctx, proto, lws_spa_proto_funcs, countof(lws_spa_proto_funcs));

  JSValue ctor = JS_NewCFunction2(ctx, lwsjs_spa_constructor, "LWSSPA", 1, JS_CFUNC_constructor, 0);
  JS_SetConstructor(ctx, ctor, proto);

  JS_SetClassProto(ctx, lwsjs_spa_class_id, proto);

  if(m)
    JS_SetModuleExport(ctx, m, "LWSSPA", ctor);
  else
    JS_FreeValue(ctx, ctor);

  return 0;
}
