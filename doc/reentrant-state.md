# Re-entrant state: more than one runtime per process

Status: **phases 1, 2 and 6 implemented** (2026-12-24); 3 to 5 open. The next
section and rows 1 to 3 and 9 of the inventory describe the state before.

## Goal

`lws.so` must work when one process holds several `JSContext`s or `JSRuntime`s,
on one thread or on several (`os.Worker` creates its own runtime). The native
modules keep state in C statics that the first or the last user wins.

## What was broken before phase 1

Confirmed with the vanilla engine, `build/x86_64-linux-gnu`:

| Test | Result |
|---|---|
| `os.Worker` imports `lws.so`, calls `ctx.schedule()` (main thread did so first) | `typeof timer.cancel` is `object` in the worker, `function` in main |
| C host: HTTP server in a runtime, no runtime before it | serves a `curl` request, timer fires |
| C host: the same server in a second runtime | `curl` cannot connect (rc 7), no callback, no timer, the event loop just ends |
| C host: import in a second context (or runtime), then use the first again | `new View(buf) instanceof View` is `false` in the first |

A JS-only reproduction of the first row, saved as `w.js` and run with
`QUICKJS_MODULE_PATH=<build dir> qjsm w.js`:

```js
import * as os from 'os';
import { LWSContext } from 'lws.so';
const t = () => {
  const c = new LWSContext({ protocols: [{ name: 'http', callback() { return 0; } }] });
  const r = typeof c.schedule(() => {}, 10).cancel;
  c.destroy();
  return r;
};
if(os.Worker.parent) os.Worker.parent.postMessage(t());
else { console.log('main:', t()); const w = new os.Worker('./w.js'); w.onmessage = e => { console.log('worker:', e.data); w.onmessage = null; }; }
```

The bug is hidden if main and worker load two different copies of `lws.so`
(each copy has its own statics).

## Inventory of writable static state

Obtained from `grep` over the root `*.c`/`*.h` files (all native module code)
and checked against the `.data`/`.bss` symbols of the built objects.
`iohandler.c`, `lws-epoll.c`, `lws-mount.c`, `lws-crypto.c`, `lws-tcpinfo.c`
have none.

| # | State | Where | Belongs to | Problem |
|---|---|---|---|---|
| 1 | `js_cclosure_class_id` | `js-utils.c:574` | runtime (registration) | class registered only while the id is 0, so only the first runtime has it. Breaks service tick, pollfd handlers, timers, epoll, protocol callbacks from C. **Confirmed.** |
| 2 | `lwsjs_{view,buffer}_{proto,ctor}` | `lws-buffer.c:12` | context | last init wins. **Confirmed** (View). |
| 3 | `lwsjs_{sockaddr46,spa,x509,vhost}_{proto,ctor}` | `lws-sockaddr46.c:8`, `lws-spa.c:9`, `lws-tls.c:290`, `lws-vhost.c:155` | context | same as 2 (from reading). |
| 4 | `lwsjs_log_ctx`, `lwsjs_log_fn`, `lwsjs_loglevel` | `lws.c:20-25` | context / thread | `logLevel(n)` in runtime B frees A's context and function through B's `ctx`; a log from B's loop calls A's function. Setting a second function leaks the first and a context reference (from reading). |
| 5 | `context_list` | `lws-context.c:709` | process | add/remove are locked, the three iterations (`:801`, `:827`, `:866`) are not; the lock is empty on Windows; the lazy `init_list_head` races. |
| 6 | `socket_id` | `lws-socket.c:67` | process | unsynchronized `++` across threads. |
| 7 | `callback_asyncdns_system_vhost` | `lws-context.c:1481` | process | **benign**: lws copies the protocol table per vhost and every context stores the same library function pointer. |
| 8 | 9 `JSClassID`s | context, vhost, socket, spa, sockaddr46, x509, view, buffer, closure | engine dependent | vanilla: allocator is process wide, fine. quickjs-ng: allocator is per runtime, see below. |
| 9 | class defs, exotic table, name tables | several | — | never written; only need `const`. |

The static `JSValue`s of rows 2 and 3 also hold references that nobody
releases. The `quickjs` build used here did not abort even on a deliberate
leak, so clean `JS_FreeRuntime` in these tests proves nothing; an
assert-enabled build would be expected to fail `list_empty(&rt->gc_obj_list)`.

### quickjs-ng (`-DQUICKJS_ENGINE=ng`), from reading, not tested

`JS_NewClassID(rt, &id)` with a nonzero `id` returns it without advancing the
allocator of `rt`. In a second runtime our preassigned ids are therefore still
free for other modules, which can end up with the same id. Two threads doing
the first allocation at once can also disagree about the value.

### Outside this module

libwebsockets itself has process-wide state: the default log context and emit
function set by `lws_set_log_level()`, and unguarded static buffers and
duplicate counters in `__lws_logv()`. `LWS_LOG_THREADED` covers only one of
those buffers. Concurrent logging from two threads can garble lines; that
stays an upstream limitation.

## Design

Rules: put state where QuickJS already keeps per-runtime or per-context data,
and add a struct of our own only for what is left.

1. **cclosure class**: replace the `id == 0` test with "not yet registered in
   this runtime": `JS_NewClassID()` always (it keeps a nonzero id), then
   `JS_NewClass()` if `!JS_IsRegisteredClass(rt, id)`. This is complete on
   vanilla only: on ng another module may hold the id already, so the closures
   would silently get its class until phase 5.
2. **Prototypes**: `JS_SetClassProto()` at init, `JS_GetClassProto()` at use,
   as `LWSContext` and `LWSSocket` already do. Delete the static `proto`/`ctor`
   values. A `LWSSockAddr46` is an `ArrayBuffer` with a changed prototype, so it
   has no opaque pointer to test: register its prototype as the class prototype,
   take the ctor from `proto.constructor` for `instanceof`, and move the body of
   the constructor into a helper that takes the prototype, called by the
   constructor and by the C callers.
3. **Per-runtime record** (rows 4 and 5):

   ```c
   typedef struct {
     struct list_head link;   /* process registry, the only locked list */
     JSRuntime* rt;
     struct list_head contexts;
     uint32_t anchors;        /* one per JSContext that imported lws.so */
     JSContext* log_ctx;      /* not referenced, cleared by its anchor */
     JSValue log_fn;          /* marked by the anchor */
   } LWSRuntime;
   ```

   Looked up by `rt` under a mutex (`CRITICAL_SECTION` or `SRWLOCK` on
   Windows), created on first use.

   Teardown owner: module init creates an *anchor*, an object of a private
   class, and keeps it in a hidden property of a class prototype of that
   context. Its `gc_mark` marks `log_fn`; its finalizer clears `log_ctx` and
   `log_fn` if they belong to its context. The record is freed when `anchors`
   and `contexts` are both empty, so a later runtime at the same address never
   finds a stale one. `log_ctx` is no longer taken with `JS_DupContext()`.
   Only the owning thread touches the contents, so iterating
   `contexts` needs no lock. Do not hold the registry lock across JS calls: an
   allocation can run a finalizer that takes it again.
   `JS_SetRuntimeOpaque()` is not available, `quickjs-libc` uses it.
4. **socket_id**: stays process wide, incremented atomically. Ids stay unique.
5. **Logging**: give each `LWSContext` its own `info.log_cx` with a context
   aware emit function whose `opaque` names the runtime, so lines of a context
   reach the handler of its runtime. Lines without a context go to the default
   stderr emitter, not to any JS handler. `logLevel()` still calls
   `lws_set_log_level()` for the process default.
6. **Row 7**: leave as is, add the reason as a comment.

The `LWSSPA` exotic table of row 9 stays writable, `JSClassDef.exotic` is not a
`const` pointer.

## Phases

Each phase is one commit with its `ChangeLog` entry, and removes its `BUGS`
entry.

| Phase | Change | Verify |
|---|---|---|
| 1 (done) | cclosure class per runtime | the worker script above prints `function` twice; a server in a second runtime answers `curl` |
| 2 (done) | class prototypes, no static `JSValue`s | `View`, `Buffer`, `LWSSockAddr46`, `LWSSPA`, `LWSVhost`, `X509Certificate`: `instanceof` true in two contexts and two runtimes, after importing in the other |
| 3 | `LWSRuntime` record, locked registry, atomic `socket_id` | main and worker create and destroy contexts and read `LWSContext.contexts` in a loop, under `-fsanitize=thread`; set a log handler, free the runtime, create a new one: no stale handler, no leak with a `DUMP_LEAKS` quickjs |
| 4 | logging per runtime | `logLevel(n, fn)` in a worker does not replace main's handler; each receives its own lines |
| 5 | quickjs-ng class ids | build with ng; register a dummy class first in runtime B, then import |
| 6 (done) | `const` on row 9 | builds |

Phase 1 comes first: without it a second runtime cannot serve at all.

Tests: `tests/unittests/test-worker-reentrant.js` for the thread cases (no C
needed). `tests/reentrant/` covers the same-thread cases: a C host running two
contexts, in one runtime or in two, built and registered with ctest by CMake
(shared module, vanilla engine).

## Open questions

- Is a process-wide log **level** acceptable? A per-context `log_cx` has its
  own flags, so a per-runtime level is possible but changes what
  `logLevel(n)` means for contexts created earlier.
- quickjs-ng: reserve our id range in each new runtime (call `JS_NewClassID`
  on a scratch variable until it passes our highest id, then fail the import
  if one of our ids already names another class), or keep the ids in the
  `LWSRuntime` record and look them up at each `JS_GetOpaque()`? The first is
  preferred, the second costs a lookup per method call.
- Lines without an lws context would no longer reach the `logLevel()` handler.
  If they must, the handler has to be chosen per thread, which is ambiguous with
  two runtimes on one thread.
- Should contexts in one runtime but different `JSContext`s see each other in
  `LWSContext.contexts`, as today?
