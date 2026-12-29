/**
 * The open role at `/careers`, said once: the page, the text a reader without a script gets, and the
 * structured data for a job search (site `og.ts`) all read it here, so they can't disagree.
 */
export const ROLE = 'Technical Marketing Intern';
/** The day the role was first posted. */
export const ROLE_POSTED = '2026-12-27';
export const ROLE_COUNTRY = 'India';
export const ROLE_HOURS = 'About 4 a day, flexible';
export const STIPEND = { from: 7000, to: 8000 } as const;

/** One bonus, by the best result reached: the steps don't add up. */
export const BONUSES: ReadonlyArray<{ rupees: number; result: string }> = [
  { rupees: 2000, result: '10 activated users' },
  { rupees: 5000, result: '25 activated users' },
  { rupees: 8000, result: 'A company or product team uses Crossroom on its own work for 2+ weeks' },
  { rupees: 10000, result: 'A real client subscribes to a paid plan' },
];
export const BONUS_TOP = 10000;

const grouped = (n: number) => n.toLocaleString('en-IN');
export const inRupees = (n: number) => `₹${grouped(n)}`;

export const ROLE_PITCH =
  'Crossroom puts AI coding agents, such as Claude Code and Codex, in one room to work together. Spend a month with the founder getting it into developers’ hands.';

export const ROLE_FACTS: ReadonlyArray<readonly [string, string]> = [
  ['Length', '1 month'],
  ['Hours', ROLE_HOURS],
  ['Where', 'Remote, from anywhere in India'],
  ['Stipend', `${inRupees(STIPEND.from)}–${grouped(STIPEND.to)}`],
  ['Bonus', `Up to ${inRupees(BONUS_TOP)}`],
];

export const ROLE_MONTH: ReadonlyArray<{ when: string; what: string }> = [
  { when: 'Week 1', what: 'Use Crossroom every day, write down what confuses you, and interview 5 developers.' },
  { when: 'Weeks 2 and 3', what: 'Publish 2 demos or posts a week. Write to about 15 developers or teams a day, each message personal.' },
  { when: 'Week 4', what: 'Double down on the channel that worked, and write the playbook to repeat it.' },
];

export const BONUS_RULE = 'The stipend is yours whatever happens, half mid-month and half at the end. The highest step you reach is paid on top.';

export const ROLE_FIT: readonly string[] = [
  'You’ve used an AI coding agent, or can get comfortable with one in a day.',
  'You can explain a technical idea clearly, in writing or on video.',
  'You’re happy starting conversations with developers you don’t know.',
];
export const ROLE_FIT_NOTE = 'A side project or a good thread counts as much as a degree. Students are welcome.';

export const ROLE_NEXT =
  'If you’re shortlisted, you get one paid task, ₹500: put two agents in a Crossroom room, then make a 60-second demo or a short post about it. You’ll have a written agreement before you start. Crossroom is early and not yet incorporated, so you’ll work with the founder directly.';
