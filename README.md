# Quiche

A chat-style notes app with a terminal look. Write a note, send it, scroll up for older ones. Every note deletes itself after 30 days unless you pin it. The quiche on the welcome screen loses slices as your next note gets closer to expiring.

## Put it online

1. In this repo, go to Settings, then Pages.
2. Choose "Deploy from a branch", `main`, `/ (root)`.
3. Open the page on your phone and add it to the home screen.

## Use

- Tap a note to pin, extend, copy, edit or delete it.
- Write a sum such as `1200*3+18%` and the answer appears beside it. End a line with `=` to get an answer after words, as in `Lunch 3*120=`.
- Tap `/` for search, export, import and settings.
- Tap Save to update your sync file. It turns green when something isn't in the file yet.
- Settings has the theme and the sync file.
- On a computer, Enter sends and Shift+Enter adds a line.

## GitHub sync

Works in every browser, iPhone included. Notes save and load by themselves while the app is open.

1. In the installed app, open Settings and tap "Make a token on GitHub". Leave only `gist` ticked, generate the token and copy it.
2. Paste it into Settings and tap Connect. Do the same on your other devices; they find the same gist.

Things to know:

- The notes are plain text in a secret gist. Secret means unlisted: anyone who has the link can read it.
- GitHub keeps old versions, so expired and deleted notes stay in the gist's history. To clear it, delete the gist on GitHub; the app starts a new one from the notes it has.
- The token is stored in this browser on your device. Other pages on the same github.io address could read it, so give it the `gist` permission only.

## Sync file

Your notes can live in one file, `quiche.json`, in iCloud Drive or any other synced folder.

- **Chrome or Edge on a computer:** Settings, then "Create a sync file" or "Use an existing file". The app then reads and writes it by itself while it is open. Install the app so the browser remembers the permission.
- **iPhone, Safari and Firefox:** these browsers don't let a web app keep a file open. Use "Load from file" in Settings before you write and tap Save when you're done.

Files are merged, never swapped: for each note the latest change wins, and deleted notes stay deleted on every device.

## Where notes live

Notes stay in the browser on your device (localStorage), plus the gist or sync file if you use one. The file is plain text, so anyone who can open it can read the notes. Without a sync file, clearing the browser's site data deletes your notes.

## Change it

Plain HTML, CSS and JavaScript with no build step. After an edit, change `VERSION` in `sw.js`; without that, devices keep the old version. An open app then updates and reloads itself. The 30 days is `LIFE` at the top of `app.js`.

JetBrains Mono is included under the SIL Open Font License (`fonts/OFL.txt`).
