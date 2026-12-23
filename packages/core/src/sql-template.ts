export function isTemplate(value: unknown): value is TemplateStringsArray {
  return Array.isArray(value) && 'raw' in value
}

/** Cooked template text, or the raw text where an invalid escape such as \1 leaves it undefined. */
export function templateText(strings: TemplateStringsArray, index: number): string {
  return strings[index] ?? strings.raw[index] ?? ''
}
