// Tests written before AI review and embeddings became on by default assert
// behaviour without them. `withAiOff` fills the old "off" values into any
// policy section the test did not set itself, so those tests stay about what
// they test. A test that names a value keeps it.
export function withAiOff(policy = {}) {
  const autoReview = policy.auto_review ?? {};
  const retrieval = policy.retrieval ?? {};
  const embeddings = retrieval.adapters?.embeddings ?? {};
  return {
    ...policy,
    auto_review: { ...autoReview, trigger: autoReview.trigger ?? [], ai: { ...autoReview.ai, provider: autoReview.ai?.provider ?? 'none' } },
    retrieval: { ...retrieval, adapters: { ...retrieval.adapters, embeddings: { ...embeddings, enabled: embeddings.enabled ?? false } } },
  };
}
