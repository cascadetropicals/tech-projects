# Tech Projects board

Kanban board for tech projects and Tech Support tickets (Cascade Tropicals).

- `index.html` is the whole front end (served by GitHub Pages). It is `apps-script-Index.html` plus a small block (viewport, title, sign-in card and a replacement for `google.script.run`). The hosted file is 6,210 characters longer than `apps-script-Index.html`; a different number means the two have drifted apart.
- `apps-script-Code.gs` is the backend (Google Apps Script web app, `doPost`: `login` and `rpc`). Only functions listed in `apiFunctions_` can be called.
- `apps-script-Index.html` is the editable copy of the front end.
- Who may sign in: tab APP ACCESS, column `Tech Projects` (central list for all apps).
- The Google Sheet, its ID and all data stay private; nothing secret is in this repo.

Commit messages: `tech-projects-vNN: what`.
