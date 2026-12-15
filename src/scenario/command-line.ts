/**
 * Splits a command line into words without involving a shell: whitespace
 * separates words, and single or double quotes group them. No variable
 * expansion, globbing or escaping happens. Returns `undefined` for an
 * unterminated quote.
 */
export function splitCommandLine(line: string): string[] | undefined {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: '"' | "'" | undefined;

  for (const character of line) {
    if (quote !== undefined) {
      if (character === quote) {
        quote = undefined;
      } else {
        current += character;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
      inWord = true;
    } else if (/\s/.test(character)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
    } else {
      current += character;
      inWord = true;
    }
  }

  if (quote !== undefined) {
    return undefined;
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}
