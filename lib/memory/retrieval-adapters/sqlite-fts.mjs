// Lexical retrieval adapter: scores candidates with the deterministic lexical scorer
// (lexical.mjs). It always runs and always has weight 1. The name dates from a
// SQLite index that only confirmed this ranking; policies and saved results use it.
import { LEXICAL_FIELD_COUNT, lexicalStoreKeyOf, lexicalVersion, prepareCorpus, rankLexical } from '../lexical.mjs';
import { openLexicalStore } from '../lexical-store.mjs';
import { LEXICAL_ADAPTER } from './config.mjs';

// MNEMA_LEXICAL_STORE=off|0|false|no keeps tokenizing in memory and never
// reads or writes cache/lexical-store.bin.
const storeEnabled = () => !['off', '0', 'false', 'no'].includes(String(process.env.MNEMA_LEXICAL_STORE ?? '').trim().toLowerCase());

export function createSqliteFtsAdapter() {
  // The persistent lexical document store (Phase 42.7): documents are loaded
  // from it instead of re-tokenized. Null when disabled or unusable; the store
  // is an accelerator, so a failure here never fails the adapter.
  let store = null;
  let storeNotes = [];
  let attemptedSize = -1;

  async function prepareStore(context) {
    store = null;
    if (!storeEnabled()) return;
    try {
      store = await openLexicalStore(context.root, { version: await lexicalVersion(), fields: LEXICAL_FIELD_COUNT, notes: storeNotes });
    } catch (error) {
      store = null;
      storeNotes.push(`lexical store unavailable: ${error.message.split('\n')[0]}`);
    }
  }

  // Persists documents added while ranking. Skipped when nothing was added
  // since the last attempt (a session ranks several groups); a busy or
  // changed file is not retried, the next search rebuilds what is missing.
  async function persistStore(context) {
    if (!store?.dirty || store.size === attemptedSize) return;
    // Only when a write will happen: mark every row a live record still has as
    // used, whatever filter this session ranked with, so a narrow search never
    // evicts rows a broader one needs. A lookup adds and tokenizes nothing.
    if (store.pruneDue && Array.isArray(context.corpus)) for (const record of context.corpus) store.lookup(lexicalStoreKeyOf(record));
    attemptedSize = store.size;
    const result = await store.persist();
    if (!result.written && !['clean', 'changed', 'busy'].includes(result.reason)) storeNotes.push(`lexical store not saved: ${result.reason}`);
  }

  return {
    name: LEXICAL_ADAPTER,
    kind: 'lexical',
    weight: 1,
    // Reads records only (lexical.mjs keeps its documents in a WeakMap), so the
    // session passes them without a copy.
    readOnly: true,
    async available(context) {
      await prepareStore(context);
      return { ok: true, detail: 'in-memory lexical scoring' };
    },
    async search(query, candidates, { context, limit }) {
      const ranked = rankLexical(candidates, query, prepareCorpus(candidates, { store }));
      // Awaited on purpose: a CLI process waits for pending writes before exiting anyway, and tests rely on the file existing after the first search.
      await persistStore(context);
      const notes = storeNotes;
      storeNotes = [];
      return {
        hits: ranked.map(({ record, score }) => ({ id: record.id, score, reason: `lexical score ${score}` })),
        notes,
      };
    },
  };
}
