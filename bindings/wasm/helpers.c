// Adapter for the @mdbase-dev/mdbase v1 wire ABI. The semantic implementation
// and JSON codec are shared with the native build in src/helper*.blood.
#if defined(__wasm32__)
typedef unsigned int u32;
typedef unsigned long long u64;
typedef unsigned char byte;
extern byte *blood_alloc(u32, u32);
extern void blood_free(byte *, u32);
extern void __wasm_call_ctors(void);
extern u64 mdbase_helper(const byte *, u32, const byte *, u32, byte *, u32);

__attribute__((export_name("mdbase_abi"))) u32 helper_abi(void) {
    static int started;
    if (!started) {
        started = 1;
        __wasm_call_ctors();
    }
    return 1;
}

__attribute__((export_name("alloc"))) byte *helper_alloc(u32 n) {
    return blood_alloc(n ? n : 1, 16);
}

__attribute__((export_name("dealloc"))) void helper_free(byte *ptr, u32 n) {
    if (ptr) blood_free(ptr, n ? n : 1);
}

// Both arguments transfer ownership. The caller releases the result using
// its exact byte count. All helpers are pure, including apply (a plan).
__attribute__((export_name("mdbase_call")))
u64 helper_call(byte *op, u32 namesize, byte *in, u32 size) {
    byte scratch[4096];
    u64 len = mdbase_helper(op, namesize, in, size, scratch, sizeof(scratch));
    byte *out = (len && len <= 0xffffffffU) ? helper_alloc((u32)len) : 0;
    if (out) {
        if (len <= sizeof(scratch)) {
            for (u32 i = 0; i < len; i++) out[i] = scratch[i];
        } else if (mdbase_helper(op, namesize, in, size, out, (u32)len) != len) {
            helper_free(out, (u32)len);
            out = 0;
        }
    }
    helper_free(op, namesize);
    helper_free(in, size);
    return out ? ((u64)(u32)out << 32) | len : 0;
}
#endif
