# Copy Mode

Search, select, and yank live terminal scrollback with Vim keys. The mode sits in each pane's title bar, leaving the terminal visible. A session holds its place when you switch panes and resumes when you return.

![Copy Mode](preview.png)

## What you see

A 32-point pane header shows the usual title when idle. In copy mode it shows a `COPY`, `VISUAL`, `V-LINE`, or `YANK` badge, the line or selection count, and an exit button. Search prompts take the place of the title. A paused session shows its line number in the header. The terminal renders the actual text and ANSI colors, with an amber cursor or blue selection highlight supplied by the mod.

## How it behaves

- `Ctrl+Shift+[` or **Copy mode** in the command palette toggles the focused pane's session.
- `h`, `j`, `k`, `l`, `w`, `b`, `e`, `gg`, and `G` move through scrollback. Motions accept counts. `/` and `?` search, and `n` and `N` repeat a match.
- `v` starts character selection, `V` starts line selection, and `y` yanks. `Enter` copies the selection or current line and exits. `Esc` clears pending input or selection first, then exits. `q` exits from normal mode.
- Moving to another pane pauses the session. Each pane holds its own cursor and selection. Exiting clears the selection and restores the scroll position from when that session opened.

See [the full key reference](mods/copy-mode/README.md) for motions, marks, and text objects.

## Built from

1. Read `~/.config/herdr-app/AGENTS.md`. Copy `mods/copy-mode/` into the app's `mods/` directory and merge the provided `keys.json` bindings into the existing `terminal` section.
2. In a personal layout, find the terminal group's `pane.header`. If the current layout is shipped with Herdr, duplicate it with **Duplicate layout** in the command palette first. Set `pane.header.content.mod` to `copy-mode`. Preserve other header settings. If the pane has no header, use this for `pane.header`:

   ```json
   {
     "content": { "mod": "copy-mode" },
     "program_background": true,
     "height": 32
   }
   ```

3. Activate the edited personal layout and run `herdr-app check ~/.config/herdr-app/mods/copy-mode`.

`main.js` creates one header view per pane. It reads `props().pane` and `props().terminal`, dispatches `copy-mode.toggle` through `nextCommand()`, and reads scrollback in batches with `terminalRows()`. `motion.js` handles cursor motion, search, and selections. The view uses Herdr's terminal selection, copy, and scrolling commands and stores search history and marks through Herdr shared state.

## Watch out

- A terminal group must mount the header mod for its panes to respond to the toggle. Set the mod on the pane header in the layout tree. Layout options such as `pane_gaps` can change the header's appearance and do not accept `content.mod` overrides.
- The mod temporarily writes selection colors in the Herdr app's `settings.json` during an active session and restores the previous colors when the session pauses or closes. It uses the terminal's existing clipboard integration.
- `motion.js` must stay next to `main.js`. Keep both terminal key spellings from the snippet to handle keyboard layouts that report the shifted bracket as `{`.

## Done when

- The installed mod passes `herdr-app check`.
- Open it in a pane with scrollback, search, select a line, and yank it. `Enter` exits and restores that pane's scroll position.
- Open it in two panes. Switching between them pauses and resumes the corresponding session without sharing selections.
