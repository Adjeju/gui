export interface MapRequest {
  scriptUrl: string
  line: number
  column: number
  /** Exact scheme://host[:port] origin approved for remote source-map fetching. */
  allowedOrigin?: string
}

export interface MappedPosition {
  source: string
  line: number
  column: number | undefined
}
