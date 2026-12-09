# Link Hints

Open URLs printed in the active tab with a keystroke. A popup lists links from the tab's visible terminal panes, prioritizes the focused pane, and lets you open or copy a link without reaching for the mouse.

![Link Hints](preview.png)

## What you see

A theme-colored popup sits near the top of the window, 640 points wide with a height limit of 70% of the window. The header shows a title, the link count, and an Esc button. Each 36-point row has a number for the first nine links, a URL, and a source pane label when several panes are visible. A scrollback badge appears when the links came from earlier output.

## How it behaves

- `Ctrl+Shift+H` or **Link Hints (URL 열기)** in the command palette opens the popup. `Esc` or `q` closes it.
- `1`–`9` open the corresponding link. Arrow keys or `j` and `k` move the highlight. `Enter` or a click opens the selected URL. `c` copies the highlighted URL.
- The mod joins wrapped lines and deduplicates URLs. It looks at the visible rows first, and scans up to 200 preceding rows per pane when none are visible. With a zoomed pane it scans that pane only.

## Built from

1. Read `~/.config/herdr-app/AGENTS.md` and copy `mods/link-hints/` into the app's `mods/` directory.
2. Merge the supplied `keys.json` into the existing `global` section. Run `herdr-app check ~/.config/herdr-app/mods/link-hints`.

The manifest defines a `place: "none"` popup and a command-palette entry. `main.js` gathers the active tab's terminals with `focused()`, `spaces()`, and `panes()`, and reads text with `terminalRows()`. It renders the rows with `gpui-kit` and `gpui-base`, opens HTTP(S) URLs using Herdr's opener, and uses `open` on macOS or `xdg-open` on other systems when an external opener is needed. The clipboard is handled by Herdr.

## Watch out

- A URL is opened only after you select it. The popup can call a system URL handler for `file:` and `ftp:` links or when Herdr's opener fails.
- Number keys cover the first nine results. Arrow keys and `j`/`k` reach the rest. The scrollback scan is a fallback for tabs with no visible matches.

## Done when

- The installed mod passes `herdr-app check`.
- Print URLs in two panes, open the popup, and verify the focused pane's links come first and duplicates appear once.
- Move to a link and press `c`. The popup closes and the clipboard contains that URL. `Esc` closes it without opening a link.
