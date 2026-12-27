#include "lws.h"
#include "lws-context.h"
#include "lws-runtime.h"

/* the registry is the only state shared between threads: never call into JS
   while holding its lock, an allocation can run a finalizer that takes it */
#ifdef _WIN32
#include <windows.h>
static SRWLOCK registry_lock = SRWLOCK_INIT;
#define REGISTRY_LOCK() AcquireSRWLockExclusive(&registry_lock)
#define REGISTRY_UNLOCK() ReleaseSRWLockExclusive(&registry_lock)
#else
#include <pthread.h>
static pthread_mutex_t registry_lock = PTHREAD_MUTEX_INITIALIZER;
#define REGISTRY_LOCK() pthread_mutex_lock(&registry_lock)
#define REGISTRY_UNLOCK() pthread_mutex_unlock(&registry_lock)
#endif

static struct list_head registry = LIST_HEAD_INIT(registry);
static uint32_t log_level = LLL_USER | LLL_ERR;

LWSLogEmit* lwsjs_log_emit;

static JSClassID anchor_class_id;

extern JSClassID lwsjs_vhost_class_id, lwsjs_socket_class_id, lwsjs_spa_class_id, lwsjs_inflate_class_id, lwsjs_sockaddr46_class_id, lwsjs_x509_class_id, lwsjs_view_class_id, lwsjs_buffer_class_id,
    js_cclosure_class_id;

/* id and class name of every class of the module */
static const struct {
  JSClassID* id;
  const char* name;
} classes[] = {
    {&anchor_class_id, "LWSAnchor"},
    {&js_cclosure_class_id, "JSCClosure"},
    {&lwsjs_context_class_id, "LWSContext"},
    {&lwsjs_vhost_class_id, "LWSVhost"},
    {&lwsjs_socket_class_id, "LWSSocket"},
    {&lwsjs_sockaddr46_class_id, "LWSSockAddr46"},
    {&lwsjs_view_class_id, "View"},
    {&lwsjs_buffer_class_id, "Buffer"},
    {&lwsjs_spa_class_id, "LWSSPA"},
    {&lwsjs_inflate_class_id, "LWSInflate"},
#ifdef LWS_WITH_TLS
    {&lwsjs_x509_class_id, "X509Certificate"},
#endif
};

#ifdef QUICKJS_NG
/* true when id is a class of rt, but not the one called name */
static BOOL
class_id_taken(JSContext* ctx, JSClassID id, const char* name) {
  JSRuntime* rt = JS_GetRuntime(ctx);

  if(!JS_IsRegisteredClass(rt, id))
    return FALSE;

  JSAtom atom = JS_GetClassName(rt, id);
  const char* s = JS_AtomToCString(ctx, atom);
  BOOL ret = !s || strcmp(s, name);

  JS_FreeCString(ctx, s);
  JS_FreeAtom(ctx, atom);
  return ret;
}
#endif

int
lwsjs_runtime_class_ids(JSContext* ctx) {
  JSRuntime* rt = JS_GetRuntime(ctx);
  size_t i;

  REGISTRY_LOCK();

#ifdef QUICKJS_NG
  /* ng counts class ids per runtime and does not count the ones passed in:
     take ids of rt until ours are behind its counter */
  JSClassID highest = 0, scratch = 0;

  for(i = 0; i < countof(classes); i++)
    highest = MAX(highest, *classes[i].id);

  while(scratch < highest) {
    scratch = 0;
    JS_NewClassID(rt, &scratch);
  }
#endif

  for(i = 0; i < countof(classes); i++)
    JS_NewClassID(rt, classes[i].id);

  REGISTRY_UNLOCK();

#ifdef QUICKJS_NG
  for(i = 0; i < countof(classes); i++)
    if(class_id_taken(ctx, *classes[i].id, classes[i].name)) {
      JS_ThrowInternalError(ctx, "lws.so: class id %u is taken by another module", (unsigned)*classes[i].id);
      return -1;
    }
#endif

  return 0;
}

/* emit function of every log context of ours, opaque is its LWSRuntime */
static void
emit_cx(lws_log_cx_t* cx, int level, const char* line, size_t len) {
  lwsjs_log_emit(cx->opaque, level, line);
}

static void
log_cx_init(lws_log_cx_t* cx, LWSRuntime* lr) {
  cx->u.emit_cx = emit_cx;
  cx->opaque = lr;
  cx->lll_flags = log_level | LLLF_LOG_CONTEXT_AWARE;
}

static LWSRuntime*
runtime_find(JSRuntime* rt) {
  struct list_head* el;

  list_for_each(el, &registry) {
    LWSRuntime* lr = list_entry(el, LWSRuntime, link);

    if(lr->rt == rt)
      return lr;
  }

  return 0;
}

/* A record filed under a runtime that has no anchor class yet belonged to an
   earlier one at that address. It is left allocated, the objects which that
   runtime leaked still point to it */
static void
runtime_forget(JSRuntime* rt) {
  LWSRuntime* lr;

  REGISTRY_LOCK();

  if((lr = runtime_find(rt)))
    list_del(&lr->link);

  REGISTRY_UNLOCK();
}

LWSRuntime*
lwsjs_runtime_get(JSRuntime* rt) {
  LWSRuntime* lr;

  REGISTRY_LOCK();

  if(!(lr = runtime_find(rt)) && (lr = js_mallocz_rt(rt, sizeof(LWSRuntime)))) {
    lr->rt = rt;
    lr->log_fn = JS_UNDEFINED;
    init_list_head(&lr->contexts);
    log_cx_init(&lr->log_cx, lr);
    list_add_tail(&lr->link, &registry);
  }

  REGISTRY_UNLOCK();
  return lr;
}

void
lwsjs_runtime_release(LWSRuntime* lr) {
  if(lr->anchors || !list_empty(&lr->contexts))
    return;

  REGISTRY_LOCK();
  list_del(&lr->link);
  REGISTRY_UNLOCK();

  js_free_rt(lr->rt, lr);
}

void
lwsjs_runtime_add(LWSRuntime* lr, struct list_head* link, lws_log_cx_t* cx) {
  REGISTRY_LOCK();
  log_cx_init(cx, lr);
  list_add_tail(link, &lr->contexts);
  REGISTRY_UNLOCK();
}

void
lwsjs_runtime_remove(struct list_head* link) {
  REGISTRY_LOCK();
  list_del(link);
  REGISTRY_UNLOCK();
}

void
lwsjs_runtime_set_level(uint32_t level) {
  struct list_head *el, *c;

  REGISTRY_LOCK();
  log_level = level;

  list_for_each(el, &registry) {
    LWSRuntime* lr = list_entry(el, LWSRuntime, link);

    lr->log_cx.lll_flags = level | LLLF_LOG_CONTEXT_AWARE;

    list_for_each(c, &lr->contexts) { list_entry(c, LWSContext, link)->log_cx.lll_flags = level | LLLF_LOG_CONTEXT_AWARE; }
  }

  REGISTRY_UNLOCK();
}

uint32_t
lwsjs_runtime_level(void) {
  return log_level;
}

int
lwsjs_runtime_owns_cx(const lws_log_cx_t* cx) {
  return cx && (cx->lll_flags & LLLF_LOG_CONTEXT_AWARE) && cx->u.emit_cx == emit_cx;
}

LWSRuntime*
lwsjs_runtime_of_wsi(struct lws* wsi) {
  lws_log_cx_t* cx = wsi ? lwsl_wsi_get_cx(wsi) : 0;

  return lwsjs_runtime_owns_cx(cx) ? cx->opaque : 0;
}

/* The anchor is an object in the class prototype slot of a private class: one
   per JSContext, out of reach of scripts, finalized with its context. */
typedef struct {
  LWSRuntime* runtime;
  JSContext* ctx;
} LWSAnchor;


static void
anchor_finalizer(JSRuntime* rt, JSValue val) {
  LWSAnchor* a;

  if(!(a = JS_GetOpaque(val, anchor_class_id)))
    return;

  LWSRuntime* lr = a->runtime;

  if(lr->log_ctx == a->ctx) {
    JSValue fn = lr->log_fn;

    lr->log_ctx = 0;
    lr->log_fn = JS_UNDEFINED;
    JS_FreeValueRT(rt, fn);
  }

  --lr->anchors;
  js_free_rt(rt, a);
  lwsjs_runtime_release(lr);
}

static void
anchor_mark(JSRuntime* rt, JSValueConst val, JS_MarkFunc* mark_func) {
  LWSAnchor* a;

  if((a = JS_GetOpaque(val, anchor_class_id)) && a->runtime->log_ctx == a->ctx)
    JS_MarkValue(rt, a->runtime->log_fn, mark_func);
}

static const JSClassDef anchor_class = {
    .class_name = "LWSAnchor",
    .finalizer = anchor_finalizer,
    .gc_mark = anchor_mark,
};

int
lwsjs_runtime_anchor(JSContext* ctx) {
  JSRuntime* rt = JS_GetRuntime(ctx);

  JS_NewClassID(rt, &anchor_class_id);

  if(!JS_IsRegisteredClass(rt, anchor_class_id)) {
    if(JS_NewClass(rt, anchor_class_id, &anchor_class))
      return -1;

    runtime_forget(rt);
  }

  JSValue obj = JS_GetClassProto(ctx, anchor_class_id);
  BOOL exists = JS_GetOpaque(obj, anchor_class_id) != 0;

  JS_FreeValue(ctx, obj);

  if(exists)
    return 0;

  LWSRuntime* lr = lwsjs_runtime_get(rt);
  LWSAnchor* a = lr ? js_malloc(ctx, sizeof(LWSAnchor)) : 0;

  if(!a)
    return -1;

  obj = JS_NewObjectProtoClass(ctx, JS_NULL, anchor_class_id);

  if(JS_IsException(obj)) {
    js_free(ctx, a);
    return -1;
  }

  a->runtime = lr;
  a->ctx = ctx;
  ++lr->anchors;
  JS_SetOpaque(obj, a);
  JS_SetClassProto(ctx, anchor_class_id, obj);
  return 0;
}

int
lwsjs_runtime_set_log(JSContext* ctx, JSValueConst fn) {
  LWSRuntime* lr;

  if(lwsjs_runtime_anchor(ctx) || !(lr = lwsjs_runtime_get(JS_GetRuntime(ctx))))
    return -1;

  JSValue old = lr->log_fn;

  if(JS_IsFunction(ctx, fn)) {
    lr->log_fn = JS_DupValue(ctx, fn);
    lr->log_ctx = ctx;
  } else {
    lr->log_fn = JS_UNDEFINED;
    lr->log_ctx = 0;
  }

  JS_FreeValue(ctx, old);
  return 0;
}
