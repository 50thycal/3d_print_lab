# Build loop: goals and cycle log

## What success looks like for the person asking

1. **I ask once.** PrintLab keeps correcting its own work. I never have to read a CAD error and tell it what to do.
2. **I get what I asked for.** Every item I named is in the model, in the right place. Something checks the finished shape against my request, not only that the solid is valid.
3. **Curves, arches and drawings work.** Cups, arches, rounded corners, bent tubes, icons and line art build the first time they are described correctly.
4. **One bad detail never costs me the model.** If something cannot be built, I still get the rest, and I am told in plain words what is missing.
5. **It knows when to stop.** It stops when it is right, or when it has stopped getting better, and says which.
6. **I can see it working from my phone.** One line of status, with the detail behind a tap.

How each is measured: a fixed set of requests and designs in `lab/`, compiled by the real CAD kernel, rendered to pictures that are looked at, and the phone screen driven in a real browser.

## Baseline (main at 7706f2b)

- One build and one repair, then stop. A model timeout uses up the build.
- The compiler stops at the first bad operation, so a repair only ever hears about one problem.
- No operation can describe an arc, an outline, a turned profile or line art. Everything curved is a round tube bent through a spline.
- The reported failure, "Left coffee cup outline (sweep) did not change the solid. Move the cut into existing material.", reproduces in two ways: when the outline really floats above the face, and when a closed outline with square corners sits exactly where it should. In the second case the message is wrong: the kernel failed, and moving the cut can never fix it.
- Nothing compares the finished shape with the request.

The AI in cycles 1 to 3 was a stand-in, not the ChatGPT models PrintLab uses. Those cycles measure the loop, the CAD builder and the picture check. They do not measure how well the real models design.

## Cycle 1: curves and complex shapes

Eight requests (mug, vase, gear, hook, sign, stand, viaduct, Flight Board with cup and sliders), each run through the old and the new app. Both delivered eight of eight, so the count alone says little. The pictures said more.

- **Old hook was broken and nobody was told.** The arm was nearly cut off its plate. The kernel had returned a valid solid with a slice missing. Now material has to add up after every operation, and tubes have mitred corners. The same design builds whole.
- **Old vase was faceted** because it had no curved profile to turn.
- **New Flight Board** needed one repair: the picture check saw the title buried in a rail. **New stand** needed one: a one-arc outline was refused. Both fixed.

## Cycle 2: what the AI is told and can express

- The instructions still described the old shape format next to the new one, and contradicted it. Removed.
- **Hollow parts:** `wall` turns a drawn outside into a cup or vase. The first version left a post in the middle, seen in the picture. Now the outline is hollowed flat and turned once.
- **Drawings and names on curved surfaces:** `follow` lays strokes and text on a mug, vase or dome. The first version looked right and passed every kernel check, but a white speck in one picture turned out to be missing triangles: 279 to 1,792 open edges in the print file. Rebuilt as an even-depth skin of the surface. Zero open edges, and 31 s became 8 s for the worst case.
- **New check:** every finished model is tested for gaps in the print file, and the operation that caused them is named. All 15 designs in `e2e/shapes.json` and all 8 from cycle 1 have none.

## Cycle 3: the picture check

- The six equal views were too small for lettering, and nothing showed inside a part. Now there is one large view of the side with the most detail, raised and sunken detail are shaded apart, and one view is cut in half.
- Blind test: 12 models, 7 with planted mistakes (swapped numbers and a missing handle, a filled mug, an upside-down drawing, a blocked arch, a blind screw hole, a misspelled name, a wall that was too thin). The checker found all 7 and passed all 5 good ones.
- The old pictures scored the same, so this did not raise the catch rate. With the operation list hidden, the old pictures left wall thickness and raised or sunken text to a guess, and the new ones showed both.
- One picture showed letters pushing through a thin wall. Raised detail now grips 0.4 mm, whatever its height.

## Cycle 4: the phone screen

`lab/phone.mjs` plays a full Flight Board build at 390 x 844 in a real browser, with the real CAD kernel, and saves a picture of every state: signing in, planning, building, checking, a second round, finished, partly finished, stopped, and plan limit reached.

Found and fixed:

- With a part missing, the reply opened with "I added a compass rose" and then said it was not there. Now it opens with what is not right and why it stopped. The rest is behind one tap.
- The progress line repeated a whole sentence from the request and was cut off under the message box. Now it is one short line.
- The build dialog said "Round 2" twice and lost its progress bar in later rounds.
- After stopping, the Keep going button could sit half hidden.
- Opening a project that has to be rebuilt showed nothing for several seconds. It now says it is opening.
- Two password boxes on one page confused password managers. The API key box is now a password box only while it is open.

## Cycle 5: real builds on the ChatGPT plan

The first cycle with the models PrintLab really uses, on the preview deployment. I also looked at the picture of each finished model myself, except the viaduct, which was built before pictures were kept.

| Request | Rounds | App's check |
| --- | --- | --- |
| Mug with a raised name and an engraved mountain | 1 | 7 of 7 |
| Railway viaduct with three arches | 1 | finished |
| Flight Board, the exact request that failed, with a photo and a grid | 1 | 15 of 15 |
| Mug: name on the curve, plus a heart | 2 | 5 of 5 |
| Flight Board: airplane outline, arched title border | 1 | 3 of 3 |
| Mug: one smooth handle | 1 | 3 of 3 |

The second round on the mug was a misplaced cut, the same kind of error as the one reported. It fixed itself.

The check passed everything, and looking at the pictures still found faults:

- **Knuckled mug handle.** A tube could only be straight legs with rounded corners. `pipe` now has `smooth`, which follows one flowing curve, and the picture check treats a bent-looking curve as a fault. The real model redid the handle properly on the next request.
- **Notes about parts that were gone.** The plaque was removed, its size stayed in the notes. A change could only add notes, and when the list was full the new ones were dropped. A change now retires notes that are no longer true, and its own notes always stay.
- **Tiny title.** The Flight Board title shrank to 4 mm to fit its border. The instructions now say that letters under 5 mm blur, and to make room or say so.
- The checked picture could not be opened, so nobody could see what was judged. It now sits behind "N of N requests checked".
- The "Build" label named the model that did the check. Fixed.

## Cycle 6: a harder piece

One request with everything that used to fail: a chapel desk organizer with a pointed gothic doorway into a hollow inside, an eight-petal rose window, six arched side windows, a pitched roof with a card slot, engraved lettering and S-shaped scrolls. It built in one round, in one piece, at 120 x 80 x 110 mm, and the app's check passed 8 of 8.

By eye, it was not good enough:

- **The S scrolls were zigzags.** Smooth curves sampled a spline and then fitted arcs to the samples, which left long flat legs between tight bends. Arcs now go straight from point to point. The same five points give round bends, and vases, handles and loops got rounder too. The picture check now asks whether a named shape would be recognised.
- **The pictures showed a second, smaller door inside the real one,** and a glow around the lettering. Both came from the shading, which compared each spot with everything nearby, including the far wall seen through the opening. It now compares only with surfaces at nearly the same depth.
- The project was named "Small Chapel Desk Organizer About" while it built, and the preview showed the name twice. Fixed.

**Retest with the real model:** "make them real S scrolls that curl into a spiral at both ends, and make the rose window bigger". The app found a problem after the first compile, repaired it by itself in round 2, and finished with 5 of 5. By eye: two mirrored double spirals, a 28 mm rose window, nothing else changed, and the old 18 mm note was replaced.

## Opening a project

Reported from a phone: tapping a project seemed to do nothing, and loading was slow. `node lab/open.mjs <checkout>` times it at phone size, with 350 ms per request, a processor slowed four times, and an 8 second rebuild. The live app took up to 38 seconds for that rebuild.

| Step | Before | After |
| --- | --- | --- |
| Open the app until the projects are listed | 2.6 s | under 0.1 s |
| Tap a project until something changes | 1.7 s | under 0.1 s |
| Tap a project until the model shows | 1.7 s | 1.0 s |
| Tap a version whose file is gone until something changes | 10.4 s | under 0.1 s |
| Open that version again on the next visit | 10.7 s, rebuilt again | 1.5 s |

What was wrong, in order of cost:

- **A version without a saved file was rebuilt every time it was opened.** Restored and copied versions hit this. The rebuilt file is now kept and the version points at it. The server also reuses any finished build of the same design.
- **Nothing changed on screen until the model had loaded,** and every other tap was dropped meanwhile. The project or version now opens at once and the model follows. A tap during other work waits its turn.
- **A slow connection counted as a missing file** and started a rebuild. Only a missing file does now.
- **The library waited for ChatGPT's status, then asked for each project separately.** It now starts right away with one request.
- Model files were downloaded again on every visit. The browser keeps them now.
- The compiler measured the same solids over and over. Remembering the answers saves 4 to 40 percent with identical output.

## Large boards

A real request for a full game board, 178 x 248 mm with 85 operations and 29 pieces of lettering, failed on the live app. The design was sound. The compiler needed 206 seconds, the limit was 145, and a timeout left nothing to show.

- **Every operation was joined to the whole model on its own and measured twice,** so each detail cost more than the last. Details that do not touch each other are now joined in one step. The step counts only if the solid is valid, still one piece, and each part changed the volume by exactly its share. A detail that did not is joined on its own, with its own message.
- The same board now takes 39 seconds. Nine other models give the same size, volume and piece count, in 4 to 15 seconds.
- **Running out of time no longer ends a build.** Each pass has about three minutes. Then it saves the solid, and the next pass goes on from there, up to eight times, without another AI turn. The 85-operation board cut into 6 second passes gives the same size and volume as in one go.
- **One operation that gets stuck is left out by itself.** The next pass knows what the last one was stopped on. The rest of the model is built, and the AI is asked to make that one detail another way. `node e2e/passes.mjs` checks both.
- Checked once on the real servers with 12 second passes: a small change to the 85-operation board took three passes and one AI turn, and finished with every request met.
- A model may now carry 400 characters of lettering instead of 120.
- The new `manyparts` shape has 73 operations and one misplaced number. Only that number may be reported.

## Saying what should change

A finished board looked right at first glance but missed details from the reference photo, and nothing said so. Three causes:

- The planner could list at most 16 things to check, and the board has more than 40 details.
- The picture check only went through that list. It never compared the whole photo with the model.
- A symbol the builder simplified was only mentioned in the assumptions.

What changed:

- **Mark a change** in Preview. Tap a spot or drag a box, say what should change, add a close-up if it helps. Up to eight marks go out together. Each one carries its position in the design's own coordinates, the features around it and its photo, and each one is checked on the finished model by name.
- Every entry under Edit features has the same thing as **Change this**, for screens without the 3D view.
- The list can hold 40 things now, and the planner goes over each photo area by area.
- The picture check looks over the photos once more for anything the list left out. If the request asked for it, it is built in the same run. If not, the reply offers it with one button.
- Checked once on the real servers: four marks and one photo with close-ups on the 85-operation board. All four came out in two rounds and eight minutes. The last look at the photo found seven more details, built six and offered one.
- That run also showed two faults. The slots for loose pieces were narrower than in the photo, and a change from a later version came back although an earlier one was open. A note can now carry the size of the piece that has to fit, and the builder starts from the version that is open.
- A second run gave those sizes. All 13 slots were enlarged, two rounds, seven minutes. To make room it moved several numbers from the track to beside it, which the photo does not show.
- `PRINTLAB_SCENE=marks node lab/phone.mjs` walks through it at phone size.

## Asking for something a shape cannot hold

A golf tee was finished in shape, and the build still ended with "2 things aren't right yet". Both were colors: "The tee body is white" and "The lettering uses contrasting colors matching the logo". It spent four of its seven rounds on them.

- The planner wrote every wish down as something to see in the model. The picture check looked for white in a picture that is shaded green to show depth, and marked it missing.
- The builder answered four times, in words, that color is not part of the geometry. The loop threw the words away and told it that its answer held no geometry.
- The user was told that more tries were not helping, and not why.

What changed:

- A color, material, finish or print setting gets a statement of its own, and the picture check can mark it **unseen**. It is never repaired. The reply names it as still to set when printing.
- A repair answered in words is quoted back once, to the stronger model, with the choice to fix what can be fixed or to stand by it. A second answer in words ends the build, and the reason is kept behind "See what's missing and why". This covers every wish that cannot be met, not only colors.
- The large picture went to the round end of the tee, so the lettering was judged from a tile where it is a few pixels wide. The side is now chosen by the length of its drawn detail in millimeters. Of 19 test models only the tee changes its view.

Since then colors became part of the model, so color statements are checked again: a requested color that is not in the design counts as missing, and the repair adds it. `unseen` stays for material, finish and print settings. See `docs/parts-and-colors.md`.

Left open: lettering that crosses the seam of a turned body can leave a small false triangle in the print file, although the solid is sound and the surface is closed. The seam is where the profile starts, at local +X. On the tee it ran through the word.

## A logo on something round

Lines and words could be laid onto a curved surface, but a filled shape could not. A logo with solid areas had to be drawn as an outline, or stood on a flat plate that is wider than a thin shaft. **extrude** now takes `follow` as well, with its holes, raised or cut in. The test shape `badge` puts a framed badge and a sunk one on a tapered cup.

## Round shapes that look round

The preview drew every flat triangle as a flat strip, so a smooth shaft looked faceted. `smoothNormals` now blends the light over faces that meet at less than 28 degrees. Real edges stay sharp, and the shape itself does not change. Files for parts up to 100 mm also follow curves twice as closely, within 0.05 mm.

## Words on the underside of a lid

Two real color builds on the live app: a box with a lid in three colors and a round cup in four. Both finished in one round with the right parts and colors. The lid lay with its show side down, which prints best, but no picture showed that side. So the check passed red letters it had not seen, and the user had no quick way to see them. A color that the pictures would miss now gets a picture of its best side, the builder is told how to turn words on an underside so they are not mirrored, and the preview has Turn over.

## Where it stands

Real builds on the ChatGPT plan: 11 started, 11 finished as one solid model (or the separate pieces asked for), 7 in one round and 4 in two rounds.

Not proven:

- The old app was never run with the real models, so there is no before number for them. The before and after comparisons in cycles 1 to 4 used a stand-in AI.
- Nothing has been printed. Fit, strength and overhangs are not checked.
- The picture check is an AI's judgement. In cycles 5 and 6 it passed a knuckled handle and a zigzag scroll. It is told about both now, but it can still miss style faults.
- The Flight Board was rebuilt from the screenshot of the failure, not from the saved project.
