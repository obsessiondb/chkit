// `conflict-marker-size` can make git's markers longer than 7 characters.
const CONFLICT_MARKER_LINE = /^(?:<{7,}|>{7,}|\|{7,})(?:[ \t].*)?$|^={7,}[ \t]*$/

export function hasConflictMarkers(text: string): boolean {
  return text.split(/\r?\n/).some((line) => CONFLICT_MARKER_LINE.test(line))
}
