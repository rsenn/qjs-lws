/**
 * @file js-utils.h
 */
#ifndef JS_UTILS_H
#define JS_UTILS_H

#include <quickjs-compat.h>
#include <cutils.h>

#define JS_CONSTANT(c) JS_PROP_INT64_DEF((#c), (c), JS_PROP_ENUMERABLE)

#define JS_CGETSET_MAGIC_FLAGS_DEF(prop_name, fgetter, fsetter, magic_num, flags) \
  { \
    .name = prop_name, .prop_flags = flags, .def_type = JS_DEF_CGETSET_MAGIC, .magic = magic_num, .u = {.getset = {.get = {.getter_magic = fgetter}, .set = {.setter_magic = fsetter}} } \
  }

typedef JSValue CClosureFunc(JSContext*, JSValueConst, int, JSValueConst[], int, void*);

JSValue js_function_prototype(JSContext*);
JSValue js_global_prototype(JSContext*, const char*);
JSValue js_typedarray_prototype(JSContext*);
BOOL js_has_prototype(JSContext* ctx, JSValueConst arg, JSValueConst proto);
BOOL js_is_arraybuffer(JSContext*, JSValueConst);
BOOL js_is_typedarray(JSContext*, JSValueConst);
BOOL js_is_view(JSContext*, JSValueConst);
JSValue js_arraybuffer_view(JSContext*, JSValueConst, size_t ofs, size_t len);
JSValue js_arraybuffer_ref(JSContext*, JSValueConst, void* ptr, size_t len);
JSValue js_iterator_get(JSContext*, JSValueConst);
JSValue js_iterator_next(JSContext*, JSValueConst, BOOL*);
BOOL js_has_property(JSContext*, JSValueConst, const char*);
BOOL js_has_property2(JSContext*, JSValueConst, const char*);
JSValue js_get_property(JSContext*, JSValueConst, const char*);
JSValue js_module_namespace_sync(JSContext*, const char*);
void js_error_print(JSContext*, JSValueConst);
JSValue js_fmt_pointer(JSContext*, void*, const char*);
JSValue js_new_size(JSContext*, size_t);
JSValue js_new_uint64(JSContext*, uint64_t);
JSValue js_new_int64(JSContext*, int64_t);
JSValue js_new_pointer(JSContext*, void*);
int js_to_size(JSContext*, size_t*, JSValueConst);
int js_to_pointer(JSContext*, void*, JSValueConst value);
BOOL js_array_length(JSContext*, JSValueConst, uint32_t*);
JSValue* to_valuearray(JSContext*, JSValueConst, size_t*);
char** to_stringarray(JSContext*, JSValueConst);
JSValue from_stringarray(JSContext* ctx, const char* const* strs);
void str_or_buf_property(const char**, const void**, unsigned int*, JSContext*, JSValueConst, const char*);
size_t get_offset_length(JSContext*, int, JSValueConst[], size_t, size_t*);
JSValue get_typedarray_buffer(JSContext*, JSValueConst, size_t* p_offset, size_t* p_length);
void* get_buffer(JSContext*, int, JSValueConst[], size_t*);
JSValue js_function_cclosure(JSContext*, CClosureFunc*, int length, int magic, void* opaque, void (*opaque_finalize)(void*));
JSValue js_invoke_deferred(JSContext*, JSValueConst obj, const char* method_name, int argc, JSValueConst argv[]);

static inline BOOL
js_object_same(JSValueConst a, JSValueConst b) {
  if(!JS_IsObject(a) || !JS_IsObject(b))
    return FALSE;

  return JS_VALUE_GET_PTR(a) == JS_VALUE_GET_PTR(b);
}

static inline BOOL
is_nullish(JSValueConst val) {
  return JS_IsNull(val) || JS_IsUndefined(val);
}

static inline int32_t
to_int32(JSContext* ctx, JSValueConst val) {
  int32_t i = -1;
  JS_ToInt32(ctx, &i, val);
  return i;
}

static inline int32_t
to_int32free(JSContext* ctx, JSValueConst val) {
  int32_t i = to_int32(ctx, val);
  JS_FreeValue(ctx, val);
  return i;
}

static inline uint32_t
to_uint32(JSContext* ctx, JSValueConst val) {
  uint32_t i = -1;
  JS_ToUint32(ctx, &i, val);
  return i;
}

static inline uint32_t
to_uint32free(JSContext* ctx, JSValueConst val) {
  uint32_t i = to_uint32(ctx, val);
  JS_FreeValue(ctx, val);
  return i;
}

static inline uint32_t
to_uint32free_default(JSContext* ctx, JSValueConst val, uint32_t def) {
  if(JS_IsNumber(val))
    return to_uint32free(ctx, val);

  JS_FreeValue(ctx, val);
  return def;
}

static inline int64_t
to_int64(JSContext* ctx, JSValueConst val) {
  int64_t i = -1;
  JS_ToInt64Ext(ctx, &i, val);
  return i;
}

static inline int64_t
to_int64free(JSContext* ctx, JSValueConst val) {
  int64_t i = to_int64(ctx, val);
  JS_FreeValue(ctx, val);
  return i;
}

static inline size_t
to_size(JSContext* ctx, JSValueConst val) {
  size_t i = -1;
  js_to_size(ctx, &i, val);
  return i;
}

static inline size_t
to_sizefree(JSContext* ctx, JSValueConst val) {
  size_t i = to_size(ctx, val);
  JS_FreeValue(ctx, val);
  return i;
}
static inline char*
to_string(JSContext* ctx, JSValueConst value) {
  if(is_nullish(value))
    return 0;

  const char* s = JS_ToCString(ctx, value);
  char* x = js_strdup(ctx, s);
  JS_FreeCString(ctx, s);
  return x;
}

static inline char*
to_stringlen(JSContext* ctx, size_t* lenp, JSValueConst value) {
  if(is_nullish(value))
    return 0;

  size_t len = 0;
  const char* s = JS_ToCStringLen(ctx, &len, value);
  char* x = js_strndup(ctx, s, len);
  JS_FreeCString(ctx, s);

  if(lenp)
    *lenp = len;

  return x;
}

static inline char*
to_stringfree(JSContext* ctx, JSValue value) {
  char* s = to_string(ctx, value);
  JS_FreeValue(ctx, value);
  return s;
}

static inline char*
to_stringfree_default(JSContext* ctx, JSValue value, const char* def) {
  if(JS_IsUndefined(value) || JS_IsNull(value) || JS_IsException(value) || JS_IsUninitialized(value))
    return js_strdup(ctx, def);

  return to_stringfree(ctx, value);
}

static inline char**
to_stringarrayfree(JSContext* ctx, JSValue val) {
  char** ret = to_stringarray(ctx, val);
  JS_FreeValue(ctx, val);
  return ret;
}

static inline BOOL
to_boolfree(JSContext* ctx, JSValue value) {
  BOOL b = JS_ToBool(ctx, value);
  JS_FreeValue(ctx, value);
  return b;
}

static inline JSValue
global_get(JSContext* ctx, const char* name) {
  JSValue global_obj = JS_GetGlobalObject(ctx);
  JSValue ret = JS_GetPropertyStr(ctx, global_obj, name);
  JS_FreeValue(ctx, global_obj);
  return ret;
}

static inline void
str_free(JSContext* ctx, char** pptr) {
  if(*pptr) {
    js_free(ctx, *pptr);
    *pptr = 0;
  }
}

static inline void
str_replace(JSContext* ctx, const char** pptr, char* str) {
  char** pp = (char**)pptr;
  str_free(ctx, pp);
  *pp = str;
}

static inline void
str_property(const char** pptr, JSContext* ctx, JSValueConst obj, const char* name) {
  if(js_has_property2(ctx, obj, name))
    str_replace(ctx, pptr, to_stringfree(ctx, js_get_property(ctx, obj, name)));
}

static inline JSValue
ptr_obj(JSContext* ctx, void* obj) {
  return obj ? JS_DupValue(ctx, JS_MKPTR(JS_TAG_OBJECT, obj)) : JS_NULL;
}

static inline void*
obj_ptr(JSContext* ctx, JSValueConst obj) {
  return JS_VALUE_GET_PTR(JS_DupValue(ctx, obj));
}

static inline void
obj_free(JSRuntime* rt, void* obj) {
  JS_FreeValueRT(rt, JS_MKPTR(JS_TAG_OBJECT, obj));
}

#endif /* defined JS_UTILS_H */
