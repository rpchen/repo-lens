// Normalize existing runtime input into the shared legacy contract; do not invent v2 evidence.
export function normalizeLegacy(input) {
  const multi = Array.isArray(input.repositories);
  return {
    ...input,
    repositories: multi ? input.repositories : [{upstream:input.upstream, sha:input.sha, origin:input.origin, repoWeb:input.repoWeb}],
    diagramRepositories: input.diagramRepositories ?? {},
    legacyMulti: multi,
  };
}
