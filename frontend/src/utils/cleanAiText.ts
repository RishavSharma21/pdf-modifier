/**
 * Strip markdown stars, hash headings, code fences, and comment syntax from AI output
 * so responses render cleanly and professionally in chat and inserted PDF text.
 */
export function cleanAiText(raw: string, trimResult: boolean = true): string {
  if (!raw) return '';

  let text = raw
    // Remove HTML/block comments and code fences
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
    .replace(/```/g, '')
    // Remove horizontal rule lines made of stars/dashes/underscores
    .replace(/^\s*([*\-_])\1{2,}\s*$/gm, '')
    // Strip leading comment tokens on lines (preserving URLs like https://)
    .replace(/^\s*(?:\/\/|\/\*|\*\/)\s?/gm, '')
    // Strip markdown heading hashes (#, ##, ###)
    .replace(/^\s*#{1,6}\s+/gm, '')
    // Convert markdown star/dash bullets at line starts to clean Unicode bullets
    .replace(/^\s*[*-]\s+/gm, '• ')
    // Strip bold/italic wrappers and stray asterisks
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*/g, '')
    // Normalize excessive blank lines
    .replace(/\n{3,}/g, '\n\n');

  return trimResult ? text.trim() : text.replace(/^\s+/, '');
}
