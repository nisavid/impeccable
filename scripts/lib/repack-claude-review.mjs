// Which files of upstream's Claude plugin need a reviewed pin. This module holds
// that decision and nothing else. The builder enforces whatever it says: a file
// that needs a pin must have one that matches the built bytes and mode, and a
// pin on any other file is refused.
export const HOOKS_SOURCE = 'plugin/hooks/hooks.json';
export const SKILL_SOURCE_PREFIX = 'plugin/skills/impeccable/';
export const AGENT_SOURCE_PREFIX = 'plugin/agents/';

// Takes a path in the source commit. Everything under SKILL_SOURCE_PREFIX is
// built from the signed Claude copy: runtime files and executables are bound by
// their equality with the reviewed Codex copy, and the rest is copied content.
export const needsReviewedPin = path => path === HOOKS_SOURCE || path.startsWith(AGENT_SOURCE_PREFIX);
