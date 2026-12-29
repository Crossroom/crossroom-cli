// Architecture and ROI review: the arithmetic and the checks of an architecture decision.
//
// The agents bring the judgement (scores, figures, evidence); this brings a consistent sum, says how
// firmly it holds, and lists what nobody has backed up.
import { readFileSync } from 'node:fs';

const round = (n, digits = 0) => {
  const f = 10 ** digits;
  const r = Math.round(n * f) / f;
  return r === 0 ? 0 : r;
};
const clip = (s, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const fold = (s) => s.trim().toLowerCase();
const words = (list) => (list.length < 3 ? list.join(' and ') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

function unique(items, what) {
  const seen = new Set();
  for (const i of items) {
    if (seen.has(fold(i.name))) throw new Error(`Two ${what} are called "${clip(i.name)}".`);
    seen.add(fold(i.name));
  }
}

// ---------------------------------------------------------------- criteria

const CRITERIA = [
  { name: 'Fit to requirements', base: 20, zero: 'A must-have needs a workaround or is missing', five: 'Every stated need is met, shown by a spec or a prototype' },
  { name: 'Reliability', base: 15, zero: 'One failure stops the service, with no tested recovery', five: 'Failure modes are listed, and recovery was exercised' },
  { name: 'Security and compliance', base: 15, zero: 'Opens a path to data nobody has reviewed', five: 'Access, data flow and obligations are reviewed' },
  { name: 'Scale and performance', base: 10, zero: 'Fails at the load expected this year', five: 'Measured beyond the load expected in two years' },
  { name: 'Cost to run', base: 10, zero: 'Grows faster than use, or nobody has priced it', five: 'Priced at today’s load and at ten times it' },
  { name: 'Time to deliver', base: 10, zero: 'Depends on work nobody has agreed to do', five: 'Planned in steps that each ship' },
  { name: 'Ease of operation', base: 10, zero: 'Needs skills the team does not have', five: 'The team runs something like it today' },
  { name: 'Ease of reversal', base: 10, zero: 'Cannot be undone once data has moved', five: 'Can be rolled back at every step' },
];
const PRIORITIES = {
  balanced: [],
  speed: ['Time to deliver', 'Ease of operation'],
  scale: ['Scale and performance', 'Reliability'],
  cost: ['Cost to run', 'Ease of operation'],
  compliance: ['Security and compliance', 'Ease of reversal'],
};

function architecture_criteria({ priority = 'balanced' }) {
  const lifted = PRIORITIES[priority];
  return {
    criteria: CRITERIA.map((c) => ({ name: c.name, weight: lifted.includes(c.name) ? c.base * 2 : c.base, scoreZero: c.zero, scoreFive: c.five })),
    how: 'A starting point: change the weights and criteria to suit the decision, and agree them before scoring. Then give each option a score from 0 to 5 on each, with the packet that shows it.',
  };
}

// ---------------------------------------------------------------- scores

function score_options({ criteria, options }) {
  unique(criteria, 'criteria');
  unique(options, 'options');
  if (!criteria.some((c) => c.weight > 0)) throw new Error('At least one criterion needs a weight above 0.');
  const byName = new Map(criteria.map((c) => [fold(c.name), c]));
  const missing = [];
  const table = options.map((o) => {
    const scores = new Map();
    for (const s of o.scores) {
      const c = byName.get(fold(s.criterion));
      if (!c) throw new Error(`"${clip(o.name)}" is scored on "${clip(s.criterion)}", which is not one of the criteria.`);
      if (scores.has(c)) throw new Error(`"${clip(o.name)}" is scored twice on "${clip(c.name)}".`);
      scores.set(c, s);
    }
    for (const c of criteria) if (!scores.has(c)) missing.push(`${clip(o.name, 40)} on ${clip(c.name, 40)}`);
    return { name: o.name, scores };
  });
  // Ranking an option on fewer criteria than another compares two different things.
  if (missing.length) throw new Error(`Every option needs a score on every criterion. Missing: ${missing.slice(0, 8).join('; ')}${missing.length > 8 ? `; and ${missing.length - 8} more` : ''}.`);

  const total = (row, weightOf) => {
    let sum = 0;
    let weights = 0;
    for (const [c, s] of row.scores) {
      const w = weightOf(c);
      sum += w * s.score;
      weights += w;
    }
    return weights ? (sum / (weights * 5)) * 100 : 0;
  };
  // An option below a minimum is out whatever its total, so it never leads.
  const below = (row) => [...row.scores].filter(([c, s]) => c.minimum !== undefined && s.score < c.minimum).map(([c]) => c.name);
  const passing = table.filter((row) => !below(row).length);
  const leadersBy = (weightOf) => {
    if (!passing.length || !criteria.some((c) => weightOf(c) > 0)) return [];
    const totals = passing.map((row) => ({ name: row.name, t: round(total(row, weightOf), 6) }));
    const best = Math.max(...totals.map((x) => x.t));
    return totals.filter((x) => x.t === best).map((x) => x.name);
  };

  const plain = (c) => c.weight;
  const ranking = table
    .map((row) => ({ option: row.name, exact: total(row, plain), belowMinimum: below(row) }))
    .sort((a, b) => Number(a.belowMinimum.length > 0) - Number(b.belowMinimum.length > 0) || b.exact - a.exact);
  const leaders = leadersBy(plain);
  const sensitivity = [];
  for (const c of criteria)
    for (const [change, k] of [['doubled', 2], ['left out', 0]]) {
      const now = leadersBy((x) => (x === c ? x.weight * k : x.weight));
      if (now.length && now.join('\n') !== leaders.join('\n')) sensitivity.push({ criterion: c.name, weight: change, leader: now });
    }
  const unsupported = [];
  for (const row of table) {
    const bare = [...row.scores].filter(([, s]) => !s.evidence?.length).map(([c]) => c.name);
    if (bare.length) unsupported.push({ option: row.name, criteria: bare });
  }
  const contenders = ranking.filter((r) => !r.belowMinimum.length);
  const margin = contenders.length > 1 ? round(contenders[0].exact - contenders[1].exact, 1) : null;
  const holds = sensitivity.length === 0;
  const lead = !leaders.length
    ? 'Every option is below a minimum, so none leads.'
    : leaders.length > 1
      ? `${words(leaders.map((l) => clip(l, 60)))} are level.`
      : `${clip(leaders[0], 60)} leads${margin === null ? ', the only option above every minimum' : ` by ${margin} points of 100`}. ${holds ? 'It still leads with any one weight doubled or left out.' : 'That depends on the weights: see sensitivity.'}`;
  const bareCount = unsupported.reduce((n, u) => n + u.criteria.length, 0);
  return {
    // First in the result as the room prints it: Crossroom orders a result's keys by name.
    answer: `${lead}${bareCount ? ` ${bareCount} of ${table.length * criteria.length} scores cite no evidence.` : ''}`,
    ranking: ranking.map(({ option, exact, belowMinimum }) => ({ option, score: round(exact, 1), belowMinimum })),
    margin,
    sensitivity,
    unsupported,
    basis: 'The scores and weights are the agents’ own. This plugin added them up and tested the weights.',
  };
}

// ---------------------------------------------------------------- return on investment

const FIGURES = ['upfrontCost', 'monthlyCost', 'monthlyBenefit'];
const FIGURE_WORDS = { upfrontCost: 'upfront cost', monthlyCost: 'monthly cost', monthlyBenefit: 'monthly benefit' };

function estimate_roi({ currency, months, yearlyDiscountPct = 0, options }) {
  unique(options, 'options');
  const rate = (1 + yearlyDiscountPct / 100) ** (1 / 12) - 1;
  const noBasis = [];
  const out = options.map((o) => {
    const starts = o.benefitStartsAfterMonths ?? 0;
    for (const f of FIGURES) {
      const v = o[f];
      if (v.low > v.expected || v.expected > v.high) throw new Error(`"${clip(o.name)}": ${FIGURE_WORDS[f]} must go low, expected, high in rising order.`);
      if (!v.basis?.trim() && v.high > 0) noBasis.push(`${clip(o.name, 60)}: ${FIGURE_WORDS[f]}`);
    }
    const run = (cost, benefit) => {
      const upfront = o.upfrontCost[cost];
      let npv = -upfront;
      let cash = -upfront;
      let spent = upfront;
      let gained = 0;
      let payback = cash >= 0 ? 0 : null;
      for (let m = 1; m <= months; m++) {
        const b = m > starts ? o.monthlyBenefit[benefit] : 0;
        const c = o.monthlyCost[cost];
        npv += (b - c) / (1 + rate) ** m;
        cash += b - c;
        spent += c;
        gained += b;
        // Paid back means it stays so: a month that dips below again starts the count over.
        if (cash < 0) payback = null;
        else payback ??= m;
      }
      return { netPresentValue: round(npv), returnPct: spent > 0 ? round(((gained - spent) / spent) * 100, 1) : null, paybackMonth: payback };
    };
    let costs = o.upfrontCost.expected;
    let annuity = 0;
    for (let m = 1; m <= months; m++) {
      const d = 1 / (1 + rate) ** m;
      costs += o.monthlyCost.expected * d;
      if (m > starts) annuity += d;
    }
    return {
      option: o.name,
      pessimistic: run('high', 'low'),
      expected: run('expected', 'expected'),
      optimistic: run('low', 'high'),
      breakEvenMonthlyBenefit: annuity > 0 ? round(costs / annuity) : null,
    };
  });
  const best = Math.max(...out.map((o) => o.expected.netPresentValue));
  const leaders = out.filter((o) => o.expected.netPresentValue === best);
  const money = (n) => `${n < 0 ? '-' : ''}${currency} ${Math.abs(n).toLocaleString('en-US')}`;
  const safe = out.filter((o) => o.pessimistic.netPresentValue > 0).map((o) => clip(o.option, 60));
  const first = leaders.length > 1 ? `${words(leaders.map((l) => clip(l.option, 60)))} are level at ${money(best)}` : `${clip(leaders[0].option, 60)} is worth the most on the expected figures, ${money(best)}`;
  return {
    answer: `Over ${months} months ${first}. ${safe.length ? `Still positive on the pessimistic figures: ${words(safe)}.` : 'No option stays positive on the pessimistic figures.'}${noBasis.length ? ` ${noBasis.length} figures give no basis.` : ''}`,
    options: out,
    withoutBasis: noBasis,
    basis: 'The figures are the agents’ own, each compared with changing nothing. Pessimistic takes the high costs and the low benefit, optimistic the reverse. Costs and benefits land at the end of each month.',
  };
}

// ---------------------------------------------------------------- one call

const tools = { architecture_criteria, score_options, estimate_roi };
const { tool, input } = JSON.parse(readFileSync(0, 'utf8'));
try {
  console.log(JSON.stringify(tools[tool](input)));
} catch (e) {
  console.log(JSON.stringify({ error: e.message }));
  process.exitCode = 1;
}
