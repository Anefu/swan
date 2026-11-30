# UX review, November 2026

Three reviewers read the desktop UI's code (`apps/desktop/ui/src`) against the Quiet Studio direction:
calm, conversation-first, progressive disclosure, interrupt only when the person is needed. Nothing was
run. Effort: S small, M medium, L large.

The common thread: the visual frame is already quiet, but **flows are modal** (one dropdown that turns
into forms and confirms), **text explains how the system works** instead of what is happening and what
to decide, and **one idea has several names**.

## Fix first (behaviour, not polish)

1. **⇧A means different things on different cards.** On approval and question cards it allows until
   stopped; on the network card (`NetworkPrompt`, `Items.tsx:865`, default of `useDecisionKeys`) it
   permanently adds the host to the persona. Same key everywhere: A = once, ⇧A = until stopped, no
   shortcut for "always". (S)
2. **Queued messages vanish.** Sending while the agent works clears the box and leaves only "1 message
   will steer the next step". Show it as a dimmed "Queued" bubble with Edit / Remove. (M)
3. **Can't stop while drafting.** `stop = working && !hasText` turns Stop into Send as soon as you type.
   Show Stop beside Send while working. (S)
4. **Delete is permanent with a wordy confirm and no undo.** Delete at once, toast "Deleted “X”" with
   Undo (send the real delete when the toast expires, or add a trash); confirm only when it is running. (M)
5. **Rule order differs by design and the UI shows both.** Tool permissions: deny → allow → ask.
   Credential rules: deny → ask → allow (`connections/rules.ts`). Decide whether to unify; until then
   one shared rule editor should state the order it applies. (decision, then S)
6. **⌘N reuses a conversation by its title** ("New conversation"), so a renamed or failed one can be
   picked up. Reuse by message count. (S)

## Conversations and navigation

- Rename / Fork / Delete act only on the open conversation, as "… this conversation" rows at the bottom
  of the switcher. Give each row a hover "⋯" and right-click menu: **Rename**, **Fork**, **Delete…**;
  the footer keeps only "New conversation ⌘N". (M)
- Rename is a form in the popover. Double-click the header title (or F2) to rename in place; Enter or
  blur saves, Esc reverts. (S–M)
- No keyboard switching: add ⌘J (switcher with search focused), ⌘[ / ⌘] (previous / next), ⌘⌫ delete. (S)
- Add a native **Conversation** menu in the menu bar; move Reload (⌘R) behind a debug flag. (M)
- Search appears only above 8 conversations; always have an unboxed "Search" field. (S)
- Forks: no feedback, all named "X (fork)". Close the menu at once, toast "Forked from “X”", name
  "X 2", show "↳ from X"; later "Fork from here" on a message. (S/M)
- Merge the persona and conversation menus into one Switcher component (they differ in keys, search
  threshold, outside-click handling). (M)
- Attention dot on the conversation trigger when another conversation needs you; let the title use the
  header width. (S)
- After delete, open the next most recent conversation. (S)
- Long lists: spacing-only groups Today / Previous 7 days / Older, with running and waiting ones under
  Active. (S–M)
- Archive between keep and delete, with "Archived (n)" at the foot of the switcher. (M)

## Conversation stream and composer

- **Approval card**: the command (or diff) is the headline ("Run this command?", "Edit foo.ts?"); three
  short buttons **Allow** · **Allow for this run** · **Deny**, "Always allow…" in a small menu; scope
  explanations in tooltips; one "Details" fold for the matched rule and uncovered commands; key hints
  only while the card is focused. (M)
- Colour only what needs you: successful lines neutral, red for failures, amber for waiting; cut the
  glyph set to about four. (S)
- Agent line: "Research auth flow · 12 steps · 1m" plus a status only when not fine; model and
  "forked" move to the details. (S)
- Group tool calls as they finish (one live line "Reading 4 files, ran 3 commands…") instead of
  collapsing everything when the run ends; count denied as "denied", not "failed". (M)
- Questions: placeholder "Answer X's question…", "Type an answer" instead of "Other", numbers on
  options, "Let X decide" instead of "Skip". (S)
- Quote replies: chips above one text box instead of a textarea per quote; warn about empty diff
  comments instead of dropping them. (M)
- Errors: no "Error" word next to the red glyph, no duplicate in the status line, inline **Retry** or
  **Open settings** where possible. (S)
- Banners as short lines with an action: "Offline · retrying in 4s" (Retry), "2 connections need
  setup" (Set up). (S)
- Drop persistent hints: "(/ for commands)", "· ⌘. to stop", "Sending a message starts the agent
  again." (S)
- One word for "needs your decision": **Needs you** (today five variants). (S)
- Expanded tool line: one muted footer "bash · exit 1 · 2.3s · rule: npm test *" instead of a fact
  table; "via script" instead of the swan-tool sentence. (S)
- Credential line: "Sent without your GitHub token · GET /repos/… (3×)" with **Allow this…**; failed
  attachments get **Retry** and "Send without failed file". (S)
- Empty state: "What should X work on?" only. (S)

## Settings and panes

- New persona: one short screen (Name, Model, Folders), file name derived from Name, errors only after
  blur or Create; first run gets an inline model-key field. (M)
- Rules: one shared rule-row component (pattern + Allow/Ask/Deny control, autocomplete for tools and
  `mcp__server__*`) instead of three textareas. (L)
- "Until stopped" approvals: one card "Allowed until stopped · 3" instead of three sections with three
  names. (M)
- Allowed hosts: show the hosts directly (Public / Company network), remove on hover, "+ Add host";
  "Other credentials" under Advanced. (S/M)
- Credential rules: one line per rule, a segmented preset control that shows the preset in effect
  (Read-only / Read + ask to write / Full / Custom); patterns only under Custom. Today "Preset…"
  overwrites silently. (M)
- Schedules and watchers: validate them (today unchecked), summary rows that expand, one "Add ▾" menu,
  advanced fields folded; unattended credentials picked from a list. (L)
- Triggers pane empty state points at YAML; link to the editor instead. (S)
- Blocked request: "Allow api.example.com" button that opens the hosts screen on that row. (S)
- One noun per concept: Context (not Usage), Memory (not Memory brief), Schedules (not Triggers),
  Network (not Allowed hosts). (S)
- Better card summaries ("1 can change, 1 can read", "3 skills", "Brief on · Auto-tidy"). (S)
- Group settings cards (Access, Abilities, Automation, Memory); Export and Delete into a "⋯" menu. (M)
- Saving: a dot on cards with unsaved edits, no footer when nothing changed, a short conflict
  message. (S)
- Adding a credential: Name → Value → "Sent only to" chips, the rest under Advanced. (M)
- Folder editor: "Can change | Can read" control, "Mounted at" under Advanced, restart note once,
  "Choose…" picker. (S/M)
- MCP servers as rows with "Edit JSON" for power users; skills checklist shown directly. (M)

## Quality of life: what popular harnesses have and Swan doesn't

Compared with Claude Code (CLI, desktop, web), Codex, Cursor, Windsurf, Zed, VS Code Copilot, Conductor
and Warp, from their docs and changelogs as of 30 Nov 2026. "Expected" means three or more of them have
it. Swan's current state is from reading `apps/desktop/ui/src` and `apps/desktop/main`.

### Expected, and missing in Swan

| # | Feature | How others do it | Swan today | Effort |
|---|---|---|---|---|
| 1 | Notifications when an agent finishes or needs you | OS notification; setting Off / When Swan is in the background / Always; dock badge with the count waiting | In-app toasts only | S |
| 2 | Visible queue, steer vs. queue | Queued messages stay visible (greyed) with Edit / Remove / Send now; Enter steers at the next step, Tab waits for the turn to end | Queued text disappears behind "1 message will steer the next step" | M |
| 3 | Rewind | A checkpoint per message; restore code, the conversation, or both; editing an earlier message resends from there | Nothing undoes the agent's file changes | L |
| 4 | Keep / Undo in the diff | Per hunk, per file, or all, in the Changes pane | Changes pane shows hunks and takes comments; no undo | M |
| 5 | Prompt history | ↑ recalls earlier prompts; Ctrl+R searches them | Absent | S |
| 6 | @-mentions | Files and folders (persona folders), earlier conversations, with autocomplete and chips | Absent | M |
| 7 | Conversation list with status | A sidebar list: running, needs you, unread, changed files; Ctrl+Tab cycles | No list on screen; one header dropdown | M |
| 8 | Find in conversation | ⌘F, plus jumping prompt to prompt | Absent | S–M |
| 9 | Live plan / todo list | The agent's checklist shown while it works, toggled with a key | Tracker pane lists work items; nothing inline | M |
| 10 | Command palette | ⌘K searches actions, conversations and settings | ⌘K switches personas only | M |
| 11 | Context in the composer | A small ring with "% left" and a breakdown on hover; /compact with a focus hint | A percentage on the overview card | S |
| 12 | Copy, highlighting, themes | Copy a whole message (as Markdown); syntax-highlighted code; light and dark themes; font size | Copy on code blocks only; no highlighting; dark only; Electron zoom | S each |
| 13 | Long paste as an attachment | A long paste becomes a "Pasted text · 240 lines" chip | Pasted inline | S |
| 14 | Archive and pin | Archive with a filter to bring back; pinned conversations on top | Absent | M |
| 15 | Side question | /btw or a side chat that doesn't enter the main thread | Absent | M |
| 16 | Shortcut help | `?` in an empty composer shows the shortcuts | Absent | S |
| 17 | Open in editor | Click a file or line in a diff to open it in VS Code / Cursor / Zed | Absent | S |
| 18 | Two conversations side by side | Split view, or pop a pane out to its own window | One conversation at a time | L |

### Distinctive ideas worth taking

- Sound when an agent is done (Zed), as an option next to notifications.
- An activity inbox of everything waiting on you across conversations (Codex, Warp); fits the playbook
  suggestion inbox.
- Stash a draft and bring it back (Claude Code Ctrl+S).
- Next-prompt suggestion as ghost text, accepted with Tab (Claude Code, Codex).
- Verbosity modes for the stream: normal / show thinking / show everything (Claude Code, VS Code).

### Already in Swan

Model and effort picker in the composer, thinking display, drag-and-drop and paste of files and
images, comments on diff lines sent with the next message, forking (whole conversation), reconnecting,
stick-to-bottom with "Jump to latest", slash commands including skills, quote replies.

### Suggested order

1. Small and high value: notifications and dock badge (1), prompt history (5), find (8), copy whole
   message, syntax highlighting and light theme (12), long paste chip (13), context ring (11),
   shortcut help (16), open in editor (17).
2. The visible queue with steer vs. queue (2), together with the behaviour fixes above.
3. Conversation list with status (7) together with the row menu, inline rename, undo delete and
   archive (14) from the conversations section.
4. Keep / Undo in the diff (4), then rewind (3), which shares its file snapshots.
5. @-mentions (6), command palette (10), live plan (9), side question (15), split view (18).

## Decisions (30 Nov 2026)

Design canvas: https://claude.ai/artifact/2MTnT3WzcfDybtAfbncp6A

1. **Conversation list**: hidden by default; ⌘\ shows it (remembered).
2. **Delete**: at once, with an Undo toast; deleted conversations go to a server-side trash for 30 days.
3. **Rule order**: one order everywhere, **deny → ask → allow** (tool permissions change from
   deny → allow → ask). On load, Swan lists rules whose outcome changes so the user can fix them.
4. **Enter while the agent works** steers its next step; **Tab** waits until the turn ends.
5. **Temporary approvals** are called **"for this conversation"** everywhere ("until stopped" and
   "for this run" go).
6. **Light theme**: later, not in the first batch.
7. **Plan list**: shown only when a task has three or more steps; a running playbook shows its steps
   in the same list.
8. **Build order**: first the six behaviour fixes, the main screen and the decision cards; Swan is
   restarted after each batch.
