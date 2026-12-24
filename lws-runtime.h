#ifndef QJS_LWS_RUNTIME_H
#define QJS_LWS_RUNTIME_H

#include <quickjs-compat.h>
#include <list.h>
#include <libwebsockets.h>

/* what lws.so keeps per JSRuntime, only its own thread uses the contents */
typedef struct LWSRuntime {
  struct list_head link; /* process-wide registry */
  JSRuntime* rt;
  struct list_head contexts; /* its LWSContexts, changed under the registry lock */
  uint32_t anchors;          /* one per JSContext using lws.so */
  uint32_t quiet;            /* nonzero: log lines must not call into JS */
  JSContext* log_ctx;        /* not referenced, cleared by its anchor */
  JSValue log_fn;            /* set while log_ctx is, marked by its anchor */
  lws_log_cx_t log_cx;       /* for log() without a socket or context */
} LWSRuntime;

/* emits one line: to the logLevel() handler of runtime, to stderr when runtime
   is NULL or has none */
typedef void LWSLogEmit(LWSRuntime* runtime, int level, const char* line);

/* assigns the class ids of the module, to be called before any class is
   registered. -1 with an exception when rt has given one of them away */
int lwsjs_runtime_class_ids(JSContext*);

/* record of rt, created on first use, NULL when out of memory */
LWSRuntime* lwsjs_runtime_get(JSRuntime*);
/* frees the record once no JSContext and no LWSContext uses it */
void lwsjs_runtime_release(LWSRuntime*);
/* ties the record to the lifetime of ctx, returns -1 on error */
int lwsjs_runtime_anchor(JSContext*);

/* points cx at runtime and the current level, then adds link to the contexts */
void lwsjs_runtime_add(LWSRuntime*, struct list_head* link, lws_log_cx_t* cx);
void lwsjs_runtime_remove(struct list_head* link);

/* the log level is process wide: every log context follows it */
void lwsjs_runtime_set_level(uint32_t);
uint32_t lwsjs_runtime_level(void);

/* handler of the runtime of ctx, a non-function removes it */
int lwsjs_runtime_set_log(JSContext*, JSValueConst fn);

/* true for the log contexts of this module */
int lwsjs_runtime_owns_cx(const lws_log_cx_t*);

/* the runtime a wsi logs for, NULL when it has no log context of ours */
LWSRuntime* lwsjs_runtime_of_wsi(struct lws*);

/* set once by lws.c */
extern LWSLogEmit* lwsjs_log_emit;

#endif
