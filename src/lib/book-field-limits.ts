// nibble-api's bound on a book's title and author (BOOK_CUSTOM_TITLE_MAX,
// BOOK_AUTHOR_MAX) and on the vocab bookTitle/sectionTitle copied from them.
// Over it, /sync rejects the whole row and the client re-queued it on every
// sync, so the book's position and its saved words never synced (KAN-445).
export const BOOK_FIELD_MAX = 500

/**
 * Cut `text` to at most `max` UTF-16 units — the unit the server's Zod .max()
 * counts — without splitting a surrogate pair. Text within the bound is unchanged.
 */
export function capBookField(text: string, max = BOOK_FIELD_MAX): string {
  if (text.length <= max) return text
  let end = max
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end).trimEnd()
}
