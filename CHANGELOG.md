# Changelog

## 0.1.3

- Keep an open menu at a stable position for the same native Range; stop following later native-popup movement while the user approaches or presses a button.
- Isolate pointer/mouse events originating in the extension menu at the window capture boundary, preserving the saved action anchor and leaving other native controls untouched.
- Keep a completed action dismissed until a new selection gesture rather than reopening after a short timeout.
- Pause automatic reading-DOM reconstruction during native modal/image-viewer transitions, and suppress stale underlay selection menus while a modal is active.
- Add regression scenarios for native outside-click handlers, moving popup coordinates, and opening/closing a native image dialog. These are compatibility fixes, not evidence of or a bypass for an anti-extension mechanism.

## 0.1.2

- Remove the permanent corner dock and paragraph-hover button. Selection actions now appear next to the selection, adjacent to the native Ask ChatGPT control when available, and dismiss when the selection clears.
- Use the browser's text range as the marking scope. Remove content-type, recognized-message, single-message and media-intersection eligibility checks; native editable fields retain their editing behavior.
- Anchor new marks against page text and context. Keep message selectors only to replay existing v0.1.x records.
- Hide fully selected inline media such as link favicons together with selected text; undo/unfold restores the original elements and markup.
- Coalesce overlapping hidden ranges rather than refusing the next selection.
- Keep the global toggle and an always-accessible undo action in the extension popup.
- Preserve the native Range when no hidden text needs reconstruction, and keep Escape dismissal in effect until a new selection gesture.
- Update tests whose single-message rejection and permanent-control expectations were explicitly superseded by the requested interaction.

## 0.1.1

Fixes for the reported first-use failure where selecting text only opens ChatGPT's native menu:

- Detect message-ID-only, turn/article and main-content layouts, and the selected markdown part rather than always using the first part.
- Handle selection gestures during capture and distinguish actual body selection from keyboard focus retained by the composer.
- Keep visually visible text eligible when a native popover applies `aria-hidden` to the background.
- Allow immediate consecutive selections and reposition the toolbar after scrolling instead of permanently hiding it.
- Place the toolbar above the selection to leave room below for Ask ChatGPT.
- Give the unfold marker its own measurable hit area; the first Chromium run caught its previous zero-height inline box.
- Add an explicit “标记选区” control and local, text-free diagnostics in the extension popup.
- Add regression scenarios and a Chromium integration workflow; preserve the v0.1.0 source in repository history.

The reported user's exact live ChatGPT DOM is not inspected by the browser connection, which blocks that origin. Synthetic fixtures and integration results should not be represented as verification of that page.

## 0.1.0

Initial reversible highlighting, text/paragraph folding, undo, per-conversation persistence and global toggle. The initial checks used a DOM model; the user subsequently reported that the first selection never produced the editing toolbar.
