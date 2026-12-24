// Замена Turso для тестов: тот же HTTP-протокол поверх SQLite в памяти.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

export function fakeTurso(token) {
  const db = new DatabaseSync(':memory:');
  const decode = (v) => (v.type === 'null' ? null : v.type === 'integer' ? BigInt(v.value) : v.value);
  const encode = (v) => (v === null ? { type: 'null' } : typeof v === 'number' ? { type: 'integer', value: String(v) } : { type: 'text', value: v });
  const execute = ({ sql, args = [] }) => {
    const st = db.prepare(sql);
    const cols = st.columns().map((c) => ({ name: c.name }));
    return { cols, rows: st.all(...args.map(decode)).map((r) => cols.map((c) => encode(r[c.name]))), affected_row_count: 0 };
  };
  const check = (cond, r) => !cond || (cond.type === 'not' ? !check(cond.cond, r) : Boolean(r.step_results[cond.step]));
  const run = (q) => {
    if (q.type === 'close') return { type: 'close' };
    if (q.type === 'execute') return { type: 'execute', result: execute(q.stmt) };
    const r = { step_results: [], step_errors: [] };
    q.batch.steps.forEach((step, i) => {
      r.step_results[i] = r.step_errors[i] = null;
      if (!check(step.condition, r)) return;
      try { r.step_results[i] = execute(step.stmt); } catch (e) { r.step_errors[i] = { message: e.message }; }
    });
    return { type: 'batch', result: r };
  };
  return createServer(async (req, res) => {
    if (req.url !== '/v2/pipeline' || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); return res.end(); }
    let text = '';
    for await (const c of req) text += c;
    const results = JSON.parse(text).requests.map((q) => {
      try { return { type: 'ok', response: run(q) }; } catch (e) { return { type: 'error', error: { message: e.message } }; }
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ baton: null, base_url: null, results }));
  });
}
