// Turso по HTTP, без SDK. Протокол: https://docs.turso.tech/sdk/http/reference
const encode = (v) => {
  if (v == null) return { type: 'null' };
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('В базу можно писать только целые числа');
    return { type: 'integer', value: String(v) };
  }
  return { type: 'text', value: String(v) };
};
const decode = (v) => (v.type === 'null' ? null : v.type === 'integer' ? Number(v.value) : v.value);
const stmt = ([sql, ...args]) => ({ sql, args: args.map(encode) });
const rows = (r) => r.rows.map((row) => Object.fromEntries(row.map((v, i) => [r.cols[i].name, decode(v)])));

export function tursoDriver(url, token) {
  const endpoint = `${url.trim().replace(/^libsql:/, 'https:').replace(/\/+$/, '')}/v2/pipeline`;

  async function pipeline(requests) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ baton: null, requests: [...requests, { type: 'close' }] }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Turso: HTTP ${res.status}`);
    const { results } = await res.json();
    return results.slice(0, requests.length).map((r) => {
      if (r.type !== 'ok') throw new Error(`Turso: ${r.error?.message}`);
      return r.response.result;
    });
  }

  return {
    query: async (list) => (await pipeline(list.map((s) => ({ type: 'execute', stmt: stmt(s) })))).map(rows),
    async batch(list) {
      const ok = (step) => ({ type: 'ok', step });
      const commit = list.length + 1;
      const steps = [
        { stmt: { sql: 'BEGIN IMMEDIATE' } },
        ...list.map((s, i) => ({ stmt: stmt(s), condition: ok(i) })),
        { stmt: { sql: 'COMMIT' }, condition: ok(commit - 1) },
        { stmt: { sql: 'ROLLBACK' }, condition: { type: 'not', cond: ok(commit) } },
      ];
      const [r] = await pipeline([{ type: 'batch', batch: { steps } }]);
      if (!r.step_results[commit]) {
        throw new Error(`Turso: ${r.step_errors.find(Boolean)?.message ?? 'транзакция не выполнена'}`);
      }
      return r.step_results.slice(1, commit).map(rows);
    },
    close() {},
  };
}
