const storeLocks = new WeakMap();

export async function withStoreLock(env, fn) {
  const lockKey = env?.SETTINGS_STORE || env?.SETTINGS_KV || env?.SETTINGS_DB || env;
  if (!lockKey || (typeof lockKey !== "object" && typeof lockKey !== "function")) {
    return fn();
  }
  const previous = storeLocks.get(lockKey) || Promise.resolve();
  let release = () => {};
  const current = new Promise((resolve) => { release = () => resolve(undefined); });
  const chain = previous.then(() => current, () => current);
  storeLocks.set(lockKey, chain);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (storeLocks.get(lockKey) === chain) {
      storeLocks.delete(lockKey);
    }
  }
}
