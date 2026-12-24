#ifndef QJS_LWS_VHOST_H
#define QJS_LWS_VHOST_H

#include <quickjs-compat.h>
#include <list.h>
#include <libwebsockets.h>

struct lws_protocol_vhost_options* lwsjs_vhost_option_from(JSContext*, JSValueConst);
struct lws_protocol_vhost_options* lwsjs_vhost_options_from(JSContext*, JSValueConst);
struct lws_protocol_vhost_options* lwsjs_vhost_options_fromfree(JSContext*, JSValue);
void lwsjs_vhost_options_free(JSRuntime*, struct lws_protocol_vhost_options*);

typedef struct {
  struct lws_vhost* vho;
  struct lws_context_creation_info info;
  struct list_head link; /* LWSContext.vhosts */
} LWSVhost;

extern JSClassID lwsjs_vhost_class_id;

int lwsjs_vhost_init(JSContext*, JSModuleDef*);
JSValue lws_vhost_object(JSContext*, struct lws_vhost*);
void lwsjs_vhosts_detach(struct list_head*);
void lwsjs_vhosts_release(JSRuntime*, struct list_head*);

static inline LWSVhost*
lwsjs_vhost_data(JSValueConst value) {
  return JS_GetOpaque(value, lwsjs_vhost_class_id);
}

static inline LWSVhost*
lwsjs_vhost_data2(JSContext* ctx, JSValueConst value) {
  return JS_GetOpaque2(ctx, value, lwsjs_vhost_class_id);
}

static inline struct lws_vhost*
lws_vhost_data(JSValueConst value) {
  LWSVhost* lws;

  if((lws = lwsjs_vhost_data(value)))
    return lws->vho;

  return 0;
}

#endif /* define QJS_LWS_VHOST_H */
