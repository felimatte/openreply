/**
 * The opening without its button, for a contact Instagram has not confirmed
 * as a follower: the same text and nothing added, so it reads the same for
 * everyone. The text itself asks for a written reply ("Respondeme SÍ"), which
 * follows the same route as the button.
 */
export function openingFallbackText(text: string): string {
  return text.trimEnd();
}
