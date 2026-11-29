# Need to do

Performance, bug and security review of Projects Dashboard as a **Windows-only** Electron app (28 November 2026).

**The biggest performance problems are constant full rescans, blocking work in the main process, and nonstop GPU effects.** There are also bugs that can lose your data.

These findings come from reading the code in the working tree, including uncommitted changes. The app wasn't run or profiled, so speed and GPU effects are expected rather than measured. Line numbers match the code at the time of the review.

## Status (29 November 2026): fixed

All items below are done in the code. Line numbers and links describe the code **before** the fixes.

**Still for you to do**

- [ ] Close the running app (check the tray), then run `npm install` to install Electron 45.5.0 in this project.
- [ ] Decide whether website screenshot capture should be off by default. It is still **on**.
- [ ] Try by hand what wasn't tested automatically: Import and Export, drag and drop, Move and Move to Recycle Bin from the menu, Open in editor, Open terminal, the tray icon, the Ctrl+Shift+D hotkey, installing the new installer and updating.
- [ ] Commit the changes.

**Known limits**

- Git protections cover `core.fsmonitor`, hooks and signature checks, not every setting an untrusted repository can use (such as file filters).
- The custom editor command is a setting the app's page can change, so it relies on the page staying secure.
- GPU use and speed were not measured.
- The installer grew from about 74 MB to 100 MB, because Electron 45 is much larger than 30.

## Suggested order

- [x] **1. Protect data:** fix settings saves and import, add the single-instance lock and make Move safe.
- [x] **2. Reduce security risk:** fix the Git options, then upgrade Electron.
- [x] **3. Quick speed gains:** fix the animations, blur and editor detection.
- [x] **4. Larger work:** redesign scanning and file watching, then add thumbnails and smaller screen updates.
- [x] **5. Finish:** fix the remaining bugs, harden security and clean up packaging.

## Fix first: Electron version

- [x] **Upgrade Electron.** The lockfile has **30.5.1**, which [stopped getting support on 14 Oct 2024](https://endoflife.date/electron), so it gets no more Chromium security fixes. Versions 43–45 were supported at the time of the review. Move to 45 (45.5.0 was the latest).

Check these [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes) when upgrading:

- [x] **Clipboard (44):** `writeText` returns a Promise, so await it at [main.js:696](main.js#L696).
- [x] **File dialogs (43):** they open in Downloads unless you pass `defaultPath`, so save the last folder used.

## Performance

### High impact

- [x] **1. Any file change rescans everything** ([main.js:468-504](main.js#L468-L504)). While you code, every project is read again and gets 2–3 Git processes, even with the app in the tray. Each rescan also covers the cards with the loader and rebuilds them all.
  - Rescan only the changed project, and wait while the window is hidden.
  - Add a maximum wait, because nonstop writes keep delaying the refresh.
  - Queue changes that arrive during a scan; [app.js:730](renderer/app.js#L730) drops them.
- [x] **2. Scanning runs in the main process, one project at a time** ([scanner.js:769-810](scanner.js#L769-L810)). It also uses synchronous file reads and reads `package.json` up to six times per project.
  - Move it to a `utilityProcess`.
  - Handle about 4–8 projects at once.
  - Read each file once and cache unchanged results.
- [x] **3. Editor detection can freeze the app** ([main.js:258-297](main.js#L258-L297)). `execFileSync("where")` runs for each editor not found at a known path, at startup and on each "Open in editor" without a custom command. Make it asynchronous and cache the result.
- [x] **4. The GPU may never rest** ([styles.css:92-155](renderer/styles.css#L92-L155)). Three large blurred shapes move forever behind glass blur effects. Each card has up to five of those effects across its two faces and three buttons, so Chromium likely keeps redrawing them while the app is visible.
  - Make the background still, or pause it when the window loses focus.
  - Remove blur from cards and their buttons, and use more opaque colors.
  - In grid view, set `.card-back` to `display: none`. No hover rule that shows it was found, yet it has `will-change` and blur.
  - Animate `transform` or `opacity` for the "Live" pulse instead of `box-shadow`.
- [x] **5. Reduced motion doesn't stop animations** ([styles.css:2137](renderer/styles.css#L2137)). It makes endless animations cycle every 0.001 ms. Use `animation: none`.

### Medium impact

- [x] **6. Images load at full size** ([main.js:836-848](main.js#L836-L848)). The main process reads each whole file into memory, and large images are decoded for small thumbnails. Create cached thumbnails and stream files with `net.fetch(pathToFileURL(...))`.
- [x] **7. The whole grid is rebuilt for small changes** ([app.js:1093](renderer/app.js#L1093)), including search and favorites.
  - Update or reorder existing cards, and render each view's markup only once.
  - Cache search text and use one `Intl.Collator` for sorting.
  - Disconnect the old image observer before each rebuild.
  - Try `content-visibility: auto` on cards. List virtualization is only worth it with hundreds of projects.
- [x] **8. Startup is slower and rougher than needed.** `extras.js` loads late ([app.js:2340](renderer/app.js#L2340)), so dark theme users may see a light flash.
  - Apply the theme before first display.
  - Load the updater only when needed.
  - Call `Menu.setApplicationMenu(null)` before the app is ready, as the [performance checklist](https://www.electronjs.org/docs/latest/tutorial/performance) advises.
- [x] **9. Clean up Windows packaging.**
  - Use the installer as the main build. The portable version unpacks on each launch and doesn't support auto-update.
  - Keep only the languages you need with `electronLanguages` to reduce size.
  - Use a multi-size `.ico` for sharper app and tray icons.
  - Remove the Linux and macOS code and build settings.

## Bugs

| Done | Bug | Effect and fix |
|---|---|---|
| ☑ | Import doesn't reload the app's current settings ([extras.js:352](renderer/extras.js#L352)) | **The next save can overwrite imported data with old values.** Reload the settings and restart folder watching after import. |
| ☑ | A damaged settings file is treated as empty, and saves can be interrupted ([main.js:74-90](main.js#L74-L90)) | **The next save can erase notes, tags and ratings.** Save to a temporary file then rename it, and keep a backup. |
| ☑ | Two separate pieces of code save settings | Changes made close together can overwrite each other. Let the main process merge and queue them. |
| ☑ | No single-instance lock | Reopening an app that's in the tray starts a second copy that writes the same settings. |
| ☑ | "Move" to another drive doesn't check the destination ([main.js:674](main.js#L674)) | **It can merge into and overwrite an existing folder, then delete the source.** Stop if the destination already exists. |
| ☑ | Captured screenshots are lost on rescan ([app.js:759](renderer/app.js#L759)) | They don't return until restart. Keep them across rescans. |
| ☑ | Only 10 screenshot requests are processed, but all are marked as tried ([main.js:589](main.js#L589)) | Projects after the first 10 get none, even cached ones. Process the rest in later batches. |
| ☑ | "Close to tray" has different defaults ([main.js:824](main.js#L824)) | It can appear on while closing actually quits. Use the same default in both places. |
| ☑ | VS Code paths include only the per-user install ([main.js:206-227](main.js#L206-L227)) | With other installs, the `where` fallback can pick a script that fails to start while the app reports success. Add the other install paths and report launch errors. |
| ☑ | TypeScript and Kotlin counts can add a number to `undefined` ([scanner.js:465](scanner.js#L465), [scanner.js:485](scanner.js#L485)) | Some projects are labeled JavaScript or Java. Default each count to 0. |

## Security

See the [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security).

- [x] **Running Git on untrusted repos:** [scanner.js:635](scanner.js#L635) turns off Git's ownership protection. A repo's own settings, such as `core.fsmonitor`, can make `git status` run a program. Remove `safe.directory=*` or limit it to trusted folders, and pass `-c core.fsmonitor=false`. That setting doesn't cover every risk from an untrusted repo.
- [x] **File access:** the `local://` handler can read any file, and file actions accept any path. Limit both to your project folders, check who sent each request, and remove `bypassCSP`.
- [x] **Easy hardening:**
  - Set `sandbox: true` (the preload looks compatible).
  - Block unwanted navigation.
  - Set Electron fuses.
- [x] **Screenshots:** the app automatically visits web addresses found in project files. Deny permission requests in that window and restrict navigation. Consider making capture opt-in.

## What's already good

- Context isolation is on and Node integration is off.
- The page has a content security policy.
- The preload exposes specific functions.
- The window waits until it's ready to show.
- Images load only when needed.
