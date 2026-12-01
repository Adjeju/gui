/** Lines and columns are from 1. */
export interface Place {
  line: number
  column: number
}

/** Keeps the map at `load`, instead of the one before it; `find` is asked of the one kept. */
export type MetroMapRequest = { load: string } | { find: Place[] }

/**
 * What was loaded names these files, none of a library's (null: more than Gui keeps track of); or
 * where each place was written.
 */
export type MetroMapAnswer =
  | { sources: string[] | null }
  | { found: ((Place & { source: string }) | null)[] }
