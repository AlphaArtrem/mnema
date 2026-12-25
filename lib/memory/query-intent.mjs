// What a query asks about: the present, a past time, or nothing in particular.
//
// Search ranks the same pool differently by intent (currency-rank.mjs): a
// question about now prefers trusted live state over dated history, a question
// about a past date prefers the history, and a question with no time in it
// leans mildly to the present. Pure and deterministic; no model is involved.
//
//   present  current, currently, now, live, today, latest, still, presently,
//            "right now", "at the moment", or a present-tense question (is,
//            are, does, do, what's) with no past date or version in it
//   past     an explicit date (2025-11, 2025-11-03, "March 2025") or a word
//            like was, were, "used to", previously, history, historical,
//            originally. "in v12" or "version 12" counts as past only beside
//            one of those words. "before", "old" and "earlier" do not count:
//            "check X before deploying" and "old servers" ask about now
//   neutral  anything else
//
// Past cues win over present cues only when the query names an explicit date;
// otherwise the present wins, so "is it still 12 or was it 8" asks about now.

// A word on its own: not part of a path, an identifier, or a hyphenated name
// (`old-migrate.sh`, `live-data`).
const edge = (words) => new RegExp(`(?<![\\w./-])(?:${words})(?![\\w/-])`, 'i');

const PRESENT_WORDS = edge('current|currently|now|live|today|latest|still|presently|right\\s+now|at\\s+the\\s+moment');
const PRESENT_QUESTION = /^\s*(?:is|are|does|do|what's|what\s+is|what\s+are|what\s+does|what\s+do)\b/i;
const PAST_WORDS = edge('was|were|used\\s+to|previously|history|historical|originally');

const MONTH = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const EXPLICIT_DATE = new RegExp(`(?<![\\w.-])\\d{4}-(?:0[1-9]|1[0-2])(?:-\\d{2})?(?![\\w-])|\\b(?:${MONTH})\\.?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?\\d{4}\\b`, 'i');
const VERSION_CUE = /\b(?:in\s+v\d+|version\s+\d+|v\d+)\b/i;

export function queryIntent(query) {
  const text = String(query ?? '');
  const dated = EXPLICIT_DATE.test(text);
  const past = dated || PAST_WORDS.test(text);
  // A date or a version in a question ("what is the limit in v12") names
  // another time, so the question form alone no longer means now.
  const present = PRESENT_WORDS.test(text) || (PRESENT_QUESTION.test(text) && !dated && !VERSION_CUE.test(text));
  if (past && (!present || dated)) return 'past';
  if (present) return 'present';
  return 'neutral';
}

// Imported inventory (one script record per repo script, one record per
// imported commit) crowds natural-language questions, so search steps it back
// (currency-rank.mjs, `inventory`). It must not when the question is plausibly
// asking for the inventory item itself, which the raw query shows:
//
//   script and commit   a path ("tools/check.sh") or a file name ("check.mjs")
//   script              "run <script-like name>" or "how do I run <name>"
//   commit              the word "commit" or "commits"
//
// Returns { script, commit }: true where the demotion must not apply.
const FILE_EXTENSIONS = 'mjs|cjs|js|jsx|ts|tsx|py|sh|rb|go|json|sql|md|yaml|yml|toml';
const NAMES_FILE = new RegExp(`/|[\\w-]\\.(?:${FILE_EXTENSIONS})(?![\\w-])`, 'i');
const RUN_REQUEST = /^\s*(?:(?:how\s+(?:do|can|should|would)\s+(?:i|we|you)\s+|how\s+to\s+|please\s+)?run)\b(.*)$/i;
// A name, not an English phrase: letters or digits joined by a dot, hyphen, or underscore.
const SCRIPT_LIKE = /[A-Za-z0-9][._-][A-Za-z0-9]/;
const COMMIT_WORD = /\bcommits?\b/i;
const FILE_LIST_WORD = /\b(?:files?|paths?|artifacts?|outputs?)\b/i;

export function inventoryExemptions(query) {
  const text = String(query ?? '');
  const file = NAMES_FILE.test(text);
  const run = RUN_REQUEST.exec(text);
  const script = file || (run !== null && SCRIPT_LIKE.test(run[1]));
  return {
    script,
    // An archived code dump is wanted exactly when a script is.
    code: script,
    files: file || FILE_LIST_WORD.test(text),
    commit: file || COMMIT_WORD.test(text),
  };
}

// A question that asks for the plan itself ("what was pre-registered for F5",
// "the proposal for X"), so a plan doc must not step back behind its results
// (currency-rank.mjs, `plan`).
const PLAN_REQUEST = edge('pre-?registration|pre-?registered|pre-?register|plan|plans|planned|proposal|proposals|what\\s+was\\s+registered');

export function asksForPlan(query) {
  return PLAN_REQUEST.test(String(query ?? ''));
}

// A question that asks for open work, blockers, or pending TODOs, so
// unresolved `open_question` records keep their full rank (currency-rank.mjs).
const OPEN_QUESTION_REQUEST = edge('open\\s+questions?|unresolved|unknowns?|todos?|to-?dos?|blockers?');
const OPEN_STATE_QUESTION = /\bwhat(?:'s|\s+is)\s+(?:open|left|pending|blocked)\b/i;

export function asksForOpenQuestions(query) {
  const text = String(query ?? '');
  return OPEN_QUESTION_REQUEST.test(text) || OPEN_STATE_QUESTION.test(text);
}
