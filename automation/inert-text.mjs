// Text that a comment quotes from an Issue, a request or an error message.

/**
 * One line in a code span: GitHub renders no Markdown, HTML, mention, reference or URL inside it. Comment delimiters
 * are broken up, so a marker reader finds only the markers its own writer put into the comment.
 */
export function inertText(value) {
  const line = String(value ?? '').replace(/[\p{C}\p{Z}\s]+/gu, ' ').replaceAll('`', "'")
    .replaceAll('<!--', '<! --').replaceAll('-->', '-- >').trim();
  return `\`${line || '(empty)'}\``;
}

/** JSON for a hidden marker: parses back to the same value and never contains a comment delimiter. */
export const inertJson = value => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
