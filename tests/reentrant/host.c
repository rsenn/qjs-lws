/*
 * host.c: lws.so in two JSContexts of one thread, which no script can set up.
 *
 *   host context|runtime DIR PORT
 *
 * The second context shares the runtime of the first or gets its own. DIR
 * holds check.js and cert.pem, lws.so is loaded from the current directory.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <quickjs.h>
#include <quickjs-libc.h>

static JSRuntime*
new_runtime(void) {
  JSRuntime* rt = JS_NewRuntime();

  js_std_init_handlers(rt);
  JS_SetModuleLoaderFunc2(rt, 0, js_module_loader, js_module_check_attributes, 0);
  return rt;
}

static void
free_runtime(JSRuntime* rt) {
  js_std_free_handlers(rt);
  JS_FreeRuntime(rt);
}

static JSContext*
new_context(JSRuntime* rt) {
  JSContext* ctx = JS_NewContext(rt);

  js_std_add_helpers(ctx, 0, 0);
  js_init_module_std(ctx, "std");
  js_init_module_os(ctx, "os");
  return ctx;
}

/* evaluates src and runs the event loop until it is idle */
static void
eval(JSContext* ctx, const char* src, const char* name, int flags) {
  JSValue ret = JS_Eval(ctx, src, strlen(src), name, flags);

  if(JS_IsException(ret))
    js_std_dump_error(ctx);

  JS_FreeValue(ctx, ret);
  js_std_loop(ctx);
}

/* evaluates dir/check.js, named without dir so it imports ./lws.so */
static int
load_check(JSContext* ctx, const char* dir) {
  char path[4096];
  size_t len;
  uint8_t* src;

  snprintf(path, sizeof(path), "%s/check.js", dir);

  if(!(src = js_load_file(ctx, &len, path))) {
    perror(path);
    return -1;
  }

  eval(ctx, (const char*)src, "check.js", JS_EVAL_TYPE_MODULE);
  js_free(ctx, src);
  return 0;
}

static void
run(JSContext* ctx, const char* tag, int port, const char* dir) {
  char code[4352];

  snprintf(code, sizeof(code), "run('%s', %d, '%s/cert.pem')", tag, port, dir);
  eval(ctx, code, "<host>", JS_EVAL_TYPE_GLOBAL);
}

static int
passed(JSContext* ctx) {
  JSValue global = JS_GetGlobalObject(ctx);
  JSValue val = JS_GetPropertyStr(ctx, global, "passed");
  int32_t n = 0;

  JS_ToInt32(ctx, &n, val);
  JS_FreeValue(ctx, val);
  JS_FreeValue(ctx, global);
  return n;
}

int
main(int argc, char** argv) {
  if(argc != 4) {
    fprintf(stderr, "usage: %s context|runtime DIR PORT\n", argv[0]);
    return 2;
  }

  const char* dir = argv[2];
  int port = atoi(argv[3]), own = !strcmp(argv[1], "runtime"), n;
  JSRuntime* rt = new_runtime();
  JSRuntime* rt2 = own ? new_runtime() : rt;
  JSContext* first = new_context(rt);

  if(load_check(first, dir))
    return 2;

  JSContext* second = new_context(rt2);

  if(load_check(second, dir))
    return 2;

  run(first, "first, after the second imported", port, dir);
  run(second, "second", port + 1, dir);
  n = passed(second);
  JS_FreeContext(second);

  if(own)
    free_runtime(rt2);

  run(first, "first, after the second is gone", port + 2, dir);
  n += passed(first);
  JS_FreeContext(first);
  free_runtime(rt);

  return n == 3 ? 0 : 1;
}
