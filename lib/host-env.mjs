// Keep the thread budget local to the spawned Blood process. An
// omitted option preserves the environment supplied by the operator.
export function hostEnvironment(threads) {
  if (threads === undefined) return undefined;
  if (![1, 2, 4].includes(threads)) {
    throw Object.assign(new TypeError('Expected threads to be 1, 2 or 4'), {code:'invalid_input'});
  }
  return {...process.env, BLOOD_THREADS:String(threads)};
}
