/** Finding known phrases in a list of words. A phrase is written without spaces, so "new wave", "New-Wave" and "newwave" are one. */
export type Phrases<A> = Map<string, A>;

const LONGEST = 6;

/** The longest known phrase at each place, from left to right, and the words that weren't in any. `fits` can turn one down by the word before it. */
export function lookUp<A>(words: string[], phrases: Phrases<A>, fits: (phrase: string, before?: string) => boolean = () => true): { found: A[]; rest: string[] } {
  const found: A[] = [], rest: string[] = [];
  for (let i = 0; i < words.length;) {
    let n = Math.min(LONGEST, words.length - i);
    for (; n; n--) {
      const phrase = words.slice(i, i + n).join("");
      if (phrases.has(phrase) && fits(phrase, words[i - 1])) break;
    }
    if (n) found.push(phrases.get(words.slice(i, i + n).join(""))!);
    else rest.push(words[i]!);
    i += n || 1;
  }
  return { found, rest };
}
