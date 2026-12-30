# PrintLab AI

Turn a description or a reference photo into an editable 3D model for a household FDM print. Start with the sample bracket to try the preview, feature edits, and STL export without an AI connection.

## Create a part

1. Describe the part, upload a reference photo, or do both. The camera button opens the rear camera on supported phones.
2. Supply a measured dimension and any critical hole spacing, thickness, or clearance. A photo provides shape cues, while actual measurements establish scale and fit.
3. Use **Settings → Connect ChatGPT** to generate and revise with your ChatGPT plan. OpenAI handles sign-in. You can also use **Import from ChatGPT** to copy a brief and paste the returned design JSON.
4. Inspect the model, confirm any provisional dimensions, then download the **Bambu Studio file**. It opens as a project with every part and color in place. For another slicer, take the STL or STEP under **Other files**. Inspect the sliced layers before printing.

Use **Design chat** to discuss what to build, answer follow-up questions, and request revisions. PrintLab saves conversations in this browser. Start fresh with **New chat**, or reopen a conversation from **Saved chats**. The most recent 24 messages and the selected geometry go to the AI with your next reply. Use **Model version** to view or export a saved version and **Color overlay** to compare it with another in the same CAD coordinates. A revision made from an earlier version is saved as a new version. Use **Edit features** to adjust dimensions, positions, or angles directly. You can undo model changes during the session or save the editable JSON. The last successful editable design is saved to this browser. The reference photo stays in the tab until generation. If you explicitly select the OpenAI API key option, the key stays in the tab and applies only to that route.

## Change an existing 3D file

Use **Library → Open a 3D file** (or the ＋ button in Chat) for an STL, 3MF, OBJ, STEP or zip of up to 100 MB. PrintLab repairs it where it can, shows it with its size, and then takes changes in words: add, cut, move or resize holes, letter, resize, stretch, turn, mirror and split. The file itself is operation 1 of the design and is never redrawn. Each version is measured against the one before, so a change somewhere else is caught. STL, 3MF and OBJ files come back as STL. A STEP file also comes back as STEP when the exact version of the change matches. This needs the owner workspace.

## Scope

PrintLab makes mechanical parts such as brackets, spacers, plates, and simple housings assembled from a small set of parametric primitives. It uses a photo as a reference for reconstructing shape. Complex organic or obscured geometry may be approximate or outside its modeling capabilities. The app checks the shape in software. A physical fit, load capacity, and printer-specific settings still need verification.

### Parts and colors

Ask for several parts, several colors on one part, or both. A line under the preview shows how many there are, and a tap on it lists each part's size and each color. Changing a color there does not rebuild the shape. See [docs/parts-and-colors.md](docs/parts-and-colors.md).

## Development

Requires Node.js 20.19 or later.

```sh
npm install
npm run dev
npm test
npm run build
```

Vercel serves the Vite app. The browser builds the validated feature model with Manifold and renders it with Three.js. The optional `/api/design` function forwards a caller-provided API key only to OpenAI. When a ChatGPT subscription is connected, generation uses the separate subscription route and does not switch to API billing on errors.

### CAD browser regression

Run `npm run test:e2e` with OpenSSL, Python with `cadquery==2.7.0`, and Chromium installed via `npx playwright install chromium`. You can point to local executables with `PRINTLAB_PYTHON` and `PRINTLAB_CHROMIUM`. The test runs over loopback HTTPS, exercises the owner session and upload, and uses the real CadQuery compiler with repeatable AI responses. It covers successful repair, a failed second attempt, and reopening the last valid preview.

## From an idea to a part that fits

A new project with **Ideas first** switched on goes through these steps. Each is a phase of the same background job queue (`subscription/workspace.js`), and what was decided is kept with the project as `chat.brief` (`src/guided.js`).

1. **Sizes.** The AI picks the few sizes that decide the fit and says where they are on the photo. The page shows one at a time with a line on the photo (`src/measure.js`).
2. **Ideas.** Three rough drawings, made by the real CAD builder, with print time and weight (`src/ideas.js`). Nothing is built before a yes.
3. **Test print.** When something has to fit closely, the joint alone in three numbered widths (`src/fit.js`). The answer sets the room in the full part, or asks for another test. Without a close fit this step is left out.
4. **The part.** Planned, built, compared with the request and repaired as before.

A shape the fixed operations cannot do well is written by the AI as code, the `code` operation. `subscription/design-code.js` runs it in a Vercel Sandbox made for that one run from an image with only Python and CadQuery: network policy `deny-all`, no environment variables, no projects and no sign-ins. Only the solid comes back. Its sizes have names and can be changed under **Edit features**.

`e2e/guided.mjs` goes through all steps in a browser with a stand-in for ChatGPT. `e2e/code.mjs` builds real coded shapes.

## Vercel subscription setup

1. Define a high-entropy `PRINTLAB_OWNER_CODE` (at least 24 characters) in the Vercel project's Production environment and deploy. Keep its value private. Rotating it invalidates existing owner-browser sessions.
2. In **Settings**, choose **I have the owner code** and enter it, then choose **Connect ChatGPT**. Approve the device code at the official OpenAI sign-in page. Enable device-code authorization in ChatGPT's Security settings if required.
3. Return to PrintLab. Once it shows the account as connected, **Send** uses the signed-in ChatGPT plan.

### Letting other people in

**Settings → People** makes a link for someone. It works once, for seven days. They pick a password, then connect their own ChatGPT. Nothing of theirs is shared with the owner or the other way round:

- Library, uploads and builds are kept under `printlab/people/<id>/`. The owner's stay where they always were. `accountStore` in `subscription/people.js` is the only way in, and it cannot leave that folder.
- ChatGPT and the CAD builder run in sandboxes named after the account. A build without a known account does not run, so it can never use someone else's sign-in.
- Passwords are stored as scrypt hashes and links as SHA-256. Eight wrong passwords lock the name for 15 minutes.
- **Pause** signs someone out everywhere and keeps their work. **New link** lets them pick a new password.

The subscription route starts a private, named Vercel Sandbox only after browser authorization. It launches the pinned official Codex App Server over stdio. Codex manages and refreshes its credentials in the sandbox, whose private filesystem persists between sessions. PrintLab never reads those credentials or forwards them as API tokens. There are no exposed sandbox ports, and each design uses an ephemeral read-only thread. As with any Codex session, plan/credit limits still apply. The public sample and manual export still work without authentication. See [Codex App Server](https://learn.chatgpt.com/docs/app-server) and [Vercel Sandbox](https://vercel.com/docs/sandbox).
