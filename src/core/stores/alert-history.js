import { withStoreLock } from "../store-lock.js";

const ALERT_TABLE = "triage_alerts";

export function createSqlAlertHistory({ runStatement, getRows }) {
  let schemaPromise = null;
  const ensureSchema = () => {
    schemaPromise ??= runStatement(
      `CREATE TABLE IF NOT EXISTS ${ALERT_TABLE} (scope TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, id))`
    ).catch((err) => {
      schemaPromise = null;
      throw err;
    });
    return schemaPromise;
  };
  const parseRows = (rows) => rows.map((row) => JSON.parse(String(row.value)));

  return {
    async add(scope, entry) {
      await ensureSchema();
      await runStatement(`INSERT INTO ${ALERT_TABLE} (scope, id, value) VALUES (?, ?, ?)`, [scope, entry.alertId, JSON.stringify(entry)]);
    },
    async prune(scope, keep) {
      await runStatement(
        `DELETE FROM ${ALERT_TABLE} WHERE scope = ? AND id NOT IN (SELECT id FROM ${ALERT_TABLE} WHERE scope = ? ORDER BY id ASC LIMIT ?)`,
        [scope, scope, keep]
      );
    },
    async list(scope, after, limit) {
      await ensureSchema();
      const rows = await getRows(`SELECT value FROM ${ALERT_TABLE} WHERE scope = ? AND id > ? ORDER BY id ASC LIMIT ?`, [scope, after, limit + 1]);
      const entries = parseRows(rows.slice(0, limit));
      return { entries, next: rows.length > limit ? entries.at(-1).alertId : null };
    },
    async get(scope, id) {
      await ensureSchema();
      return parseRows(await getRows(`SELECT value FROM ${ALERT_TABLE} WHERE scope = ? AND id = ?`, [scope, id]))[0] || null;
    },
    async clear(scope) {
      await ensureSchema();
      await runStatement(`DELETE FROM ${ALERT_TABLE} WHERE scope = ?`, [scope]);
    }
  };
}

export function createRedisAlertHistory(exec, fullKey) {
  const parseMembers = (members) => (Array.isArray(members) ? members : []).map((member) => JSON.parse(String(member).slice(String(member).indexOf("|") + 1)));
  const pastId = (id) => `${id}}`;

  return {
    async add(scope, entry) {
      await exec(["ZADD", fullKey(scope), "0", `${entry.alertId}|${JSON.stringify(entry)}`]);
    },
    async prune(scope, keep) {
      await exec(["ZREMRANGEBYRANK", fullKey(scope), String(keep), "-1"]);
    },
    async list(scope, after, limit) {
      const found = parseMembers(await exec(["ZRANGEBYLEX", fullKey(scope), after ? `[${pastId(after)}` : "-", "+", "LIMIT", "0", String(limit + 1)]));
      const entries = found.slice(0, limit);
      return { entries, next: found.length > limit ? entries.at(-1).alertId : null };
    },
    async get(scope, id) {
      return parseMembers(await exec(["ZRANGEBYLEX", fullKey(scope), `[${id}|`, `[${pastId(id)}`, "LIMIT", "0", "1"]))[0] || null;
    },
    async clear(scope) {
      await exec(["DEL", fullKey(scope)]);
    }
  };
}

export function createKeyedAlertHistory(env, store) {
  const entryKey = (scope, id) => `${scope}:${id}`;
  const indexKey = (scope) => `${scope}-index`;
  const hasNativeList = typeof store.listKeys === "function";

  const readIndex = async (scope) => {
    const ids = await store.getJson(indexKey(scope));
    return Array.isArray(ids) ? ids.map(String) : [];
  };
  const readIds = async (scope) => {
    if (!hasNativeList) return readIndex(scope);
    const keys = await store.listKeys(`${scope}:`);
    return keys.map((key) => key.slice(scope.length + 1)).filter((id) => !id.includes(":")).sort();
  };

  return {
    async add(scope, entry) {
      if (hasNativeList) {
        await store.putJson(entryKey(scope, entry.alertId), entry);
        return;
      }
      await withStoreLock(env, async () => {
        await store.putJson(entryKey(scope, entry.alertId), entry);
        await store.putJson(indexKey(scope), [entry.alertId, ...await readIndex(scope)].sort());
      });
    },
    async prune(scope, keep) {
      const removeExcess = async () => {
        const ids = await readIds(scope);
        const excess = ids.slice(keep);
        for (const id of excess) await store.delete(entryKey(scope, id));
        if (excess.length > 0 && !hasNativeList) await store.putJson(indexKey(scope), ids.slice(0, keep));
      };
      await (hasNativeList ? removeExcess() : withStoreLock(env, removeExcess));
    },
    async list(scope, after, limit) {
      const ids = (await readIds(scope)).filter((id) => id > after);
      const page = ids.slice(0, limit);
      const entries = await Promise.all(page.map((id) => store.getJson(entryKey(scope, id))));
      return { entries: entries.filter(Boolean), next: ids.length > limit ? page.at(-1) : null };
    },
    async get(scope, id) {
      return store.getJson(entryKey(scope, id));
    },
    async clear(scope) {
      const removeAll = async () => {
        const results = await Promise.allSettled((await readIds(scope)).map((id) => store.delete(entryKey(scope, id))));
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        if (!hasNativeList) await store.delete(indexKey(scope));
      };
      await (hasNativeList ? removeAll() : withStoreLock(env, removeAll));
    }
  };
}
