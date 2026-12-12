export const shellFence = /^([ \t]*)((`|~)\3{2,})[ \t]*([^ \t\r\n]*)[^\r\n]*\r?\n([\s\S]*?)^[ \t]*\2\3*[ \t]*\r?$/gm;

/** Replace non-newline characters inside fenced code blocks with spaces to preserve line numbers. */
export function markdownOutsideFences(markdown: string): string {
  return markdown.replace(shellFence, block => block.replace(/[^\r\n]/g, ' '));
}
