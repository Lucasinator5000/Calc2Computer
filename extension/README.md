# Calc2Computer browser extension

Load this folder unpacked from `chrome://extensions` with Developer mode enabled. It bridges the Calc2Computer GitHub Pages page to Duck.ai and DuckDuckGo.

## Chat behavior

- **Continue current chat:** questions reuse the selected Duck.ai tab and continue that conversation.
- **New chat:** creates a fresh Duck.ai tab and makes it the selected conversation for future questions.
- The selected chat tab is remembered using extension storage.

## Adaptive page handling

The extension waits for the Duck.ai page to finish loading, then polls for the actual message input instead of relying on a fixed startup delay. After submitting, it polls for a new assistant response and waits for the response text to stop changing before returning it.

Duck.ai is a website, not a documented automation API. Its page layout can change, so prompt submission and answer capture remain best-effort.

## DuckDuckGo

Search requests open a results tab, wait for search-result cards to appear, and extract titles, snippets, and URLs. The results are returned to Calc2Computer and can be transferred to the calculator reader.
