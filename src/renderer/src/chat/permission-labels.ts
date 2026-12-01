/** A path's file name, without the line number Gui adds to locations. */
export const fileName = (location: string) =>
  location.replace(/:\d+$/, '').split(/[\\/]/).at(-1) ?? location

/** "Hero.tsx", "Hero.tsx and 2 more"; null without paths. `leftOut`: paths the list doesn't keep. */
export function fileNames(locations: string[], leftOut = 0) {
  const first = locations[0]
  if (!first) return null
  const more = locations.length - 1 + leftOut
  return more > 0 ? `${fileName(first)} and ${more} more` : fileName(first)
}

/** Gui shows paths outside the project in full (or from ~); those inside, relative. */
export const isOutsideLocation = (location: string) =>
  location.startsWith('/') ||
  location.startsWith('~') ||
  /^[a-zA-Z]:[\\/]/.test(location) ||
  location.startsWith('\\\\')

/** The agent's request as a question: "Run a command?", "Edit package.json?". */
export function permissionQuestion(toolKind: string, locations: string[]) {
  const files = fileNames(locations)
  const outside = locations.some(isOutsideLocation)
  const onFiles = (verb: string) =>
    outside ? `${verb} a file outside the project?` : files ? `${verb} ${files}?` : `${verb} files?`
  switch (toolKind) {
    case 'edit':
      return onFiles('Edit')
    case 'delete':
      return onFiles('Delete')
    case 'move':
      return onFiles('Move')
    case 'read':
      return onFiles('Read')
    case 'search':
      return outside ? 'Search outside the project?' : 'Search the project?'
    case 'execute':
      return 'Run a command?'
    case 'fetch':
      return 'Access the web?'
    default:
      return 'Use a tool?'
  }
}
