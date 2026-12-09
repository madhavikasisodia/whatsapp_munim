export function classifyMatches(matches) {
  if (!matches.length) return { match_type: 'not_found', matches: [] };
  if (matches[0].score === 1) return { match_type: 'exact_match', matches: [matches[0]] };
  const closeMatches = matches.filter((match) => match.score >= 0.6 && matches[0].score - match.score <= 0.15);
  if (closeMatches.length > 1) return { match_type: 'multiple_matches', matches: closeMatches };
  return { match_type: 'fuzzy_match', matches };
}
