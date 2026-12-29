// Host adapter for the freestanding Blood ABI. Views must be recreated after
// any allocation or call that can grow linear memory.
export async function instantiate(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
  if (WebAssembly.Module.imports(module).length) throw new Error("Expected zero imports");
  const { exports: e } = await WebAssembly.instantiate(module, {});
  e.__wasm_call_ctors?.();
  const alloc = n => {
    const p = e.blood_alloc(n, 16) >>> 0;
    if (!p) throw new Error("WASM allocation failed");
    return p;
  };
  return {e, alloc};
}

export async function loadReplay(bytes) {
  const {e, alloc} = await instantiate(bytes);
  return input => {
    const data = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const size = Math.max(1, data.byteLength);
    const src = alloc(size);
    try {
      new Uint8Array(e.memory.buffer, src, size).set(data);
      let capacity = Math.max(256, size);
      for (let attempt = 0; attempt < 2; attempt++) {
        const allocated = capacity;
        const dest = alloc(allocated);
        try {
          const n = Number(e.mdbase_replay(src, data.byteLength, dest, capacity));
          if (!n) throw new Error("Expected UTF-8 input");
          if (n <= capacity) return new Uint8Array(e.memory.buffer, dest, n).slice();
          if (n > 0x7fffffff) throw new Error("Result too large");
          capacity = n;
        } finally {
          e.blood_free(dest, allocated);
        }
      }
      throw new Error("Replay changed size during retry");
    } finally {
      e.blood_free(src, size);
    }
  };
}
