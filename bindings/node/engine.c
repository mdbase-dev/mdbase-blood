// Thin Node-API transport for the generated Blood C ABI. The same binding
// serves records, histories and replicas. No JSON parser lives on this side.
#define NAPI_VERSION 8
#include <node_api.h>
#include "mdbase.h"
#include <stdlib.h>
#include <string.h>

#define MAX_REPLY ((size_t)256 * 1024 * 1024)
#define MAX_REQUEST ((size_t)128 * 1024 * 1024 + 58)
typedef struct Handle Handle;
typedef struct { Handle *head; } Owner;
struct Handle { Owner *owner; Handle *next, *prev; uint64_t id; };
typedef struct { const uint8_t *data; size_t length; } Input;
static const napi_type_tag tag = {UINT64_C(0x7209833d979644f7), UINT64_C(0xa485a36742241a08)};

static napi_value error(napi_env env, const char *message) {
    napi_throw_error(env, "ERR_MDBASE", message);
    return NULL;
}
static napi_value bad(napi_env env) {
    napi_throw_type_error(env, "ERR_MDBASE_ARGUMENT", "Expected a local session or unshared Uint8Array");
    return NULL;
}
static bool input(napi_env env, napi_value bytes, Input *in) {
    napi_typedarray_type type;
    napi_value array;
    bool typed, plain, detached;
    void *data;
    size_t n;
    if (napi_is_typedarray(env, bytes, &typed) != napi_ok || !typed ||
        napi_get_typedarray_info(env, bytes, &type, &n, &data, &array, NULL) != napi_ok ||
        type != napi_uint8_array || n > MAX_REQUEST ||
        napi_is_arraybuffer(env, array, &plain) != napi_ok || !plain ||
        napi_is_detached_arraybuffer(env, array, &detached) != napi_ok || detached) return false;
    in->data = data;
    in->length = n;
    return true;
}

static napi_value deliver(napi_env env, uint8_t *bytes, size_t n) {
    napi_value value;
    napi_status rc = napi_create_buffer_copy(env, n, bytes, NULL, &value);
    free(bytes);
    return rc == napi_ok ? value : error(env, "Cannot copy Blood reply");
}

typedef uint64_t (*Render)(const uint8_t *, size_t, uint8_t *, size_t);
static napi_value render(napi_env env, napi_callback_info info, Render operation) {
    napi_value arg;
    size_t argc = 1;
    Input in;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok ||
        argc != 1 || !input(env, arg, &in)) return bad(env);
    size_t capacity = in.length + 4096;
    uint8_t *bytes = malloc(capacity);
    if (!bytes) return error(env, "Cannot allocate output");
    uint64_t size = operation(in.data, in.length, bytes, capacity);
    if (!size || size > MAX_REPLY) {
        free(bytes);
        return error(env, "Rejected Blood input or reply too large");
    }
    if (size > capacity) {
        free(bytes);
        bytes = malloc((size_t)size);
        if (!bytes) return error(env, "Cannot allocate output");
        if (operation(in.data, in.length, bytes, (size_t)size) != size) {
            free(bytes);
            return error(env, "Blood output size changed on retry");
        }
    }
    return deliver(env, bytes, (size_t)size);
}
static napi_value replay(napi_env env, napi_callback_info info) {
    return render(env, info, mdbase_replay);
}
static napi_value zip(napi_env env, napi_callback_info info) {
    return render(env, info, mdbase_backup_zip);
}

// One owner per environment, on its own Node thread. Explicit close, GC and
// environment shutdown can happen in any order. Only one can retire a handle.
static bool retire(Handle *h) {
    if (!h->owner) return true;
    if (h->prev) h->prev->next = h->next;
    else h->owner->head = h->next;
    if (h->next) h->next->prev = h->prev;
    h->owner = NULL;
    return mdbase_session_close(h->id);
}
static void cleanup(void *data) {
    Owner *owner = data;
    while (owner->head) retire(owner->head);
    blood_thread_leave();
    free(owner);
}
static void finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    retire(data);
    free(data);
}
static napi_value open_session(napi_env env, napi_callback_info info) {
    napi_value value;
    void *data;
    if (napi_get_cb_info(env, info, NULL, NULL, NULL, &data) != napi_ok ||
        napi_create_object(env, &value) != napi_ok ||
        napi_type_tag_object(env, value, &tag) != napi_ok) return error(env, "Cannot create session");
    Owner *owner = data;
    Handle *h = calloc(1, sizeof(*h));
    if (!h) return error(env, "Cannot allocate session");
    h->id = mdbase_session_new();
    if (!h->id) {
        free(h);
        return error(env, "Blood refused a new session");
    }
    h->owner = owner;
    h->next = owner->head;
    if (h->next) h->next->prev = h;
    owner->head = h;
    if (napi_wrap(env, value, h, finalize, NULL, NULL) != napi_ok) {
        finalize(env, h, NULL);
        return error(env, "Cannot retain session");
    }
    return value;
}
static Handle *handle(napi_env env, napi_value value) {
    bool valid;
    void *data;
    napi_valuetype type;
    if (napi_typeof(env, value, &type) != napi_ok || type != napi_object ||
        napi_check_object_type_tag(env, value, &tag, &valid) != napi_ok || !valid ||
        napi_unwrap(env, value, &data) != napi_ok) return NULL;
    return data;
}
static napi_value close_session(napi_env env, napi_callback_info info) {
    napi_value arg, missing;
    size_t argc = 1;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1) return bad(env);
    Handle *h = handle(env, arg);
    if (!h) return bad(env);
    if (!retire(h)) return error(env, "Cannot close Blood session");
    napi_get_undefined(env, &missing);
    return missing;
}
static napi_value command(napi_env env, napi_callback_info info) {
    napi_value args[2];
    size_t argc = 2;
    Input in;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok ||
        argc != 2 || !input(env, args[1], &in)) return bad(env);
    Handle *h = handle(env, args[0]);
    if (!h) return bad(env);
    if (!h->owner) return error(env, "Session is closed");
    // A mutating command must run exactly once, regardless of output size.
    uint64_t n = mdbase_session_command(h->id, in.data, in.length);
    if (!n || n > MAX_REPLY) {
        retire(h);
        return error(env, "Blood rejected command or reply too large");
    }
    uint8_t *out = malloc((size_t)n);
    if (!out || mdbase_session_output(h->id, out, (size_t)n) != n) {
        free(out);
        retire(h);
        return error(env, "Cannot read Blood session reply");
    }
    return deliver(env, out, (size_t)n);
}

NAPI_MODULE_INIT() {
    Owner *owner = calloc(1, sizeof(*owner));
    if (!owner) return error(env, "Cannot allocate Blood context");
    if (blood_thread_enter() != 0) {
        free(owner);
        return error(env, "Cannot start Blood on this thread");
    }
    if (napi_add_env_cleanup_hook(env, cleanup, owner) != napi_ok) {
        cleanup(owner);
        return error(env, "Cannot register Blood cleanup");
    }
    const napi_property_descriptor methods[] = {
        {.utf8name="replay", .method=replay},
        {.utf8name="open", .method=open_session, .data=owner},
        {.utf8name="command", .method=command},
        {.utf8name="zip", .method=zip},
        {.utf8name="close", .method=close_session}
    };
    if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) != napi_ok)
        return error(env, "Cannot initialize Blood interface");
    return exports;
}
