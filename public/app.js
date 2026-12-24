// Интерфейс. Суммы считает только сервер, здесь они лишь показываются.
const $ = (s) => document.querySelector(s);
const app = $('#app');

const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const state = { user: null, currencies: {}, jobs: [], jobId: 'all', period: today().slice(0, 7), selecting: null };

const PAY = { salary: 'Оклад за месяц', hourly: 'Оплата за час', shift: 'Оплата за смену' };
const CATEGORY = { bonus: 'Премия', extra: 'Доплата', fine: 'Штраф', tax: 'Налог', other: 'Другое' };
const KIND = { advance: 'Аванс', salary: 'Зарплата', bonus: 'Премия' };
const METHOD = { card: 'На карту', cash: 'Наличными' };
const STATUS = { none: 'Нет данных', match: 'Совпадает', pending: 'Ожидается', under: 'Недоплата', over: 'Переплата' };
const WEEK = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

/* ---------- Помощники ---------- */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, val] of Object.entries(props)) {
    if (val == null || val === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), val);
    else if (k === 'class') el.className = val;
    else el.setAttribute(k, val === true ? '' : val);
  }
  el.append(...children.flat(3).filter((c) => c != null && c !== false));
  return el;
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch { throw new Error('Нет связи с сервером. Попробуйте ещё раз'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user) { state.user = null; render(); }
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Не получилось выполнить запрос'), { status: res.status });
  return data;
}

function money(minor, currency) {
  const digits = state.currencies[currency];
  const value = minor / 10 ** digits;
  return `${value.toLocaleString('ru-RU', { minimumFractionDigits: Number.isInteger(value) ? 0 : digits, maximumFractionDigits: digits })}\u00a0${currency}`;
}
function plain(minor, digits) {
  const s = String(minor).padStart(digits + 1, '0');
  return digits ? `${s.slice(0, -digits)},${s.slice(-digits)}`.replace(/,0+$/, '') : s;
}
// Разбор строки без дробных чисел: «1 250,5» -> 125050.
function parseDecimal(raw, digits, label) {
  const m = /^(\d+)(?:[.,](\d*))?$/.exec(raw.replace(/\s/g, ''));
  if (!m || (m[2] ?? '').length > digits) throw new Error(`${label}: введите число${digits ? `, до ${digits} знаков после запятой` : ' без дробной части'}`);
  return Number(m[1] + (m[2] ?? '').padEnd(digits, '0'));
}
const toTime = (m) => (m == null ? '' : `${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
const fromTime = (s) => (s ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) : null);
const showDate = (d) => new Date(`${d}T00:00`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
const showPeriod = (p) => { const s = new Date(`${p}-01T00:00`).toLocaleDateString('ru-RU', { month: 'long' }); return `${s[0].toUpperCase()}${s.slice(1)} ${p.slice(0, 4)}`; };
const addMonth = (p, n) => { const i = Number(p.slice(0, 4)) * 12 + Number(p.slice(5)) - 1 + n; return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`; };
const plural = (n, one, few, many) => { const a = n % 10, b = n % 100; return `${n} ${a === 1 && b !== 11 ? one : a > 1 && a < 5 && (b < 12 || b > 14) ? few : many}`; };
const job = () => state.jobs.find((j) => j.id === state.jobId);

let toastTimer;
function toast(message, undo) {
  clearTimeout(toastTimer);
  const close = () => $('#toast').replaceChildren();
  $('#toast').replaceChildren(h('div', {}, h('span', {}, message),
    undo && h('button', { onclick: () => { close(); undo(); } }, 'Отменить')));
  toastTimer = setTimeout(close, 5000);
}
let busy = false; // не даёт двойному нажатию отправить запрос дважды
const guard = (fn) => async (...args) => {
  if (busy) return;
  busy = true;
  try { await fn(...args); } catch (e) { toast(e.message); } finally { busy = false; }
};

/* ---------- Формы ---------- */
const field = (label, input) => h('label', {}, h('span', {}, label), input);
const input = (name, value = '', props = {}) => h('input', { name, value: value ?? '', ...props });
const select = (name, options, value) => {
  const el = h('select', { name }, Object.entries(options).map(([k, t]) => h('option', { value: k }, t)));
  if (value != null) el.value = value;
  return el;
};
const check = (name, label, on) => { const i = h('input', { type: 'checkbox', name }); i.checked = Boolean(on); return h('label', { class: 'check' }, i, h('span', {}, label)); };

function openForm({ title, body, submit, submitLabel = 'Сохранить', remove, removeLabel = 'Удалить' }) {
  const error = h('p', { class: 'bad', role: 'alert' });
  const dialog = h('dialog', { 'aria-label': title });
  const act = async (fn) => {
    error.textContent = '';
    const buttons = dialog.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    try {
      const result = await fn();
      dialog.close();
      if (state.user) await refresh();
      if (result?.warnings?.length) toast(result.warnings.join('. '));
    } catch (e) { error.textContent = e.message; } finally { buttons.forEach((b) => { b.disabled = false; }); }
  };
  const form = h('form', { onsubmit: (e) => { e.preventDefault(); act(() => submit(form.elements)); } },
    h('h1', {}, title), body, error,
    h('div', { class: 'actions' },
      submit && h('button', { class: 'primary' }, submitLabel),
      h('button', { type: 'button', onclick: () => dialog.close() }, submit ? 'Отмена' : 'Закрыть'),
      remove && h('button', { type: 'button', class: 'danger', onclick: () => act(remove) }, removeLabel)));
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return { form, dialog };
}

function jobForm(old) {
  const j = old ?? { pay_type: 'salary', currency: localCurrency(), start_date: `${today().slice(0, 7)}-01`, weekdays_mask: 31, advance_day: 20, payday_day: 5, payday_offset: 1, default_break: 0, is_active: 1 };
  const { form } = openForm({
    title: old ? 'Изменить работу' : 'Новая работа',
    body: [
      field('Название', input('name', j.name, { required: true, maxlength: 60, placeholder: 'Например, Кафе на Чорсу' })),
      h('div', { class: 'two' },
        field('Тип оплаты', select('pay_type', PAY, j.pay_type)),
        field('Валюта', select('currency', Object.fromEntries(Object.keys(state.currencies).map((c) => [c, c])), j.currency))),
      !old && field('Сумма ставки', input('rate', '', { inputmode: 'decimal', required: true })),
      field('Вести учёт с', input('start_date', j.start_date, { type: 'date', required: true })),
      h('div', { class: 'two' },
        field('День аванса (если есть)', input('advance_day', j.advance_day, { type: 'number', min: 1, max: 31 })),
        field('День зарплаты', input('payday_day', j.payday_day, { type: 'number', min: 1, max: 31, required: true }))),
      field('Зарплату платят', select('payday_offset', { 0: 'В том же месяце', 1: 'В следующем месяце' }, j.payday_offset)),
      h('fieldset', { id: 'weekdays' }, h('legend', {}, 'Рабочие дни'),
        h('div', { class: 'days' }, WEEK.map((d, i) => { const c = h('input', { type: 'checkbox', name: `day${i}` }); c.checked = Boolean(j.weekdays_mask & (1 << i)); return h('label', {}, d, c); }))),
      h('div', { id: 'template' },
        h('p', { class: 'muted small' }, 'Обычная смена. С шаблоном день отмечается одним нажатием.'),
        h('div', { class: 'two' },
          field('Начало', input('default_start', toTime(j.default_start), { type: 'time' })),
          field('Конец', input('default_end', toTime(j.default_end), { type: 'time' }))),
        field('Перерыв, минут', input('default_break', j.default_break, { type: 'number', min: 0 }))),
      old && check('is_active', 'Работа действует', j.is_active),
    ],
    submit: async (f) => {
      const salary = f.pay_type.value === 'salary';
      const data = {
        name: f.name.value, pay_type: f.pay_type.value, currency: f.currency.value, start_date: f.start_date.value,
        advance_day: f.advance_day.value ? Number(f.advance_day.value) : null,
        payday_day: Number(f.payday_day.value), payday_offset: Number(f.payday_offset.value),
        weekdays_mask: salary ? WEEK.reduce((m, _, i) => m | (f[`day${i}`].checked ? 1 << i : 0), 0) : j.weekdays_mask,
        default_start: salary ? null : fromTime(f.default_start.value),
        default_end: salary ? null : fromTime(f.default_end.value),
        default_break: salary ? 0 : Number(f.default_break.value),
        is_active: old ? f.is_active.checked : true,
      };
      if (old) return api('PUT', `/jobs/${old.id}`, data);
      data.rate = parseDecimal(f.rate.value, state.currencies[data.currency], 'Ставка');
      state.jobId = (await api('POST', '/jobs', data)).id;
    },
    remove: old && (async () => {
      if (!confirm(`Удалить «${old.name}» вместе со всеми сменами и выплатами? Восстановить их нельзя.`)) throw new Error('Удаление отменено');
      await api('DELETE', `/jobs/${old.id}`);
      state.jobId = 'all';
    }),
  });
  const sync = () => {
    const salary = form.elements.pay_type.value === 'salary';
    form.querySelector('#weekdays').hidden = !salary;
    form.querySelector('#template').hidden = salary;
  };
  form.elements.pay_type.addEventListener('change', sync);
  sync();
}
const localCurrency = () => state.jobs.at(-1)?.currency ?? (Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Tashkent' ? 'UZS' : 'USD');

function ratesForm(j) {
  const digits = state.currencies[j.currency];
  openForm({
    title: `Ставки: ${j.name}`,
    body: [
      h('ul', { class: 'list' }, j.rates.map((r, i) => h('li', {}, h('button', { type: 'button', onclick: (e) => { e.target.closest('dialog').close(); rateForm(j, r, i > 0); } },
        h('span', {}, `с ${showDate(r.effective_from)} ${r.effective_from.slice(0, 4)}`), h('span', {}, money(r.amount, j.currency)))))),
      h('h2', {}, 'Новая ставка'),
      h('div', { class: 'two' },
        field('Сумма', input('amount', '', { inputmode: 'decimal', required: true })),
        field('Действует с', input('from', today(), { type: 'date', required: true }))),
    ],
    submitLabel: 'Добавить',
    submit: (f) => api('POST', `/jobs/${j.id}/rates?today=${today()}`, { amount: parseDecimal(f.amount.value, digits, 'Ставка'), effective_from: f.from.value }),
  });
}
function rateForm(j, r, removable) {
  const digits = state.currencies[j.currency];
  openForm({
    title: `Ставка с ${showDate(r.effective_from)}`,
    body: [field('Сумма', input('amount', plain(r.amount, digits), { inputmode: 'decimal', required: true })),
      h('p', { class: 'muted small' }, 'Расчёты за дни с этой ставкой изменятся.')],
    submit: (f) => api('PUT', `/rates/${r.id}`, { amount: parseDecimal(f.amount.value, digits, 'Ставка') }),
    remove: removable && (() => api('DELETE', `/rates/${r.id}`)),
  });
}

function entryForm(j, old, date) {
  const e = old ?? { work_date: date ?? (today().startsWith(state.period) ? today() : `${state.period}-01`), start_min: j.default_start, end_min: j.default_end, break_min: j.default_break };
  const salary = j.pay_type === 'salary';
  const need = j.pay_type === 'hourly';
  openForm({
    title: salary ? 'Рабочий день' : 'Смена',
    body: [
      field('Дата', input('work_date', e.work_date, { type: 'date', required: true })),
      !salary && h('div', { class: 'two' },
        field('Начало', input('start', toTime(e.start_min), { type: 'time', required: need })),
        field('Конец', input('end', toTime(e.end_min), { type: 'time', required: need }))),
      !salary && field('Перерыв, минут', input('break', e.break_min, { type: 'number', min: 0 })),
      field('Заметка', input('note', e.note, { maxlength: 200 })),
    ],
    submit: (f) => {
      const data = { work_date: f.work_date.value, note: f.note.value, start_min: salary ? null : fromTime(f.start.value), end_min: salary ? null : fromTime(f.end.value), break_min: salary ? 0 : Number(f.break.value) };
      return old ? api('PUT', `/entries/${old.id}`, data) : api('POST', `/jobs/${j.id}/entries`, data);
    },
    remove: old && (() => api('DELETE', `/entries/${old.id}`)),
  });
}

function adjustmentForm(j, old) {
  const a = old ?? { kind: 'bonus', category: 'bonus', mode: 'fixed', period_from: state.period, period_to: state.period };
  const digits = state.currencies[j.currency];
  const { form } = openForm({
    title: old ? 'Изменить запись' : 'Премия или удержание',
    body: [
      h('div', { class: 'two' },
        field('Что это', select('kind', { bonus: 'Начисление', deduction: 'Удержание' }, a.kind)),
        field('Категория', select('category', CATEGORY, a.category))),
      h('div', { class: 'two' },
        field('Считать как', select('mode', { fixed: `Сумма, ${j.currency}`, percent: 'Процент' }, a.mode)),
        field('Значение', input('value', old ? plain(a.value, a.mode === 'fixed' ? digits : 2) : '', { inputmode: 'decimal', required: true }))),
      field('Месяц', input('period_from', a.period_from, { type: 'month', required: true, pattern: '\\d{4}-\\d{2}' })),
      check('repeat', 'Повторять каждый месяц', a.period_to !== a.period_from),
      h('div', { id: 'until' }, field('Последний месяц (пусто, если бессрочно)', input('period_to', a.period_to === a.period_from ? '' : a.period_to, { type: 'month' }))),
      field('Комментарий', input('comment', a.comment, { maxlength: 200 })),
    ],
    submit: (f) => {
      const data = {
        kind: f.kind.value, category: f.category.value, mode: f.mode.value,
        value: parseDecimal(f.value.value, f.mode.value === 'fixed' ? digits : 2, 'Значение'),
        period_from: f.period_from.value, period_to: f.repeat.checked ? f.period_to.value || null : f.period_from.value, comment: f.comment.value,
      };
      return old ? api('PUT', `/adjustments/${old.id}`, data) : api('POST', `/jobs/${j.id}/adjustments`, data);
    },
    remove: old && (() => {
      if (old.period_to !== old.period_from && !confirm('Запись исчезнет из всех месяцев. Чтобы остановить её, укажите последний месяц. Всё равно удалить?')) throw new Error('Удаление отменено');
      return api('DELETE', `/adjustments/${old.id}`);
    }),
  });
  const f = form.elements;
  f.kind.addEventListener('change', () => { f.category.value = f.kind.value === 'bonus' ? 'bonus' : 'tax'; });
  const sync = () => { form.querySelector('#until').hidden = !f.repeat.checked; };
  f.repeat.addEventListener('change', sync);
  sync();
}

function paymentForm(j, old) {
  const p = old ?? { period: state.period, paid_date: today(), kind: 'salary', method: 'card' };
  const digits = state.currencies[j.currency];
  openForm({
    title: old ? 'Изменить выплату' : 'Получена выплата',
    body: [
      field(`Сумма, ${j.currency}`, input('amount', old ? plain(p.amount, digits) : '', { inputmode: 'decimal', required: true })),
      h('div', { class: 'two' },
        field('Вид', select('kind', KIND, p.kind)), field('Способ', select('method', METHOD, p.method)),
        field('Дата', input('paid_date', p.paid_date, { type: 'date', required: true })),
        field('За какой месяц', input('period', p.period, { type: 'month', required: true, pattern: '\\d{4}-\\d{2}' }))),
    ],
    submit: (f) => {
      const data = { amount: parseDecimal(f.amount.value, digits, 'Сумма'), kind: f.kind.value, method: f.method.value, paid_date: f.paid_date.value, period: f.period.value };
      return old ? api('PUT', `/payments/${old.id}`, data) : api('POST', `/jobs/${j.id}/payments`, data);
    },
    remove: old && (() => api('DELETE', `/payments/${old.id}`)),
  });
}

function workingDaysForm(j, s, overridden) {
  openForm({
    title: `Рабочие дни: ${showPeriod(state.period)}`,
    body: [field('Сколько рабочих дней в месяце', input('days', s.workingDays, { type: 'number', min: 1, max: 31, required: true })),
      h('p', { class: 'muted small' }, 'Уменьшите число, если были праздники.')],
    submit: (f) => api('PUT', `/jobs/${j.id}/periods/${state.period}`, { working_days: Number(f.days.value) }),
    remove: overridden && (() => api('PUT', `/jobs/${j.id}/periods/${state.period}`, { working_days: null })),
    removeLabel: 'Считать по календарю',
  });
}

/* ---------- Общие части экранов ---------- */
const row = (label, value, cls = '') => h('div', { class: `row ${cls}` }, h('span', {}, label), h('span', { class: 'dots' }), h('span', {}, value));

function monthBar() {
  const go = (n) => guard(async () => { state.period = addMonth(state.period, n); state.selecting = null; await refresh(); });
  return h('div', { class: 'bar' }, h('div', { class: 'month' },
    h('button', { 'aria-label': 'Предыдущий месяц', onclick: go(-1) }, '‹'),
    h('strong', {}, showPeriod(state.period)),
    h('button', { 'aria-label': 'Следующий месяц', onclick: go(1) }, '›')));
}
function jobSelect(withAll) {
  const options = Object.fromEntries([...(withAll ? [['all', 'Все работы']] : []), ...state.jobs.map((j) => [j.id, j.name + (j.is_active ? '' : ' (архив)')])]);
  const el = select('job', options, state.jobId);
  el.className = 'job-select';
  el.setAttribute('aria-label', 'Место работы');
  el.addEventListener('change', guard(async () => { state.jobId = el.value; state.selecting = null; await refresh(); }));
  return el;
}
function statusLine(s, currency) {
  const text = s.status === 'none' ? 'За этот месяц записей пока нет'
    : s.status === 'match' ? 'Совпадает с расчётом'
      : `${STATUS[s.status]}: ${money(Math.abs(s.remaining), currency)}`;
  return h('p', { class: s.status === 'under' ? 'bad' : s.status === 'over' ? 'warn' : 'muted' }, text);
}
const payLine = (n) => h('p', { class: 'muted small' }, `${n.kind === 'advance' ? 'Аванс' : 'Зарплата'}: ${showDate(n.date)}, ${n.days === 0 ? 'сегодня' : `через ${plural(n.days, 'день', 'дня', 'дней')}`}`);
const detail = () => api('GET', `/jobs/${state.jobId}/summary?period=${state.period}&today=${today()}`);

function needJob() {
  if (job()) return;
  state.jobId = (state.jobs.find((j) => j.is_active) ?? state.jobs[0]).id;
}
const empty = () => [h('h1', {}, 'Начните с места работы'),
  h('p', { class: 'muted' }, 'Укажите ставку и дни выплат, и приложение начнёт считать заработок.'),
  h('button', { class: 'primary', onclick: () => jobForm() }, 'Добавить работу')];

function slip(s, currency, extra) {
  const bar = s.net > 0 && h('progress', { max: s.net, value: Math.min(s.paid, s.net), 'aria-label': 'Выплачено от суммы на руки' });
  return h('section', { class: 'slip' },
    h('div', { class: 'muted' }, s.remaining < 0 ? 'Получено сверх расчёта' : 'Осталось получить'),
    h('div', { class: 'total' }, money(Math.abs(s.remaining), currency)), bar, extra);
}

/* ---------- Экраны ---------- */
const views = {
  async home() {
    if (!state.jobs.length) return empty();
    if (!job()) {
      state.jobId = 'all';
      const o = await api('GET', `/overview?period=${state.period}&today=${today()}`);
      return [monthBar(), jobSelect(true),
        Object.entries(o.totals).map(([c, t]) => slip(t, c, [row('Начислено', money(t.accrued, c)), row('Удержано', money(t.withheld, c)), row('Выплачено', money(t.paid, c))])),
        h('h2', {}, 'По местам работы'),
        h('ul', { class: 'list' }, o.jobs.map(({ job: j, summary: s, nextPay: n }) => h('li', {}, h('button', { onclick: guard(async () => { state.jobId = j.id; await refresh(); }) },
          h('span', {}, j.name, h('small', {}, `${STATUS[s.status]}, ${n.kind === 'advance' ? 'аванс' : 'зарплата'} ${showDate(n.date)}`)),
          h('strong', {}, money(s.net, j.currency))))))];
    }
    const d = await detail();
    const { job: j, summary: s } = d;
    const c = j.currency;
    const adj = (a) => row(`${CATEGORY[a.category]}${a.mode === 'percent' ? ` ${plain(a.value, 2)}%` : ''}${a.comment ? `, ${a.comment}` : ''}`, money(a.amount, c), 'sub');
    const worked = j.pay_type === 'salary' ? `${s.count} из ${plural(s.workingDays, 'дня', 'дней', 'дней')}`
      : j.pay_type === 'hourly' ? `${Math.floor(s.minutes / 60)} ч ${s.minutes % 60} мин` : plural(s.count, 'смена', 'смены', 'смен');
    return [monthBar(), jobSelect(true),
      slip(s, c, [statusLine(s, c), payLine(d.nextPay),
        row(`Отработано ${worked}`, money(s.base, c)), s.bonuses.map(adj), row('Начислено', money(s.accrued, c), 'strong'),
        s.deductions.map(adj), row('Удержано', money(s.withheld, c)), row('На руки', money(s.net, c), 'strong'), row('Выплачено', money(s.paid, c)),
        s.negativeNet && h('p', { class: 'bad' }, 'Удержания больше начислений. Проверьте записи.')]),
      h('div', { class: 'actions' },
        h('button', { class: 'primary', onclick: () => entryForm(j) }, j.pay_type === 'salary' ? 'Отметить день' : 'Добавить смену'),
        h('button', { onclick: () => paymentForm(j) }, 'Выплата'),
        h('button', { onclick: () => adjustmentForm(j) }, 'Премия или удержание')),
      j.pay_type === 'salary' && h('button', { class: 'link', onclick: () => workingDaysForm(j, s, d.overridden) }, `Рабочих дней в месяце: ${s.workingDays}. Изменить`),
      d.adjustments.length > 0 && [h('h2', {}, 'Премии и удержания'), h('ul', { class: 'list' }, d.adjustments.map((a) => h('li', {}, h('button', { onclick: () => adjustmentForm(j, a) },
        h('span', {}, CATEGORY[a.category], h('small', {}, a.period_from === a.period_to ? 'Только этот месяц' : 'Каждый месяц')),
        h('span', {}, a.mode === 'percent' ? `${plain(a.value, 2)}%` : money(a.value, c))))))],
      h('p', { class: 'muted small' }, 'Расчёт справочный и может отличаться от бухгалтерии.')];
  },

  async calendar() {
    if (!state.jobs.length) return empty();
    needJob();
    const d = await detail();
    const j = d.job;
    const byDate = Object.groupBy(d.entries, (e) => e.work_date);
    const [y, m] = state.period.split('-').map(Number);
    const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
    const template = { start_min: j.default_start, end_min: j.default_end, break_min: j.default_break };
    const ready = j.pay_type !== 'hourly' || j.default_start != null;
    const add = async (dates) => {
      const r = await api('POST', `/jobs/${j.id}/entries`, { ...template, dates });
      state.selecting = null;
      await refresh();
      toast([dates.length === 1 ? `Отмечено: ${showDate(dates[0])}` : `Отмечено дней: ${dates.length}`, ...r.warnings].join('. '),
        guard(async () => { for (const id of r.ids) await api('DELETE', `/entries/${id}`); await refresh(); }));
    };
    const click = guard(async (date) => {
      const have = byDate[date];
      if (state.selecting) {
        if (have) return toast('Этот день уже отмечен');
        if (!state.selecting.delete(date)) state.selecting.add(date);
        return render();
      }
      if (have?.length === 1) return entryForm(j, have[0]);
      if (have) return $('#entries').scrollIntoView();
      if (!ready) return entryForm(j, null, date);
      await add([date]);
    });
    const time = (e) => (e.start_min == null ? '' : `${toTime(e.start_min)}–${toTime(e.end_min)}`);
    return [monthBar(), jobSelect(false),
      h('div', { class: 'calendar' }, WEEK.map((w) => h('span', {}, w)), Array.from({ length: offset }, () => h('span')),
        Array.from({ length: new Date(y, m, 0).getDate() }, (_, i) => {
          const date = `${state.period}-${pad(i + 1)}`;
          const have = byDate[date];
          return h('button', { class: `${have ? 'done' : ''} ${date === today() ? 'today' : ''}`, 'aria-label': `${showDate(date)}${have ? ', отмечено' : ''}`, 'aria-pressed': state.selecting ? String(state.selecting.has(date)) : null, onclick: () => click(date) },
            i + 1, have && h('small', {}, have.length > 1 ? `×${have.length}` : have[0].start_min == null ? '✓' : toTime(have[0].start_min)));
        })),
      h('div', { class: 'actions' }, state.selecting
        ? [h('button', { class: 'primary', disabled: !state.selecting.size, onclick: guard(() => add([...state.selecting].sort())) }, `Отметить дней: ${state.selecting.size}`), h('button', { onclick: () => { state.selecting = null; render(); } }, 'Отмена')]
        : [h('button', { onclick: () => entryForm(j) }, j.pay_type === 'salary' ? 'Добавить день' : 'Добавить смену'), ready && h('button', { onclick: () => { state.selecting = new Set(); render(); } }, 'Выбрать несколько дней')]),
      h('p', { class: 'muted small' }, ready ? 'Нажмите на день, чтобы отметить его.' : 'Чтобы отмечать день одним нажатием, задайте обычную смену в разделе «Ещё».'),
      d.entries.length > 0 && [h('h2', { id: 'entries' }, 'Записи месяца'), h('ul', { class: 'list' }, d.entries.map((e) => h('li', {}, h('button', { onclick: () => entryForm(j, e) },
        h('span', {}, showDate(e.work_date), e.note && h('small', {}, e.note)), h('span', {}, time(e) || 'Отработан', e.break_min > 0 && h('small', {}, `перерыв ${e.break_min} мин`))))))]];
  },

  async payments() {
    if (!state.jobs.length) return empty();
    needJob();
    const { job: j, summary: s, payments } = await detail();
    const c = j.currency;
    return [monthBar(), jobSelect(false),
      h('section', { class: 'slip' }, h('h1', {}, STATUS[s.status]),
        row('По расчёту', money(s.net, c)), row('Получено', money(s.paid, c)), row('Разница', money(Math.abs(s.remaining), c), 'strong'),
        h('p', { class: 'muted small' }, `День зарплаты за этот месяц: ${showDate(s.payday)}`)),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => paymentForm(j) }, 'Добавить выплату')),
      payments.length > 0 && h('ul', { class: 'list' }, payments.map((p) => h('li', {}, h('button', { onclick: () => paymentForm(j, p) },
        h('span', {}, KIND[p.kind], h('small', {}, `${showDate(p.paid_date)}, ${METHOD[p.method].toLowerCase()}`)), h('strong', {}, money(p.amount, c))))))];
  },

  async history() {
    if (!state.jobs.length) return empty();
    const year = state.period.slice(0, 4);
    const r = await api('GET', `/history?year=${year}&today=${today()}`);
    const go = (n) => guard(async () => { state.period = addMonth(state.period, n * 12); await refresh(); });
    return [h('div', { class: 'bar' }, h('div', { class: 'month' }, h('button', { 'aria-label': 'Предыдущий год', onclick: go(-1) }, '‹'), h('strong', {}, `${year} год`), h('button', { 'aria-label': 'Следующий год', onclick: go(1) }, '›'))),
      r.items.length === 0 && h('p', { class: 'muted' }, 'За этот год записей нет.'),
      Object.entries(r.totals).map(([c, t]) => h('section', { class: 'slip' }, h('div', { class: 'muted' }, 'На руки за год'), h('div', { class: 'total' }, money(t.net, c)), row('Выплачено', money(t.paid, c)), row('Удержано', money(t.withheld, c)))),
      r.items.length > 0 && h('ul', { class: 'list' }, r.items.map(({ period, job: j, summary: s }) => h('li', {}, h('button', { onclick: () => { state.period = period; state.jobId = j.id; location.hash = 'home'; } },
        h('span', {}, showPeriod(period), h('small', {}, `${j.name}, ${STATUS[s.status].toLowerCase()}`)), h('span', {}, h('strong', {}, money(s.net, j.currency)), h('small', {}, `получено ${money(s.paid, j.currency)}`))))))];
  },

  async more() {
    return [h('h1', {}, 'Места работы'),
      state.jobs.map((j) => h('section', {}, h('h2', {}, j.name, !j.is_active && h('span', { class: 'muted' }, ' (архив)')),
        h('p', { class: 'muted small' }, `${PAY[j.pay_type]}: ${money(j.rates.findLast((r) => r.effective_from <= today())?.amount ?? j.rates[0].amount, j.currency)}`),
        h('div', { class: 'actions' }, h('button', { onclick: () => jobForm(j) }, 'Изменить'), h('button', { onclick: () => ratesForm(j) }, 'Ставки')))),
      h('button', { class: 'primary', onclick: () => jobForm() }, 'Добавить работу'),
      h('h2', {}, 'Экспорт в CSV'), h('p', { class: 'muted small' }, 'Файлы не зашифрованы. Храните их в надёжном месте.'),
      h('ul', {}, Object.entries({ summary: 'Итоги по месяцам', entries: 'Смены и дни', adjustments: 'Премии и удержания', payments: 'Выплаты' })
        .map(([k, t]) => h('li', {}, h('a', { href: `/api/export/${k}.csv?today=${today()}`, download: `${k}.csv` }, t)))),
      h('h2', {}, 'Аккаунт'), h('p', { class: 'muted' }, state.user.email),
      h('div', { class: 'actions' },
        h('button', { onclick: guard(async () => { await api('POST', '/logout', {}); state.user = null; await render(); }) }, 'Выйти'),
        h('button', { class: 'danger', onclick: () => openForm({
          title: 'Удалить аккаунт', submitLabel: 'Удалить навсегда',
          body: [h('p', {}, 'Все работы, смены и выплаты будут удалены. Восстановить их нельзя.'), field('Пароль', input('password', '', { type: 'password', required: true, autocomplete: 'current-password' }))],
          submit: async (f) => { await api('DELETE', '/account', { password: f.password.value }); state.user = null; await render(); },
        }) }, 'Удалить аккаунт'))];
  },
};

function loginView(register = false) {
  const error = h('p', { class: 'bad', role: 'alert' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    const button = form.querySelector('.primary');
    button.disabled = true;
    try {
      const r = await api('POST', register ? '/register' : '/login', { email: form.elements.email.value, password: form.elements.password.value });
      Object.assign(state, r, { jobId: 'all' });
      await refresh();
    } catch (err) { error.textContent = err.message; } finally { button.disabled = false; }
  } },
  field('Email', input('email', '', { type: 'email', required: true, autocomplete: 'email' })),
  field(register ? 'Пароль, не короче 8 символов' : 'Пароль', input('password', '', { type: 'password', required: true, minlength: register ? 8 : null, autocomplete: register ? 'new-password' : 'current-password' })),
  error, h('button', { class: 'primary' }, register ? 'Создать аккаунт' : 'Войти'));
  return h('div', { class: 'login' }, h('h1', {}, 'Salary Tracker'), h('p', { class: 'muted' }, 'Сколько заработано, сколько выплачено и сколько ещё должны.'), form,
    h('button', { class: 'link', onclick: () => app.replaceChildren(loginView(!register)) }, register ? 'Уже есть аккаунт? Войти' : 'Создать аккаунт'));
}

/* ---------- Запуск ---------- */
const NAV = { home: 'Главная', calendar: 'Календарь', payments: 'Выплаты', history: 'История', more: 'Ещё' };
let renderId = 0;
async function render() {
  const id = ++renderId;
  const nav = $('#nav');
  nav.hidden = !state.user;
  if (!state.user) return app.replaceChildren(loginView());
  const hash = location.hash.slice(1);
  const name = Object.hasOwn(NAV, hash) ? hash : 'home';
  nav.replaceChildren(...Object.entries(NAV).map(([k, t]) => h('a', { href: `#${k}`, 'aria-current': k === name ? 'page' : null }, t)));
  let content;
  try { content = await views[name](); } catch (e) {
    if (!state.user) return;
    content = [h('p', { class: 'bad', role: 'alert' }, e.message), h('button', { onclick: () => render() }, 'Повторить')];
  }
  if (id === renderId && state.user) app.replaceChildren(h('div', {}, content));
}
async function refresh() {
  state.jobs = await api('GET', '/jobs');
  await render();
}
window.addEventListener('hashchange', () => { state.selecting = null; $('#toast').replaceChildren(); render(); window.scrollTo(0, 0); });

try { Object.assign(state, await api('GET', '/me')); await refresh(); } catch (e) {
  state.user = null;
  render();
  if (e.status !== 401) toast(e.message);
}
