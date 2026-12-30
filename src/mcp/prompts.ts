/**
 * Starter prompts. Starting points, not modes: each is just a first message. The focus goes on its own last line,
 * so the text reads the same whether a client fills it in, leaves it out, or (OpenCode) passes "$1".
 */
export interface Prompt { name: string; title: string; text: string }

export const FOCUS = "Anything specific";
export const promptDescription = (p: Prompt) => `${p.title}, live on the connected SP-404MKII`;
export const promptText = (p: Prompt, focus?: string) => (focus?.trim() ? `${p.text}\n\nFocus: ${focus.trim()}` : p.text);

export const PROMPTS: Prompt[] = [
  { name: "jam", title: "Jam with me", text: "Let's jam on my SP-404MKII. Check status and the project's pads, then listen to what I play, a phrase at a time (one events call with waitMs 45000, not many short ones), and answer musically with trigger_pads or play_pattern." },
  { name: "coach", title: "Coach my playing", text: "Watch me play my SP-404MKII and coach me as I go: listen to a few bars at a time with one analyze_playing call (listenSeconds 15 or more), and give one short, concrete note at a time." },
  { name: "practice", title: "Practice drill", text: "Give me a practice drill on my SP-404MKII. Pick or write a short pattern that suits my pads and level, and play it for me with play_pattern. Then count me in and let me play it to a click (play_pattern with clickPad, countIn and muted) while you listen and score it (compare_playing with listenSeconds). Tell me the one thing to fix, and go again." },
  { name: "teach", title: "Teach me something", text: "Teach me a technique on my SP-404MKII (the focus below, if there is one). Demonstrate it on the unit with trigger_pads or play_pattern, then have me try it and check what I played with events and analyze_playing." },
  { name: "produce", title: "Produce with me", text: "Help me build a track on my SP-404MKII. Look at the project (pads, patterns, settings), make or load sounds onto pads, shape them with set_pad, chop_pad and effects, write patterns and chains, and audition as we go. Everything can be undone, so try things." },
];
