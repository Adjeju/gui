import type { AccountProfile, AccountState } from './account'
import type { BoardCamera, FramePreset, SharpRequest } from './board'
import type { ChatTurnUpdate } from './chat-transport'
import type { DevicePoint, DeviceRect } from './coords'
import type { DeviceInput, PreviewTarget } from './device'
import type { FindCommand, FindResult } from './find'
import type { GitHubState } from './github'
import type { SymbolImages } from './symbols'
import type {
  AgentId,
  ChatFloat,
  ChatForm,
  ChatGrab,
  ChatMeta,
  ChatShape,
  ChatSnapshot,
  ChatSummary,
  CliActionResult,
  CustomAgentEntry,
  DrawerTab,
  GuideStrips,
  ImageAttachment,
  KeepAwakeMode,
  MorphEvent,
  OutsideClient,
  PanelEdge,
  PickOverlayState,
  Point,
  ProjectTemplate,
  RecordingAttachment,
  RecordingCursor,
  Rect,
  RulerGuide,
  RulersView,
  SentImage,
  SettingsSection,
  SettingsState,
  SidebarSlide,
  StartCommandInput,
  StorageKind,
  TerminalId,
  ToolbarMenuItem,
  VariationAction,
  Viewport,
  WhileWorking,
  WindowState,
} from './types'

/** Renderer → main, request/response */
export const Invoke = {
  getSymbols: 'symbols:get',
  getState: 'state:get',
  getLogs: 'logs:get',
  getTerminal: 'terminal:get',
  getChat: 'chat:get',
  openProject: 'project:open',
  openRecent: 'project:open-recent',
  removeRecent: 'project:remove-recent',
  archiveRecentChat: 'project:archive-chat',
  cloneProject: 'project:clone',
  accountState: 'account:state',
  accountProfile: 'account:profile',
  accountSignIn: 'account:sign-in',
  accountCancel: 'account:cancel',
  accountSignOut: 'account:sign-out',
  accountUpdates: 'account:updates',
  githubState: 'github:state',
  githubConnect: 'github:connect',
  githubDisconnect: 'github:disconnect',
  githubManage: 'github:manage',
  githubClone: 'github:clone',
  newProject: 'project:new',
  send: 'chat:send',
  restoreTurn: 'chat:restore',
  arrangeSelection: 'chat:arrange-selection',
  redo: 'chat:redo',
  fixProblems: 'chat:fix-problems',
  fixStartup: 'chat:fix-startup',
  setStartCommand: 'project:set-start-command',
  chatSetUpAgent: 'chat:set-up-agent',
  loadCommands: 'chat:load-commands',
  setProvider: 'chat:set-provider',
  listChats: 'chat:list',
  openChat: 'chat:open',
  renameChat: 'chat:rename',
  deleteChat: 'chat:delete',
  signIn: 'agents:sign-in',
  installAgent: 'agents:install',
  connectAgent: 'agents:connect',
  takeScreenshot: 'preview:screenshot',
  showToolbarMenu: 'toolbar:overflow-menu',
  showRecordMenu: 'recording:menu',
  startRecording: 'recording:start',
  recordingFrame: 'recording:frame',
  recordingVideo: 'recording:video',
  finishRecording: 'recording:finish',
  prepareNarration: 'recording:prepare-narration',
  discardRecording: 'recording:discard',
  getSettings: 'settings:get',
  saveCustomAgent: 'settings:save-custom-agent',
  deleteCustomAgent: 'settings:delete-custom-agent',
  untrustProject: 'settings:untrust-project',
  untrustRemoteOrigin: 'settings:untrust-remote-origin',
  resetStartCommand: 'settings:reset-start-command',
  clearRecent: 'settings:clear-recent',
  clearStorage: 'settings:clear-storage',
  setOutsideAgents: 'settings:outside-agents',
  setOutsideAgentsTailscale: 'settings:outside-agents-tailscale',
  setOutsideAgentsTailscaleTrustSelf: 'settings:outside-agents-tailscale-trust-self',
  newOutsideToken: 'settings:outside-token',
  copyOutsideSetup: 'settings:outside-setup',
  copyOutsideToken: 'settings:outside-token-copy',
  copyOutsideTailscaleCommand: 'settings:outside-tailscale-command-copy',
  installCli: 'settings:cli-install',
  removeAgentSkill: 'settings:cli-remove-skill',
  boardChatCover: 'board:chat-cover',
  boardSharpen: 'board:sharpen',
  getRulers: 'rulers:get',
} as const

/** Renderer → main, fire and forget */
export const Send = {
  devServerStart: 'devserver:start',
  devServerStop: 'devserver:stop',
  devServerRestart: 'devserver:restart',
  showDevServerMenu: 'menu:devserver',
  openAgentSettings: 'settings:open-agents',
  showChatMenu: 'menu:chat',
  showProjectMenu: 'menu:project',
  setAgent: 'agent:set',
  checkAgents: 'agents:check',
  installNode: 'node:install',
  installDeveloperTools: 'developer-tools:install',
  restartToUpdate: 'updates:restart',
  navigate: 'preview:navigate',
  backToApp: 'preview:back-to-app',
  back: 'preview:back',
  forward: 'preview:forward',
  reload: 'preview:reload',
  setViewport: 'preview:viewport',
  zoomPreview: 'preview:zoom',
  setPreviewTarget: 'preview:target',
  watchDevice: 'device:watch',
  deviceInput: 'device:input',
  toggleSelect: 'preview:select',
  stopSelecting: 'preview:select-stop',
  pickHover: 'pick:hover',
  pickElement: 'pick:element',
  pickArea: 'pick:area',
  setPickNote: 'pick:set-note',
  removePick: 'pick:remove',
  setPickNoteEditing: 'pick:note-editing',
  setPickNoteDraft: 'pick:note-draft',
  submitPickFeedback: 'pick:submit-feedback',
  pickDeviceArea: 'pick:device-area',
  pickDeviceView: 'pick:device-view',
  editPreviewText: 'pick:edit-text',
  pickWheel: 'pick:wheel',
  endGuide: 'pick:end-guide',
  variations: 'pick:variations',
  variationsSize: 'pick:variations-size',
  grabVariations: 'pick:variations-grab',
  dragVariations: 'pick:variations-drag',
  endDragVariations: 'pick:variations-drag-end',
  toggleRulers: 'rulers:toggle',
  findInPage: 'preview:find',
  stopFindInPage: 'preview:find-stop',
  rulerDrag: 'rulers:drag',
  guidePointer: 'guides:pointer',
  setCanvasRect: 'layout:canvas',
  /** One of the page's animation frames, while main asks for them (main/panel-flight.ts) */
  displayFrame: 'motion:frame',
  setFocusMode: 'layout:focus-mode',
  setShortcutsOpen: 'layout:shortcuts',
  toggleChat: 'chat:toggle',
  setDrawerOpen: 'drawer:open',
  setDrawerHeight: 'drawer:height',
  focusPreview: 'drawer:focus-preview',
  showLogs: 'drawer:logs',
  selectDrawerTab: 'drawer:select',
  resizeLogs: 'logs:resize',
  newTerminal: 'terminal:new',
  closeTerminal: 'terminal:close',
  restartTerminal: 'terminal:restart',
  writeTerminal: 'terminal:write',
  resizeTerminal: 'terminal:resize',
  clearTerminal: 'terminal:clear',
  ackOutput: 'output:ack',
  cancel: 'chat:cancel',
  respondPermission: 'chat:permission',
  stopSubagent: 'chat:stop-subagent',
  newSession: 'chat:new',
  clearSelection: 'chat:clear-selection',
  hoverSelection: 'chat:hover-selection',
  expandChat: 'chat:expand',
  togglePopOut: 'chat:pop-out',
  toggleDock: 'chat:dock',
  grabChat: 'chat:grab',
  dragChat: 'chat:drag',
  resizeChat: 'chat:resize',
  endResizeChat: 'chat:resize-end',
  endDragChat: 'chat:drag-end',
  chatMorphed: 'chat:morphed',
  chatCollapsed: 'chat:collapsed',
  chatBoxHeight: 'chat:box-height',
  holdChat: 'chat:hold',
  chatDrafted: 'chat:drafted',
  removeQueued: 'chat:queue-remove',
  editQueued: 'chat:queue-edit',
  moveQueued: 'chat:queue-move',
  sendQueuedNow: 'chat:queue-send',
  retry: 'chat:retry',
  commitCanvas: 'chat:canvas-commit',
  showCanvasCommitMenu: 'chat:canvas-commit-menu',
  sendQueued: 'chat:queue-send-one',
  clearQueued: 'chat:queue-clear',
  setAutoApprove: 'chat:auto-approve',
  setAgentSetting: 'chat:agent-setting',
  pickModel: 'chat:pick-model',
  newTab: 'tabs:new',
  selectTab: 'tabs:select',
  closeTab: 'tabs:close',
  answerOpenRequest: 'tabs:answer-open',
  moveTab: 'tabs:move',
  showTabMenu: 'tabs:menu',
  chooseApp: 'setup:choose-app',
  installDependencies: 'setup:install',
  agreeToStart: 'setup:agree',
  createEnvFile: 'setup:create-env',
  openEnvFile: 'setup:open-env',
  openSettings: 'settings:open',
  setAgentEnabled: 'settings:agent-enabled',
  setDefaultAgent: 'settings:default-agent',
  setChatDocked: 'settings:chat-docked',
  setChatSidebarSide: 'settings:chat-sidebar-side',
  setCrashReports: 'settings:crash-reports',
  setShareUsage: 'settings:share-usage',
  setWhileWorking: 'settings:while-working',
  setKeepAwakeMode: 'settings:keep-awake-mode',
  setNotifyWhenWaiting: 'settings:notify-when-waiting',
  reportError: 'app:report-error',
  openCustomAgentsFile: 'settings:open-agents-file',
  newBoard: 'board:new',
  openBoard: 'board:open',
  showRecentBoardMenu: 'board:recent-menu',
  showBoardMenu: 'board:menu',
  showFrameMenu: 'board:frame-menu',
  showAddFrameMenu: 'board:add-frame-menu',
  boardSelect: 'board:select',
  boardPressed: 'board:pressed',
  boardArrange: 'board:arrange',
  boardAddFrame: 'board:add-frame',
  boardDuplicate: 'board:duplicate',
  boardCopy: 'board:copy',
  boardCut: 'board:cut',
  boardPaste: 'board:paste',
  boardDelete: 'board:delete',
  boardExport: 'board:export',
  boardAddSection: 'board:add-section',
  boardRenameSection: 'board:rename-section',
  boardDeleteSection: 'board:delete-section',
  showSectionMenu: 'board:section-menu',
  boardRenameFrame: 'board:rename-frame',
  renameBoard: 'board:rename',
  boardCamera: 'board:camera',
  boardOpenFrame: 'board:open-frame',
  boardSharpenCancel: 'board:sharpen-cancel',
} as const

/** The most a single `writeTerminal` carries; the drawer sends longer pastes in pieces. */
export const MAX_TERMINAL_INPUT = 64 * 1024

/** Main → renderer */
/** What the chat's More menu hands back to the chat page to do. */
export type ChatMenuChoice = 'archive'

export const Events = {
  state: 'state',
  command: 'command',
  logs: 'logs',
  terminalData: 'terminal:data',
  drawerFocus: 'drawer:focus',
  chatMeta: 'chat:meta',
  chatTurn: 'chat:turn',
  chatReset: 'chat:reset',
  chatFocus: 'chat:focus',
  chatMenuChoice: 'chat:menu-choice',
  chatAttach: 'chat:attach',
  recordingAttach: 'recording:attach',
  recordingUpdate: 'recording:update',
  recordingCursor: 'recording:cursor',
  chatFloat: 'chat:float',
  /** The chat mid-way between the floating card and the sidebar (`ChatShape`) */
  chatShape: 'chat:shape',
  /** Whether anyone can see the chat page (true) or it's out of sight (false) */
  chatSeen: 'chat:seen',
  morph: 'layout:morph',
  /** The chat sidebar mid-slide (`SidebarSlide`) */
  sidebarSlide: 'layout:sidebar-slide',
  /** Main's motion needs the page's frames (true) or is done with them (false) */
  displayFrames: 'motion:frames',
  pickState: 'pick:state',
  rulers: 'rulers',
  guideStrips: 'guides:strips',
  /** Edit → Find, Find Next or Find Previous, for a find bar in the chrome (`FindCommand`) */
  find: 'find',
  /** A session's id and, transferred with it, the port its frames come through */
  devicePort: 'device:port',
  /** The preview's matches as Chromium finds them (`FindResult`) */
  findResult: 'find:result',
  settings: 'settings',
  settingsSection: 'settings:section',
  account: 'account',
  /** Something for the board to do that a menu asked for (`BoardCommand`) */
  board: 'board',
} as const

/** What a menu in main asks the board to do: rename a frame or the canvas in place, zoom to fit. */
export type BoardCommand =
  | { type: 'renameFrame'; id: string }
  | { type: 'renameSection'; id: string }
  | { type: 'renameBoard' }
  | { type: 'fit' }
  /** View → Zoom In (1), Zoom Out (-1) or Actual Size (0), which on the board fits it */
  | { type: 'zoom'; step: 1 | -1 | 0 }

/** A frame moved or resized on the board (`boardArrange`) */
export interface FrameArrangement {
  id: string
  /** Left as it is when not given (a resize sends only the size) */
  x?: number
  y?: number
  width?: number
  height?: number
}

export type Unsubscribe = () => void

/** The pointer on a guide's grab strip: over it, off it, or pressed and dragging it. */
export type GuidePointerPhase = 'enter' | 'leave' | 'down' | 'move' | 'up' | 'cancel'
export const GUIDE_POINTER_PHASES: readonly GuidePointerPhase[] = [
  'enter',
  'leave',
  'down',
  'move',
  'up',
  'cancel',
]

/**
 * Output for one of the drawer's views, from what main keeps of it: the dev server's (`id`
 * "logs-…", one per project opened) or a terminal's. Main sends it a frame's worth at a time,
 * and only while the view is on screen (main/output.ts). Each chunk follows on from what main
 * sent before, unless main no longer has all the view missed: then it's all main has, and
 * starts later than what the view has drawn, so the view starts over with it.
 */
export interface OutputChunk {
  id: string
  /** What was printed just before `end` */
  data: string
  /** Where `data` ends, in characters printed since the output began */
  end: number
}

/** Output from one of the active tab's terminals */
export interface TerminalOutput extends OutputChunk {
  id: TerminalId
}

/**
 * A menu command main hands to a page because the page owns what it acts on: the chrome's
 * address field and screenshot button, the chat's model picker, and New chat's question while
 * a reply is running.
 */
export type UiCommand = 'focusAddress' | 'screenshot' | 'chooseModel' | 'newChat' | StartForm
/** The start screen's fields that stand in for its buttons: a new project's name, a repo. */
export type StartForm = 'newProject' | 'cloneRepo'

export interface GuiApi {
  getSymbols(): Promise<SymbolImages>
  getState(): Promise<WindowState>
  onState(cb: (state: WindowState) => void): Unsubscribe
  /** All main keeps of the dev server's output, to draw it from */
  getLogs(): Promise<OutputChunk>
  onLogs(cb: (chunk: OutputChunk) => void): Unsubscribe
  /** A shortcut for something on this page (see `UiCommand`) */
  onCommand(cb: (command: UiCommand) => void): Unsubscribe
  /** Edit → Find and the rest, for the preview's find bar or a terminal's */
  onFind(cb: (command: FindCommand) => void): Unsubscribe
  /**
   * Searches the preview's page for `text`: a new search (`fresh`), or the next match
   * (`forward`) or the previous one. The matches come back through `onFindResult`.
   */
  findInPage(text: string, forward: boolean, fresh: boolean): void
  /** Ends the preview's search, leaving the match it showed selected */
  stopFindInPage(): void
  onFindResult(cb: (result: FindResult) => void): Unsubscribe

  openProject(): Promise<void>
  openRecent(root: string): Promise<void>
  /** Removes a startup history entry, keeping project files and saved chats. */
  removeRecent(root: string): Promise<void>
  /** Archives a recent chat, so its project shows under recent projects; it can be reopened. */
  archiveRecentChat(root: string): Promise<void>
  /**
   * Clones a GitHub repo (`owner/repo`, its address, or an SSH remote) into a folder the user
   * picks, then opens it. Rejects with a message to show; resolves if they cancel the picker.
   */
  cloneProject(repo: string): Promise<void>
  /** Whether Gui needs an account and has one, read without the network. */
  getAccount(): Promise<AccountState>
  onAccount(cb: (state: AccountState) => void): Unsubscribe
  /** The signed-in account from the service; null when signed out. */
  getAccountProfile(): Promise<AccountProfile | null>
  /**
   * Opens sign-in (WorkOS AuthKit: Google, GitHub, or email) in the browser and
   * resolves once Gui is signed in. Rejects with a message to show, or "Sign-in was
   * cancelled." after cancelAccountSignIn.
   */
  accountSignIn(): Promise<void>
  cancelAccountSignIn(): Promise<void>
  signOutAccount(): Promise<void>
  setAccountUpdates(updates: boolean): Promise<void>
  /** True bypasses the short-lived listing cache for an explicit refresh. */
  getGitHub(refresh?: boolean): Promise<GitHubState>
  /** Adds GitHub to the signed-in account through the browser; resolves once connected. */
  connectGitHub(): Promise<void>
  disconnectGitHub(): Promise<void>
  manageGitHub(): Promise<void>
  cloneGitHub(id: number): Promise<void>
  /**
   * Makes a folder named `name` where the user picks, with `template`'s
   * files in it, then opens it. Rejects with a message to show; resolves if they cancel the
   * picker.
   */
  newProject(name: string, template: ProjectTemplate): Promise<void>
  startDevServer(): void
  stopDevServer(): void
  restartDevServer(): void
  showDevServerMenu(): void
  /** Opens Settings on its agents, from the chat's agent and model picker */
  openAgentSettings(): void
  /**
   * The chat header's More menu, under the button: Archived Chats, Pop Out. Main does
   * Pop Out itself; Archived Chats comes back as `onChatMenuChoice`.
   */
  showChatMenu(at: { x: number; y: number }): void
  showProjectMenu(): void

  /** A new canvas, opened in this tab if it's a start screen, otherwise in a new one */
  newBoard(): void
  /** One of the start screen's canvases */
  openBoard(id: string): void
  /** The start screen's menu for one of its canvases: open, reveal, delete */
  showRecentBoardMenu(id: string): void
  /** The canvas's menu under its name in the toolbar */
  showBoardMenu(): void
  /** A frame's context menu on the board, at `at` in the window, or at the pointer */
  showFrameMenu(id: string, at?: Point): void
  /** The sizes a new frame can be, under the toolbar's Frame button at `at` */
  showAddFrameMenu(at: { x: number; y: number }): void
  /** The frames selected on the board, in the order they were selected */
  boardSelect(ids: string[]): void
  /** A press on the board: the floating chat, if not in use, hides to its bubble. */
  boardPressed(): void
  /** Frames dragged or resized on the board: one undo step */
  boardArrange(frames: FrameArrangement[]): void
  /** A new frame at `at` on the board, or beside what's selected */
  boardAddFrame(preset: FramePreset, at: { x: number; y: number } | null): void
  boardDuplicate(ids: string[]): void
  /** Frames on the clipboard, in Gui's own format (with a PNG of one) */
  boardCopy(ids: string[]): void
  /** Copied, then off the board: one undo step */
  boardCut(ids: string[]): void
  /** Frames on the clipboard pasted onto this canvas as new frames: one undo step */
  boardPaste(): void
  boardDelete(ids: string[]): void
  /** Frames saved as PNGs at twice their size, where the user picks */
  boardExport(ids: string[]): void
  /** A new section around these frames, named in place next */
  boardAddSection(ids: string[]): void
  boardRenameSection(id: string, name: string): void
  /** The section goes; its frames stay */
  boardDeleteSection(id: string): void
  /** A section's context menu on the board, at `at` in the window, or at the pointer */
  showSectionMenu(id: string, at?: Point): void
  boardRenameFrame(id: string, name: string): void
  renameBoard(name: string): void
  /** Where the board is looking, saved for next time */
  /** Where a canvas's view rests; `board` names the canvas, so a late one can't land on another */
  boardCamera(camera: BoardCamera, board?: string): void
  /** Where the floating chat covers the window's content (CSS px), or null when it doesn't */
  boardChatCover(): Promise<Rect | null>
  /**
   * Part of a frame of canvas `board` rendered sharper than its thumbnail, for the board
   * zoomed in: PNG bytes, or null when it couldn't be (or was cancelled with `token`)
   */
  boardSharpen(token: number, board: string, request: SharpRequest): Promise<Uint8Array | null>
  boardSharpenCancel(token: number): void
  /** Shows a frame live in the preview; null goes back to the board */
  boardOpenFrame(id: string | null): void
  onBoardCommand(cb: (command: BoardCommand) => void): Unsubscribe

  /**
   * This chat's agent, while nothing has been said in it; the default stays as Settings has
   * it. With no project open (the start screen), it's the default.
   */
  setAgent(agentId: AgentId): void
  /** Checks one agent, or every enabled one when no id is given */
  checkAgents(agentId?: AgentId): void
  /** Runs the agent's sign-in flow (opens the browser) and re-checks it */
  signIn(agentId: AgentId): Promise<void>
  /**
   * Claude Code and Codex: downloads the CLI (progress and errors arrive through
   * `WindowState.agents`). Other agents: opens their official install page.
   */
  installAgent(agentId: AgentId): Promise<void>
  /**
   * Downloads Gui's own Node.js for a Mac without it (`ProjectSetup.node` follows it). Every
   * project waiting on it goes on to install and start once it's in.
   */
  installNode(): void
  /** Opens macOS's installer for Apple's developer tools, which git needs (`WindowState.developerTools`) */
  installDeveloperTools(): void
  /**
   * The toolbar's update button (`WindowState.update`): restarts Gui into the downloaded
   * version, or for a .deb opens the download page
   */
  restartToUpdate(): void
  /**
   * Gets the agent working in one step: downloads it if Gui can (or opens its install
   * page), then runs its sign-in. Progress and the outcome arrive through `WindowState.agents`.
   */
  connectAgent(agentId: AgentId): Promise<void>

  /**
   * Opens a start-screen tab in this window and shows it. Each tab (`WindowState.tabs`) is a
   * project with its own preview, chat and dev server.
   */
  newTab(): void
  selectTab(id: string): void
  /** Closes the tab, stopping its agent and dev server; the last one closes the window */
  closeTab(id: string): void
  /** The start screen's answer to an agent outside Gui asking to open a folder (WindowState.openRequest) */
  answerOpenRequest(id: string, open: boolean): void
  /** Moves the tab to `index` in the strip (drag to reorder) */
  moveTab(id: string, index: number): void
  /** The tab's context menu: close it, close the others, move it to a new window */
  showTabMenu(id: string): void

  /** Project setup (`WindowState.setup`): pick the monorepo app to preview */
  chooseApp(dir: string): void
  /** Installs (or retries installing) the project's dependencies */
  installDependencies(): void
  /** The setup card's button: agrees to what `setup.consent` (this id) showed, then starts */
  agreeToStart(id: string): void
  /** Copies the env example to `setup.env.target`, then opens it */
  createEnvFile(): void
  openEnvFile(): void

  navigate(url: string): void
  /** Closes the website the agent opened in the preview: the user's app shows again */
  backToApp(): void
  back(): void
  forward(): void
  reload(): void
  setViewport(viewport: Viewport): void
  /** Zooms the viewport shown in (`step` 1), out (-1), or back to 100% or fitting (0) */
  zoomPreview(step: 1 | -1 | 0): void
  /**
   * Shows the project's page in the web preview or on a phone (`PreviewState.devices`), and
   * keeps it for the project. The phone already chosen, once it failed, is tried again.
   */
  setPreviewTarget(target: PreviewTarget): void
  /** Asks for the port the phone's frames come through (shared/device.ts); the chrome only */
  watchDevice(session: string): void
  /** Dropped unless `session` is the phone shown and it's running; the chrome only */
  deviceInput(session: string, input: DeviceInput): void
  toggleSelect(): void
  /** Ends element picking (the chat bubble's click, Esc over the preview) */
  stopSelecting(): void
  /**
   * The pick overlay, in its own coordinates (the preview view's, CSS pixels): the pointer
   * is over `at` (null: it left), so main finds the element there to outline.
   */
  pickHover(at: Point | null): void
  /**
   * A click at `at` picks the element there, after what's picked, or drops it if it's picked
   * already. Picking goes on.
   */
  pickElement(at: Point): void
  /** A drag picks the area `rect` as a screenshot, after what's picked */
  pickArea(rect: Rect): void
  /** Sets or clears the inline design note on a picked item (empty clears it) */
  setPickNote(id: string, note: string): void
  /** Removes a picked item from the current Design-mode selection */
  removePick(id: string): void
  /** Whether the inline note popover in the pick overlay is open (keeps keyboard focus and Esc) */
  setPickNoteEditing(editing: boolean): void
  /**
   * What's typed in the open note popover and not saved yet (null once it closes); the toolbar's
   * Send saves it with the pick, while Esc leaves the saved note as it was.
   */
  setPickNoteDraft(draft: { id: string; text: string } | null): void
  /** Submits current Design-mode picks/notes to any outside agent waiting on `gui_wait_for_feedback` */
  submitPickFeedback(): void
  /** The same over the phone's screen, in its pixels; the chrome only */
  pickDeviceArea(session: string, rect: DeviceRect): void
  /** A click there picks the Expo app's view at `at`; the chrome only */
  pickDeviceView(session: string, at: DevicePoint): void
  /** A double-click at `at` edits the text there in place, in the page; it ends picking */
  editPreviewText(at: Point): void
  /** The wheel over the overlay scrolls the page under it */
  pickWheel(at: Point, deltaX: number, deltaY: number): void
  /** The user clicked the agent's walkthrough away */
  endGuide(): void
  /** The variations bar: flip, Use this, discard (docs/variations.md) */
  variations(action: VariationAction): void
  /** The variations bar's size, so main fits the overlay to it */
  variationsSize(width: number, height: number): void
  /** The pointer pressed the variations bar, to drag it; a bar still landing stops there */
  grabVariations(): void
  dragVariations(dx: number, dy: number): void
  /**
   * Lets go of the variations bar: it springs into the page's corner nearest to where a throw
   * at `velocity` (px/s) would come to rest
   */
  endDragVariations(velocity?: { x: number; y: number }): void
  /** What the overlay draws (see `PickOverlayState`) */
  onPickState(cb: (state: PickOverlayState) => void): Unsubscribe
  /** Shows or hides the rulers and guides over the preview (⇧R) */
  toggleRulers(): void
  /**
   * A guide dragged out of a ruler: the top one's are `y` guides, the left one's `x`. `at` is
   * the pointer in the preview view's coordinates (left of or above it: over the ruler).
   */
  rulerDrag(axis: RulerGuide['axis'], phase: 'move' | 'end' | 'cancel', at: Point): void
  /**
   * What the rulers show (null: hidden), each time it changes. The rulers ask for it as they're
   * first drawn (`getRulers`): main doesn't repeat what it has said.
   */
  onRulers(cb: (view: RulersView | null) => void): Unsubscribe
  getRulers(): Promise<RulersView | null>
  /** The pointer on a guide's grab strip (`id`), at `at` in the strip's own coordinates */
  guidePointer(id: string, phase: GuidePointerPhase, at: Point): void
  /** The guides' grab strips (the guides overlay) */
  onGuideStrips(cb: (strips: GuideStrips) => void): Unsubscribe
  setCanvasRect(rect: Rect): void
  /**
   * The preview's layout morphs (`MorphEvent`): the chrome draws the device frame around the
   * live view as it resizes, under the toolbar and the drawer.
   */
  onMorph(cb: (event: MorphEvent) => void): Unsubscribe
  /** Where the chat sidebar is as it slides (`SidebarSlide`), for the bars beside it */
  onSidebarSlide(cb: (slide: SidebarSlide) => void): Unsubscribe
  /** Focus mode on or off (see `WindowState.focusMode`) */
  setFocusMode(on: boolean): void
  /** Shows or closes the Keyboard Shortcuts sheet (`WindowState.shortcutsOpen`) */
  setShortcutsOpen(open: boolean): void
  /** Shows or hides the chat panel, as the toolbar's button does */
  toggleChat(): void

  /**
   * The drawer under the canvas (`WindowState.drawer`), from the chrome only: the dev server's
   * output and the project's terminals. Opening it shows the tab it showed last.
   */
  setDrawerOpen(open: boolean): void
  /** Remembers how tall the user made the drawer's terminal area (`WindowState.drawerHeight`) */
  setDrawerHeight(height: number): void
  /** The keyboard to the preview: the drawer hid while it had it, so it isn't left nowhere */
  focusPreview(): void
  /** Opens the drawer on the dev server's output: "Show logs" */
  showLogs(): void
  selectDrawerTab(tab: DrawerTab): void
  /** Main asks the drawer to put the keyboard in a tab (⌘J, a new terminal) */
  onDrawerFocus(cb: (tab: DrawerTab) => void): Unsubscribe
  resizeLogs(cols: number, rows: number): void

  /** Starts the user's login shell in a new terminal at the project root, and shows it */
  newTerminal(): void
  /** Ends the terminal's shell and everything it started, and removes its tab */
  closeTerminal(id: TerminalId): void
  /** A new shell in place of one that exited */
  restartTerminal(id: TerminalId): void
  /** What the terminal has shown recently, to draw it again after switching tabs */
  getTerminal(id: TerminalId): Promise<TerminalOutput>
  onTerminalData(cb: (output: TerminalOutput) => void): Unsubscribe
  /**
   * The drawer has drawn a view's output up to `end`: main sends it more, and a terminal's
   * shell waits for it while it's far behind.
   */
  ackOutput(id: string, end: number): void
  /** Keystrokes and pastes, up to `MAX_TERMINAL_INPUT` characters at a time */
  writeTerminal(id: TerminalId, data: string): void
  resizeTerminal(id: TerminalId, cols: number, rows: number): void
  /** Forgets the terminal's output so far (⌘K); the shell isn't told */
  clearTerminal(id: TerminalId): void

  getChat(): Promise<ChatSnapshot>
  onChatMeta(cb: (meta: ChatMeta) => void): Unsubscribe
  onChatTurn(cb: (turn: ChatTurnUpdate) => void): Unsubscribe
  onChatReset(cb: (snapshot: ChatSnapshot) => void): Unsubscribe
  onChatFocus(cb: () => void): Unsubscribe
  /** A choice from the More menu that the chat page carries out */
  onChatMenuChoice(cb: (choice: ChatMenuChoice) => void): Unsubscribe
  /**
   * What the floating chat is drawn as, and the corner it's anchored by: the panel, or the
   * bubble while the user picks an element. The view grows to a larger
   * form at once; to a smaller one only once the chat has morphed into it (`chatMorphed`).
   */
  onChatFloat(cb: (float: ChatFloat) => void): Unsubscribe
  /**
   * How to draw the chat on each frame while it turns from the floating card into the sidebar
   * or back (`ChatShape`), then null.
   */
  onChatShape(cb: (shape: ChatShape | null) => void): Unsubscribe
  /**
   * Whether anyone can see this chat page: false while its tab is in the background, the chat
   * is hidden, or its window is minimized or hidden. Out of sight it takes in everything as
   * usual and only stops what's there to be looked at (spinners, the Working count).
   */
  onChatSeen(cb: (seen: boolean) => void): Unsubscribe
  /**
   * The chat has finished morphing into `form` (the float numbered `seq`), so main can shrink
   * the view to it. Without this main shrinks it after a short while anyway.
   */
  chatMorphed(form: ChatForm, seq: number): void
  /**
   * The floating panel has shrunk to its message box (the float numbered `seq`), so main can
   * shrink the view to it. Without this main shrinks it after a short while anyway.
   */
  chatCollapsed(seq: number): void
  /** How tall the floating panel is as its message box alone, its border included */
  chatBoxHeight(height: number): void
  /**
   * The user is at the floating panel (the pointer is over it, or a sheet in it is open):
   * it doesn't shrink to its message box meanwhile.
   */
  holdChat(held: boolean): void
  /** The message box has something to send (text or attachments): the panel stays open. */
  chatDrafted(drafted: boolean): void
  /**
   * Starts a turn, or queues the message while the agent is busy (`meta.queue`). Resolves
   * false only when it wasn't accepted (e.g. empty, or no project). `followUp` is the id of
   * an earlier turn the message is about. `steer`: while the agent works, the message goes
   * into its reply when it can (`ChatMeta.canSteer`); otherwise, or without it, it's queued.
   */
  send(
    text: string,
    images?: SentImage[],
    recordings?: string[],
    followUp?: string | null,
    steer?: boolean,
  ): Promise<boolean>
  /** Drops a queued message */
  removeQueued(id: string): void
  /** Drops every queued message */
  clearQueued(): void
  /**
   * Rewrites a queued message's text, keeping what it carries (the pick, images, clips).
   * Text that leaves nothing to ask changes nothing.
   */
  editQueued(id: string, text: string): void
  /** Moves a queued message to `index` in the queue (0 runs next) */
  moveQueued(id: string, index: number): void
  /** Runs the next queued message now (when idle), resuming a paused queue */
  sendQueuedNow(): void
  /**
   * Sends one queued message ahead of the rest: now when idle (a paused queue's others
   * stay held); while the agent works, into its reply when it can (`ChatMeta.canSteer`),
   * else next — moved to the front
   */
  sendQueued(id: string): void
  /** Sends a failed turn's message again (`ChatMeta.retryTurnId`), with what it carried */
  retry(turnId: string): void
  /** Commits the canvas's folder to its git repo with `message` (`ChatMeta.canvasCommit`) */
  commitCanvas(message: string): void
  /** The commit line's menu at `at` in the chat page: Commit After Each Turn, Hide */
  showCanvasCommitMenu(at: { x: number; y: number }): void
  /** Auto mode on or off (see `ChatMeta.autoApprove`) */
  setAutoApprove(on: boolean): void
  /**
   * The user's pick for one of `ChatMeta.models` (its `model` or `effort` setting, by id).
   * Ignored unless `value` is one of that setting's current options.
   */
  setAgentSetting(settingId: string, value: string): void
  /**
   * A model from the picker, of the chat's agent or another one it lists (`ChatMeta.agents`),
   * under `provider` for an agent with providers. Another agent takes the chat while nothing
   * has been said in it, else starts a new chat on that model; while the chat works or has
   * messages queued, only with `stop`. Ignored unless that agent lists the model.
   */
  pickModel(agentId: AgentId, model: string, provider: string | null, stop: boolean): void
  /**
   * The user's pick of `ChatMeta.models.provider`, which brings that provider's models.
   * Resolves to the agent's reason when it turns the provider down (it stays on its own),
   * else null. Starts the agent first when the chat hasn't yet.
   */
  setProvider(value: string): Promise<string | null>
  /**
   * Starts the agent without sending anything, so `ChatMeta.commands` fills in before the
   * first message. Resolves once they're there, or there are none to wait for (the agent
   * couldn't start, or offers none); never rejects. Repeated calls start nothing more.
   */
  loadCommands(): Promise<void>
  cancel(): void
  respondPermission(turnId: string, itemId: string, optionId: string | null): void
  /** Stops one subagent of the running turn (its item's id); the agent goes on. */
  stopSubagent(turnId: string, subagent: string): void
  restoreTurn(turnId: string): Promise<void>
  redo(): Promise<void>
  /**
   * Archives this chat and starts an empty one (`ChatMeta.archived` offers it back), on
   * `agentId` or this chat's agent. While its reply is running (`replyRunning`) nothing
   * happens unless `stop` (the user said to stop it first); without an agent, the chat asks.
   */
  newSession(agentId?: AgentId, stop?: boolean): void
  /** The project's archived chats, newest first */
  listChats(): Promise<ChatSummary[]>
  /** Reopens an archived chat, archiving this one; rejects with a message to show */
  openChat(id: string): Promise<void>
  /** Names an archived chat; an empty title goes back to its first message */
  renameChat(id: string, title: string): Promise<void>
  /** Deletes an archived chat for good */
  deleteChat(id: string): Promise<void>
  clearSelection(): void
  /**
   * The message box's markers changed: the picks take their order in the text (`order`, by
   * id); those whose marker was deleted (`dropped`) go, and a marker brought back brings its
   * pick back if main still has it. Resolves once main has done it.
   */
  arrangeSelection(order: string[], dropped: string[]): Promise<void>
  /** The pointer is over a pick's marker (null: it left), so the page outlines it */
  hoverSelection(id: string | null): void
  /** Shows the conversation: the floating panel grows from its message box */
  expandChat(): void
  /** Moves the chat into a window of its own, or back into the project's window */
  togglePopOut(): void
  toggleDock(): void
  /** Sends the current preview errors to the agent; false if busy or nothing to fix */
  fixProblems(): Promise<boolean>
  /**
   * Asks the agent to get the app running, with why it isn't; it waits behind a turn in
   * progress. False when there's no chat to ask
   */
  fixStartup(): Promise<boolean>
  /**
   * Starts the project with this command from now on, or with null, with what Gui detects
   * again; rejects with what's wrong with it
   */
  setStartCommand(start: StartCommandInput | null): Promise<void>
  /**
   * Sets up the chat's own agent (`ChatMeta.agent`): downloads it, signs in, or checks it
   * again, whichever it needs next. Held messages go out once it's ready.
   */
  setUpChatAgent(): Promise<void>
  /**
   * The pointer pressed the floating panel's header, to drag it. A panel still
   * landing from a throw stops where it was under the pointer, and the drag goes on from there.
   */
  grabChat(at: ChatGrab): void
  dragChat(dx: number, dy: number): void
  /**
   * Lets go of the floating panel: it springs into a corner of the canvas, the one nearest to
   * where a throw at `velocity` (px/s, the pointer's as it let go) would come to rest.
   */
  endDragChat(velocity?: { x: number; y: number }): void

  /**
   * Shows the screenshot menu (copy, copy full page, save, attach to chat) for the
   * preview, at the pointer or with its top-left corner at `at` (CSS pixels in the calling
   * page); resolves with what was done, or null when dismissed or nothing is loaded.
   */
  /**
   * Arms a capture of the preview. `narrate` also asks for the microphone; `narrated` says
   * whether it was given, and `notice` why not.
   */
  startRecording(
    narrate?: boolean,
  ): Promise<{ id: string; narrated: boolean; notice: string | null }>
  saveRecordingFrame(id: string, timestampMs: number, jpeg: Uint8Array): Promise<boolean>
  /** The clip's next piece of WebM video, in order, as the recorder makes it */
  saveRecordingVideo(id: string, chunk: Uint8Array): Promise<boolean>
  /**
   * `startedAt` is when the clip's time 0 was, in epoch ms (`timeOrigin + now`); `audio` is a
   * narrated clip's voice as 16 kHz mono WAV. The video is what `saveRecordingVideo` sent.
   */
  finishRecording(
    id: string,
    durationMs: number,
    startedAt: number,
    audio?: Uint8Array | null,
  ): Promise<void>
  /** Narration was turned on: get this Mac's speech model now, rather than after the first clip */
  prepareNarration(): Promise<void>
  discardRecording(id: string): Promise<void>
  /** Where the pointer is over the preview while recording `id`, for the recorder to draw */
  onRecordingCursor(cb: (cursor: RecordingCursor) => void): Unsubscribe
  onRecordingAttach(cb: (recording: RecordingAttachment) => void): Unsubscribe
  /** An attached clip changed: its transcript came in */
  onRecordingUpdate(cb: (recording: RecordingAttachment) => void): Unsubscribe
  takeScreenshot(at?: { x: number; y: number }): Promise<'copied' | 'saved' | 'attached' | null>
  /**
   * The toolbar's overflow menu, under `at` in the chrome's page: the tools there wasn't room
   * for. Resolves with the chosen item's id, or null when it closes without a choice.
   */
  showToolbarMenu(items: ToolbarMenuItem[], at: { x: number; y: number }): Promise<string | null>
  /**
   * Record's menu, under `at` in the chrome's page: Record, or Record with Voice (`narrate`
   * is the one chosen last, checked). The choice starts recording as ⌥⌘R does, as a user
   * gesture, with `gui:record`'s `detail.narrate` saying which.
   */
  showRecordMenu(at: { x: number; y: number }, narrate: boolean): Promise<void>
  /**
   * Resizes the chat panel by a pointer delta from one of its edges or corners: the dragged
   * edges move and the opposite ones stay put. Docked, only its edge facing the preview resizes it.
   */
  resizeChat(edge: PanelEdge, dx: number, dy: number): void
  endResizeChat(): void
  /** An image main wants added to the composer (e.g. a screenshot of the preview) */
  onChatAttach(cb: (image: ImageAttachment) => void): Unsubscribe

  /** Opens (or focuses) the Settings window, optionally at a section */
  openSettings(section?: SettingsSection): void
  getSettings(): Promise<SettingsState>
  onSettings(cb: (settings: SettingsState) => void): Unsubscribe
  /** Settings was asked to show a section (e.g. opened from the agent menu) */
  onSettingsSection(cb: (section: SettingsSection) => void): Unsubscribe
  setAgentEnabled(agentId: AgentId, enabled: boolean): void
  setDefaultAgent(agentId: AgentId): void
  setChatDocked(docked: boolean): void
  setChatSidebarSide(side: 'left' | 'right'): void
  setCrashReports(on: boolean): void
  setShareUsage(on: boolean): void
  /** What Enter does while the agent works: queue the message, or steer the reply under way */
  setWhileWorking(choice: WhileWorking): void
  setKeepAwakeMode(mode: KeepAwakeMode): void
  /** A system notification when an agent waits on the user away from its chat */
  setNotifyWhenWaiting(on: boolean): void
  /** Agents outside Gui may use its tools; resolves once it listens (or failed to: see Settings) */
  setOutsideAgents(on: boolean): Promise<void>
  /** Opt-in: allow this machine's detected Tailscale DNS name on the outside MCP server */
  setOutsideAgentsTailscale(on: boolean): Promise<void>
  /** Opt-in: skip bearer token for Tailscale Serve requests signed in as this machine's Tailscale user */
  setOutsideAgentsTailscaleTrustSelf(on: boolean): Promise<void>
  /** A new token for other agents; the old one stops working */
  newOutsideToken(): Promise<void>
  /** Puts an agent's setup, token included, on the clipboard (`remote`: Tailscale HTTPS URL) */
  copyOutsideSetup(client: OutsideClient, remote?: boolean): Promise<void>
  /** Puts the raw outside-agents bearer token on the clipboard without exposing it to the page */
  copyOutsideToken(): Promise<void>
  /** Puts the `tailscale serve` start or stop command on the clipboard */
  copyOutsideTailscaleCommand(kind: 'serve' | 'off'): Promise<void>
  /** Installs the `gui` command and open-in-gui agent skill (may prompt for admin privileges on macOS) */
  installCli(): Promise<CliActionResult>
  /** Removes Gui's installed open-in-gui agent skill, leaving user-created skills untouched */
  removeAgentSkill(): Promise<CliActionResult>
  /** An error in one of Gui's own windows, for a crash report (main decides whether to send it) */
  reportError(error: { message: string; stack?: string }): void
  /** Adds or replaces a custom agent; rejects with a message when the entry is invalid */
  saveCustomAgent(originalName: string | null, entry: CustomAgentEntry): Promise<void>
  deleteCustomAgent(name: string): Promise<void>
  /** Opens agents.json in the user's editor */
  openCustomAgentsFile(): void
  /** The project's dev script will ask before running again */
  untrustProject(root: string): Promise<void>
  /** The remote preview origin will ask before opening again */
  untrustRemoteOrigin(origin: string): Promise<void>
  /** The project starts with the command Gui detects again */
  resetStartCommand(root: string): Promise<void>
  clearRecent(): Promise<void>
  /** Asks to confirm, then clears; false when the user cancelled */
  clearStorage(kind: StorageKind): Promise<boolean>
}
