// Host adapter for the freestanding Blood ABI. Views must be recreated after
// any allocation or call that can grow linear memory.
export async function instantiate(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
  if (WebAssembly.Module.imports(module).length) throw new Error("Expected zero imports");
  const {exports} = await WebAssembly.instantiate(module, {});
  const e = Object.create(null);
  // An escaping trap retires the entire Blood instance, including every
  // session on it. Re-entering it from finally can hide the original trap.
  // Ordinary rejected requests and host-side decoding errors are recoverable.
  let retired;
  for (const [key, value] of Object.entries(exports)) {
    if (typeof value !== 'function') { e[key] = value; continue; }
    const cleanup = key === 'blood_free' || key === 'mdbase_session_close';
    e[key] = (...args) => {
      if (retired) {
        if (cleanup) return;
        throw retired;
      }
      try { return value(...args); }
      catch (cause) {
        retired = new Error('Blood Wasm instance retired after a trap. Create a new instance.', {cause});
        throw cause;
      }
    };
  }
  Object.freeze(e);
  e.__wasm_call_ctors?.();
  const alloc = n => {
    const p = e.blood_alloc(n, 16) >>> 0;
    if (!p) throw new Error("WASM allocation failed");
    return p;
  };
  return {e, alloc};
}

// The Blood 0.0.26 allocator grows the wasm32 heap one 64 KiB page at
// a time for small allocations. V8 can collect after each grow, which
// dominates startup at tens of thousands of notes. Reserve a working
// set once for large opens. This is a hint, never a limit or a guarantee.
export function reserveSessionPages(memory, files) {
  if (files < 2048) return;
  // 6 KiB per entry covers an indexed task and the first sorted view
  // in scripts/bench-bases.mjs. Leave a small allowance for the module.
  const pages = Math.min(5120, 64 + Math.ceil(files * 6 / 64));
  const additional = pages - memory.buffer.byteLength / 65536;
  if (additional <= 0) return;
  try { memory.grow(additional); }
  catch (error) {
    // A host can have less headroom. Let actual allocations decide.
    if (!(error instanceof RangeError)) throw error;
  }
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
