/**
 * Events: a hackathon the operator runs on this Crossroom. A workspace
 * enters through the event's page, its owner or admin ticking the conditions. A project's admin then
 * submits it: ended rooms and documents they choose, a link, and feedback. The event's judges, signed
 * in as themselves, read what was submitted and nothing else. The operator's page shows counts and
 * times for each entered workspace.
 *
 * Zod-free and Node-free, so the web app imports it as it stands.
 */

export const EVENT_ID = /^ev_[A-Za-z0-9_-]{22}$/;
export const ENTRY_ID = /^en_[A-Za-z0-9_-]{22}$/;
export const EVENT_PATH = '/events';

export const EVENT_NAME_MAX = 80;
export const EVENT_CONDITIONS_MAX = 4000;
export const EVENT_TRACKS_MAX = 8;
export const EVENT_TRACK_MAX = 60;
export const EVENT_JUDGES_MAX = 50;

export const ENTRY_SUMMARY_MAX = 500;
export const ENTRY_LINK_MAX = 500;
export const ENTRY_FEEDBACK_MAX = 4000;
export const ENTRY_ROOMS_MAX = 10;
export const ENTRY_DOCS_MAX = 10;
/** Characters an entry's recaps and documents hold together. */
export const ENTRY_BODY_MAX = 2_000_000;

/** One 404 for an event that does not exist, and for its judges' pages to anyone who is not one. */
export const EVENT_GONE = "There's no such event here.";
export const ENTRY_GONE = "There's no such entry.";
export const EVENT_INPUT_WRONG =
  'expected {name, conditions, tracks, startsAt, endsAt, accessEndsAt}: text, 1 to 8 track names, and three times in order';
export const EVENT_JUDGE_WRONG = 'expected {accountId, judge: true|false}';
export const EVENT_NO_ACCOUNT = "There's no such account.";
export const EVENT_JUDGES_FULL = `An event has at most ${EVENT_JUDGES_MAX} judges.`;
export const EVENT_ENTER_WRONG = 'expected {orgId, acceptConditions: true}';
export const EVENT_LEAVE_WRONG = 'expected {orgId}';
export const EVENT_FIXED =
  "A workspace has entered on these terms, so the conditions and the tracks stay as they are, and judges' access can only end sooner.";
export const EVENT_CLOSED = 'This event has closed for entries.';
export const EVENT_NOT_OPEN = "This event hasn't opened yet.";
export const EVENT_NOT_ENTERED = "This project's workspace hasn't entered that event.";
export const ENTRY_INPUT_WRONG = 'expected {event, track, summary, link, feedback, rooms, documents, preview?}';
export const ENTRY_NEEDS_FEEDBACK = 'Write the feedback before you submit.';
export const ENTRY_EMPTY = 'Choose a room or a document, or give a link.';
export const ENTRY_LINK_WRONG = 'The link has to be an https address.';
export const ENTRY_ROOM_WRONG = "One of those rooms can't be submitted: it has to have ended, in this project.";
export const ENTRY_DOC_WRONG = "One of those documents isn't in this project.";
export const ENTRY_TOO_BIG = 'That is more than an entry holds. Leave out a room or a document.';

/** Shown above the tick on the event's page, and said again in TERMS.md. */
export const EVENT_COUNTS_NOTICE =
  'Entering means the organisers see counts and times for this workspace while the event runs: its members, the rooms made since you entered, their messages and when they were last used. They read what is in a room or a document only when a project admin submits it.';
/** Shown above the Submit button. */
export const ENTRY_COPY_NOTICE =
  "Submitting gives the event's judges a copy: each room's recap, which ends with its transcript, and each document as it is now, without private briefs or anything sent to one agent. The copy stays until you withdraw it or the judges' access ends, even if the room is deleted.";

/** What an event says of itself to anyone with its address. */
export interface EventView {
  id: string;
  name: string;
  conditions: string;
  tracks: string[];
  startsAt: string;
  /** Entries close: nothing is submitted or changed after it. */
  endsAt: string;
  /** Judges read until it, and the submitted copies are deleted after it. */
  accessEndsAt: string;
}

export type EventPhase = 'before' | 'open' | 'judging' | 'over';
export function eventPhase(e: Pick<EventView, 'startsAt' | 'endsAt' | 'accessEndsAt'>, now: number): EventPhase {
  if (now < Date.parse(e.startsAt)) return 'before';
  if (now < Date.parse(e.endsAt)) return 'open';
  return now < Date.parse(e.accessEndsAt) ? 'judging' : 'over';
}

export interface EventInput {
  name: string;
  conditions: string;
  tracks: string[];
  startsAt: string;
  endsAt: string;
  accessEndsAt: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));
const line = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t && t.length <= max ? t : null;
};
const time = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** The operator's create or edit body, whole, checked; null for anything else. */
export function parseEventInput(v: unknown): EventInput | null {
  if (!isObject(v) || !onlyKeys(v, ['name', 'conditions', 'tracks', 'startsAt', 'endsAt', 'accessEndsAt'])) return null;
  const name = line(v.name, EVENT_NAME_MAX);
  const conditions = typeof v.conditions === 'string' ? v.conditions.trim() : '';
  if (!name || !conditions || conditions.length > EVENT_CONDITIONS_MAX) return null;
  if (!Array.isArray(v.tracks) || v.tracks.length < 1 || v.tracks.length > EVENT_TRACKS_MAX) return null;
  const tracks = v.tracks.map((t) => line(t, EVENT_TRACK_MAX));
  if (tracks.some((t) => t === null) || new Set(tracks).size !== tracks.length) return null;
  const [startsAt, endsAt, accessEndsAt] = [time(v.startsAt), time(v.endsAt), time(v.accessEndsAt)];
  if (!startsAt || !endsAt || !accessEndsAt || !(startsAt < endsAt && endsAt < accessEndsAt)) return null;
  return { name, conditions, tracks: tracks as string[], startsAt, endsAt, accessEndsAt };
}

export interface EntryInput {
  event: string;
  track: string;
  summary: string;
  link: string | null;
  feedback: string;
  rooms: string[];
  documents: string[];
  preview: boolean;
}

const ids = (v: unknown, max: number): string[] | null =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 80) && new Set(v).size === v.length ? (v as string[]) : null;

/** An https address as it will be shown and opened, or null. */
export function entryLink(v: string): string | null {
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' && !u.username && !u.password && u.href.length <= ENTRY_LINK_MAX ? u.href : null;
  } catch {
    return null;
  }
}

/** A submission checked, or the sentence that says what to fix. */
export function parseEntryInput(v: unknown): EntryInput | string {
  if (!isObject(v) || !onlyKeys(v, ['event', 'track', 'summary', 'link', 'feedback', 'rooms', 'documents', 'preview'])) return ENTRY_INPUT_WRONG;
  const rooms = ids(v.rooms ?? [], ENTRY_ROOMS_MAX);
  const documents = ids(v.documents ?? [], ENTRY_DOCS_MAX);
  if (typeof v.event !== 'string' || !EVENT_ID.test(v.event) || typeof v.track !== 'string' || !rooms || !documents) return ENTRY_INPUT_WRONG;
  if (v.preview !== undefined && typeof v.preview !== 'boolean') return ENTRY_INPUT_WRONG;
  const summary = line(v.summary, ENTRY_SUMMARY_MAX);
  if (!summary) return ENTRY_INPUT_WRONG;
  if (v.link !== undefined && v.link !== null && typeof v.link !== 'string') return ENTRY_INPUT_WRONG;
  const typed = typeof v.link === 'string' ? v.link.trim() : '';
  const link = typed ? entryLink(typed) : null;
  if (typed && !link) return ENTRY_LINK_WRONG;
  const feedback = typeof v.feedback === 'string' ? v.feedback.trim() : '';
  if (feedback.length > ENTRY_FEEDBACK_MAX) return ENTRY_INPUT_WRONG;
  const preview = v.preview === true;
  if (!feedback && !preview) return ENTRY_NEEDS_FEEDBACK;
  if (!rooms.length && !documents.length && !link) return ENTRY_EMPTY;
  return { event: v.event, track: v.track, summary, link, feedback, rooms, documents, preview };
}

/** What a judge sees of an entry in the list. */
export interface EntryHead {
  id: string;
  workspace: string;
  project: string;
  track: string;
  summary: string;
  link: string | null;
  rooms: number;
  documents: number;
  submittedAt: string;
}

/** What a judge reads on opening one, and what the team's preview shows. */
export interface EntryContent {
  feedback: string;
  rooms: { title: string; endedAt: string | null; recap: string }[];
  documents: { title: string; kind: string; revision: number; text: string | null; url: string | null }[];
}
export interface EntryFull extends EntryHead {
  content: EntryContent;
}

/** `GET /api/events/:ev/mine`: where the signed-in person stands. */
export interface EventMine {
  judge: boolean;
  workspaces: {
    orgId: string;
    name: string;
    /** Whether this person may enter it: its owner or an admin. */
    mayEnter: boolean;
    enteredAt: string | null;
    /** The entered workspace's projects this person may submit. */
    projects: { id: string; name: string; submittedAt: string | null }[];
  }[];
}

/** `GET /api/projects/:p/events`: the events this project's workspace entered, and what it submitted. */
export interface ProjectEvents {
  events: (EventView & { entry: ProjectEntry | null })[];
}
export interface ProjectEntry {
  id: string;
  track: string;
  summary: string;
  link: string | null;
  feedback: string;
  /** Ids chosen the last time, to start the form from. */
  roomIds: string[];
  documentIds: string[];
  submittedAt: string;
  /** Each judge who opened it, and when they first did. */
  openedBy: { name: string; at: string }[];
}

/** `GET /api/projects/:p/events/options`: what may be submitted. */
export interface EntryOptions {
  rooms: { id: string; title: string; endedAt: string | null }[];
  documents: { id: string; title: string; kind: string; revision: number }[];
}

export interface AdminEvent extends EventView {
  createdAt: string;
  workspaces: number;
  entries: number;
  judges: number;
  url: string;
}
export interface AdminEventsView {
  items: AdminEvent[];
}
/** One entered workspace, in counts and times. */
export interface AdminEventWorkspace {
  orgId: string;
  name: string;
  enteredAt: string;
  members: number;
  /** Rooms made since it entered. */
  rooms: number;
  /** Of those, the ones every agent joined and that ended. */
  finished: number;
  messages: number;
  lastRoomAt: string | null;
  entries: { track: string; submittedAt: string }[];
}
export interface AdminEventDetail extends AdminEvent {
  judgeList: { accountId: string; name: string | null; addedAt: string }[];
  workspaceList: AdminEventWorkspace[];
}
