// vura.io docs search on Headband: the search box (../search.js) asks a
// Headband index of the docs' titles, headings and text, and falls back to a
// title filter when Headband does not answer.
//
// The index lives in zvndev's Headband project "Vura docs" (6CgjRH8Qq_Ix), on
// its `main` branch. The deploy workflow's build fills it (build-step.mjs). Its
// GitHub environment `docs-search` holds VURA_DOCS_SEARCH_KEY, a branch search
// key that is inlined into /search.js (a search key is meant for browsers), and
// VURA_DOCS_ADMIN_KEY, a branch admin key the build's sync uses (a secret).

/** The index uid. */
export const DOCS_SEARCH_INDEX = 'vura-docs';

/** Where the box and the sync reach Headband, unless an env var says otherwise. */
export const DOCS_SEARCH_DEFAULT_HOST = 'https://api.headband.dev';

/**
 * The index's settings. Searchable attributes are in ranking order: a match in a
 * title beats one in a heading, then the page's title, then prose, then code.
 * Typo tolerance from four letters ("confg"), two typos from eight. Ties go to
 * the record that comes first in the docs' reading order.
 */
export const DOCS_SEARCH_SETTINGS = {
  searchableAttributes: ['title', 'headings', 'pageTitle', 'body', 'code'],
  displayedAttributes: ['id', 'page', 'anchor', 'title', 'pageTitle', 'group', 'body'],
  rankingRules: ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness', 'order:asc'],
  typoTolerance: { enabled: true, minWordSizeForTypos: { oneTypo: 4, twoTypos: 8 } },
};
